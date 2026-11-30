import { inject } from '@adonisjs/core'
import db from '@adonisjs/lucid/services/db'
import Gateway from '#models/gateway'
import Transaction from '#models/transaction'
import Client from '#models/client'
import Product from '#models/product'
import { GatewayOne } from './gateways/gateway_one.js'
import { GatewayTwo } from './gateways/gateway_two.js'
import { type PaymentGateway, type PaymentRequest } from './gateways/payment_gateway.js'

@inject()
export class PaymentService {
  private gatewayInstances: Record<string, PaymentGateway> = {
    'Gateway 1': new GatewayOne(),
    'Gateway 2': new GatewayTwo(),
  }

  /**
   * Orchestrates the payment process across multiple gateways with fallback support.
   */
  public async processPayment(
    customer: { name: string; email: string },
    payment: { cardNumber: string; cvv: string; products: { id: number; quantity: number }[] },
    idempotencyKey?: string
  ) {
    const amount = await this.calculateTotal(payment.products)
    const activeGateways = await this.getActiveGatewaysSortedByPriority()

    if (!activeGateways.length) {
      throw new Error('No payment gateways configured or active')
    }

    // Phase 1: persist the PENDING row (client, transaction, products) and commit it
    // before any external call, so no DB transaction is held open during gateway I/O.
    const { client, transactionModel } = await db.transaction(async (trx) => {
      const c = await this.getOrCreateClient(customer, trx)
      const t = await this.createPendingTransaction(
        c.id,
        amount,
        payment.cardNumber,
        trx,
        idempotencyKey
      )
      await this.attachProductsToTransaction(t, payment.products, trx)
      return { client: c, transactionModel: t }
    })

    // Phase 2: call the gateways outside of any DB transaction.
    const paymentRequest = this.buildPaymentRequest(client, payment, amount)
    let paid: { gatewayId: number; externalId: string } | null = null
    let lastError = 'Unknown error'

    for (const gatewayModel of activeGateways) {
      const instance = this.gatewayInstances[gatewayModel.name]
      if (!instance) continue

      try {
        const result = await instance.pay(paymentRequest)

        if (result.success) {
          paid = { gatewayId: gatewayModel.id, externalId: result.externalId! }
          break
        }
        lastError = result.error || 'Payment failed'
      } catch (e) {
        lastError = e.message
      }
    }

    // Phase 3: short transaction that records the outcome (PAID or FAILED).
    await db.transaction(async (trx) => {
      if (paid) {
        await this.finalizeTransaction(transactionModel, paid.gatewayId, paid.externalId, trx)
      } else {
        await this.markTransactionAsFailed(transactionModel, trx)
      }
    })

    if (!paid) {
      throw new Error(`Payment processing failed: ${lastError}`)
    }

    return transactionModel
  }

  /**
   * Calculates the total amount for a list of products.
   */
  public async calculateTotal(items: { id: number; quantity: number }[]): Promise<number> {
    const products = await Promise.all(
      items.map(async (item) => {
        const product = await Product.findOrFail(item.id)
        return product.amount * item.quantity
      })
    )
    return products.reduce((acc, current) => acc + current, 0)
  }

  /**
   * Refunds a paid transaction using the gateway that processed it.
   */
  public async refund(transactionId: number) {
    return await db.transaction(async (trx) => {
      // Row lock: concurrent refunds of the same transaction serialize here, and the
      // second one sees REFUNDED and is rejected instead of refunding twice.
      const transaction = await Transaction.query({ client: trx })
        .where('id', transactionId)
        .forUpdate()
        .preload('gateway')
        .firstOrFail()

      if (transaction.status !== 'PAID') {
        throw new Error('Only paid transactions can be refunded')
      }

      const instance = this.gatewayInstances[transaction.gateway?.name || '']
      if (!instance || !transaction.gateway) {
        throw new Error('Gateway implementation not found for refund')
      }

      const result = await instance.refund(transaction.externalId!)

      if (result.success) {
        transaction.status = 'REFUNDED'
        await transaction.save()
        return true
      }

      throw new Error(`Refund failed: ${result.error}`)
    })
  }

  private async getOrCreateClient(customer: { name: string; email: string }, trx?: any) {
    return await Client.firstOrCreate(
      { email: customer.email },
      { name: customer.name },
      { client: trx }
    )
  }

  private async getActiveGatewaysSortedByPriority() {
    return await Gateway.query().where('isActive', true).orderBy('priority', 'asc')
  }

  private async createPendingTransaction(
    clientId: number,
    amount: number,
    cardNumber: string,
    trx?: any,
    idempotencyKey?: string
  ) {
    const transaction = new Transaction()
    transaction.fill({
      clientId,
      amount,
      status: 'PENDING',
      cardLastNumbers: cardNumber.slice(-4),
      idempotencyKey: idempotencyKey ?? null,
    })
    if (trx) transaction.useTransaction(trx)
    await transaction.save()
    return transaction
  }

  private async attachProductsToTransaction(
    transaction: Transaction,
    products: { id: number; quantity: number }[],
    trx?: any
  ) {
    if (trx) transaction.useTransaction(trx)
    for (const p of products) {
      await transaction.related('products').attach({ [p.id]: { quantity: p.quantity } })
    }
  }

  private buildPaymentRequest(
    client: Client,
    payment: { cardNumber: string; cvv: string },
    amount: number
  ): PaymentRequest {
    return {
      amount,
      name: client.name,
      email: client.email,
      cardNumber: payment.cardNumber,
      cvv: payment.cvv,
    }
  }

  private async finalizeTransaction(
    transaction: Transaction,
    gatewayId: number,
    externalId: string,
    trx?: any
  ) {
    if (trx) transaction.useTransaction(trx)
    transaction.merge({
      status: 'PAID',
      gatewayId,
      externalId,
    })
    await transaction.save()
  }

  private async markTransactionAsFailed(transaction: Transaction, trx?: any) {
    if (trx) transaction.useTransaction(trx)
    transaction.status = 'FAILED'
    await transaction.save()
  }
}
