import { BaseSchema } from '@adonisjs/lucid/schema'

export default class extends BaseSchema {
  protected tableName = 'transactions'

  async up() {
    this.schema.alterTable(this.tableName, (table) => {
      // Nullable + unique: MySQL allows many NULLs, so only keyed requests are deduplicated.
      table.string('idempotency_key', 128).nullable().unique()
    })
  }

  async down() {
    this.schema.alterTable(this.tableName, (table) => {
      table.dropUnique(['idempotency_key'])
      table.dropColumn('idempotency_key')
    })
  }
}
