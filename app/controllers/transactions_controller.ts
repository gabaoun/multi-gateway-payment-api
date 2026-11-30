import { type HttpContext } from '@adonisjs/core/http'
import { inject } from '@adonisjs/core'
import Transaction from '#models/transaction'
import { PaymentService } from '#services/payment_service'
import vine from '@vinejs/vine'

@inject()
export default class TransactionsController {
  constructor(private paymentService: PaymentService) {}

  public async purchase({ request, response }: HttpContext) {
    const schema = vine.compile(
      vine.object({
        client: vine.object({
          name: vine.string(),
          email: vine.string().email(),
        }),
        payment: vine.object({
          cardNumber: vine.string().minLength(13).maxLength(19),
          cvv: vine.string().minLength(3).maxLength(4),
        }),
        products: vine
          .array(
            vine.object({
              id: vine.number(),
              quantity: vine.number().positive().withoutDecimals(),
            })
          )
          .minLength(1),
      })
    )

    const payload = await request.validateUsing(schema)

    const idempotencyKey = request.header('idempotency-key')?.trim() || undefined
    if (idempotencyKey && idempotencyKey.length > 128) {
      return response.badRequest({ message: 'Idempotency-Key must be at most 128 characters' })
    }

    if (idempotencyKey) {
      const existing = await Transaction.findBy('idempotencyKey', idempotencyKey)
      if (existing) {
        if (existing.status === 'PAID') return response.ok(existing)
        return response.conflict({
          message: `A request with this Idempotency-Key already exists (status ${existing.status}); use a new key to retry`,
        })
      }
    }

    try {
      const transaction = await this.paymentService.processPayment(
        payload.client,
        { ...payload.payment, products: payload.products },
        idempotencyKey
      )

      return response.ok(transaction)
    } catch (e) {
      if (e.code === 'ER_DUP_ENTRY' && idempotencyKey) {
        return response.conflict({
          message: 'A request with this Idempotency-Key is already in progress',
        })
      }
      return response.badRequest({ message: e.message })
    }
  }

  public async index({ response }: HttpContext) {
    const transactions = await Transaction.query()
      .preload('client')
      .preload('gateway')
      .preload('products')
    return response.ok(transactions)
  }

  public async show({ params, response }: HttpContext) {
    const transaction = await Transaction.query()
      .where('id', params.id)
      .preload('client')
      .preload('gateway')
      .preload('products')
      .firstOrFail()
    return response.ok(transaction)
  }

  public async refund({ params, response }: HttpContext) {
    try {
      await this.paymentService.refund(params.id)
      return response.ok({ message: 'Refund successful' })
    } catch (error) {
      return response.badRequest({ error: error.message })
    }
  }
}
