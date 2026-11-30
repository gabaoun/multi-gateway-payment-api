import { test } from '@japa/runner'
import User from '#models/user'
import Product from '#models/product'
import Gateway from '#models/gateway'
import Transaction from '#models/transaction'
import { PaymentService } from '#services/payment_service'

test.group('Auth', () => {
  test('login with valid credentials', async ({ client }) => {
    const user = await User.firstOrCreate(
      { email: 'test@payments.io' },
      { password: 'password', role: 'ADMIN' }
    )
    const response = await client.post('/login').json({
      email: user.email,
      password: 'password',
    })

    response.assertStatus(200)
    response.assertBodyContains({ token: { type: 'bearer' } })
  })
})

test.group('Purchase', (group) => {
  let p1: Product
  let p2: Product

  group.setup(async () => {
    p1 = await Product.firstOrCreate({ name: 'Test Product 1' }, { amount: 1000 })
    p2 = await Product.firstOrCreate({ name: 'Test Product 2' }, { amount: 2000 })

    await Gateway.firstOrCreate({ name: 'Gateway 1' }, { isActive: true, priority: 1 })
    await Gateway.firstOrCreate({ name: 'Gateway 2' }, { isActive: true, priority: 2 })
  })

  test('create a purchase successfully', async ({ client }) => {
    const response = await client.post('/purchase').json({
      client: {
        name: 'Tester',
        email: 'tester@email.com',
      },
      payment: {
        cardNumber: '5569000000006063',
        cvv: '010',
      },
      products: [
        { id: p1.id, quantity: 2 },
        { id: p2.id, quantity: 1 },
      ],
    })

    if (response.status() !== 200) {
      console.log('Erro no Purchase:', response.body())
    }

    response.assertStatus(200)
    response.assertBodyContains({ status: 'PAID', amount: 4000 })
  })

  test('create a purchase successfully with fallback (Gateway 1 fails, Gateway 2 succeeds)', async ({
    client,
  }) => {
    const response = await client.post('/purchase').json({
      client: {
        name: 'Tester Fallback',
        email: 'fallback@email.com',
      },
      payment: {
        cardNumber: '5569000000006063',
        cvv: '100', // CVV 100 força falha no Mock do Gateway 1 e sucesso no Gateway 2
      },
      products: [{ id: p1.id, quantity: 1 }],
    })

    if (response.status() !== 200) {
      console.log('Erro no Fallback Purchase:', response.body())
    }

    response.assertStatus(200)
    response.assertBodyContains({ status: 'PAID', amount: 1000 })
  })

  test('refund a purchase successfully (Finance role)', async ({ client }) => {
    // 1. Criar um usuário Finance e realizar uma compra real (gera externalId válido no gateway mock)
    const user = await User.firstOrCreate(
      { email: 'finance@payments.io' },
      { password: 'password', role: 'FINANCE' }
    )

    const purchaseResponse = await client.post('/purchase').json({
      client: {
        name: 'Refund Tester',
        email: 'refund-tester@email.com',
      },
      payment: {
        cardNumber: '5569000000006063',
        cvv: '010',
      },
      products: [{ id: p1.id, quantity: 1 }],
    })

    purchaseResponse.assertStatus(200)
    const transactionId = purchaseResponse.body().id

    // 2. Estornar a transação recém-criada
    const response = await client.post(`/transactions/${transactionId}/charge_back`).loginAs(user)

    response.assertStatus(200)
    response.assertBodyContains({ message: 'Refund successful' })
  })
})

test.group('RBAC', () => {
  test('user cannot delete product', async ({ client }) => {
    const user = await User.firstOrCreate(
      { email: 'user@test.io' },
      { password: 'password', role: 'USER' }
    )
    const product = await Product.firstOrCreate({ name: 'Secret Product' }, { amount: 9999 })

    const response = await client.delete(`/products/${product.id}`).loginAs(user)

    response.assertStatus(403)
  })

  test('admin can delete product', async ({ client }) => {
    const user = await User.firstOrCreate(
      { email: 'admin@test.io' },
      { password: 'password', role: 'ADMIN' }
    )
    const product = await Product.firstOrCreate({ name: 'Old Product' }, { amount: 10 })

    const response = await client.delete(`/products/${product.id}`).loginAs(user)

    response.assertStatus(204)
  })
})

test.group('Idempotency-Key', () => {
  test('repeating a purchase with the same key returns the same transaction', async ({
    client,
    assert,
  }) => {
    const product = await Product.firstOrCreate({ name: 'Idem Product' }, { amount: 700 })
    await Gateway.firstOrCreate({ name: 'Gateway 1' }, { isActive: true, priority: 1 })
    const body = {
      client: { name: 'Idem', email: 'idem@email.com' },
      payment: { cardNumber: '5569000000006063', cvv: '010' },
      products: [{ id: product.id, quantity: 1 }],
    }
    const key = `idem-${Date.now()}`

    const first = await client.post('/purchase').header('Idempotency-Key', key).json(body)
    first.assertStatus(200)
    const second = await client.post('/purchase').header('Idempotency-Key', key).json(body)
    second.assertStatus(200)

    assert.equal(second.body().id, first.body().id)
    const count = await Transaction.query().where('idempotencyKey', key)
    assert.lengthOf(count, 1)
  })
})

test.group('RBAC - users, clients, transactions', () => {
  const make = (email: string, role: 'ADMIN' | 'MANAGER' | 'FINANCE' | 'USER') =>
    User.firstOrCreate({ email }, { password: 'password', role })

  test('manager cannot create an ADMIN user (privilege escalation)', async ({ client, assert }) => {
    const manager = await make('rbac-manager@test.io', 'MANAGER')
    const response = await client
      .post('/users')
      .loginAs(manager)
      .json({ email: 'escalated@test.io', password: 'password', role: 'ADMIN' })

    response.assertStatus(403)
    assert.isNull(await User.findBy('email', 'escalated@test.io'))
  })

  test('manager cannot promote itself via PUT /users/:id', async ({ client, assert }) => {
    const manager = await make('rbac-manager2@test.io', 'MANAGER')
    const response = await client
      .put(`/users/${manager.id}`)
      .loginAs(manager)
      .json({ role: 'ADMIN' })

    response.assertStatus(403)
    await manager.refresh()
    assert.equal(manager.role, 'MANAGER')
  })

  test('admin can create users with a role', async ({ client }) => {
    const admin = await make('rbac-admin@test.io', 'ADMIN')
    const response = await client
      .post('/users')
      .loginAs(admin)
      .json({ email: 'created-by-admin@test.io', password: 'password', role: 'FINANCE' })

    response.assertStatus(201)
    response.assertBodyContains({ role: 'FINANCE' })
  })

  test('plain USER cannot list clients or transactions', async ({ client }) => {
    const user = await make('rbac-user@test.io', 'USER')

    const res179 = await client.get('/clients').loginAs(user)
    res179.assertStatus(403)
    const res181 = await client.get('/clients/1').loginAs(user)
    res181.assertStatus(403)
    const res183 = await client.get('/transactions').loginAs(user)
    res183.assertStatus(403)
    const res185 = await client.get('/transactions/1').loginAs(user)
    res185.assertStatus(403)
  })

  test('finance can list clients and transactions', async ({ client }) => {
    const finance = await make('rbac-finance@test.io', 'FINANCE')

    const res192 = await client.get('/clients').loginAs(finance)
    res192.assertStatus(200)
    const res194 = await client.get('/transactions').loginAs(finance)
    res194.assertStatus(200)
  })
})

test.group('PaymentService (stubbed gateways)', (group) => {
  let product: Product

  group.setup(async () => {
    product = await Product.firstOrCreate({ name: 'Stub Product' }, { amount: 500 })
    await Gateway.firstOrCreate({ name: 'Gateway 1' }, { isActive: true, priority: 1 })
    await Gateway.firstOrCreate({ name: 'Gateway 2' }, { isActive: true, priority: 2 })
  })

  const customer = { name: 'Stub', email: 'stub@email.com' }
  const card = { cardNumber: '5569000000006063', cvv: '010' }

  test('persists FAILED when every gateway fails', async ({ assert }) => {
    const service = new PaymentService() as any
    const failing = { pay: async () => ({ success: false, error: 'declined' }) }
    service.gatewayInstances = { 'Gateway 1': failing, 'Gateway 2': failing }

    await assert.rejects(
      () =>
        service.processPayment(customer, { ...card, products: [{ id: product.id, quantity: 1 }] }),
      /Payment processing failed: declined/
    )

    const last = await Transaction.query().orderBy('id', 'desc').firstOrFail()
    assert.equal(last.status, 'FAILED')
  })

  test('concurrent refunds only refund once', async ({ assert }) => {
    const service = new PaymentService() as any
    let refundCalls = 0
    const ok = {
      pay: async () => ({ success: true, externalId: 'ext-race' }),
      refund: async () => {
        refundCalls++
        await new Promise((r) => setTimeout(r, 100))
        return { success: true }
      },
    }
    service.gatewayInstances = { 'Gateway 1': ok, 'Gateway 2': ok }

    const tx = await service.processPayment(customer, {
      ...card,
      products: [{ id: product.id, quantity: 1 }],
    })

    const results = await Promise.allSettled([service.refund(tx.id), service.refund(tx.id)])

    assert.equal(results.filter((r) => r.status === 'fulfilled').length, 1)
    assert.equal(refundCalls, 1)
  })
})
