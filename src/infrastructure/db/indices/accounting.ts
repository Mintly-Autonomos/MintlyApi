import { Collection, Document } from 'mongodb'

/**
 * Índices da contabilidade (fase 2, parte 7). Todas são coleções novas: nada muda nas da v1. Este módulo cuida de
 * `accounting_firms`; os outros abaixo, de uma coleção cada.
 */
export const collection = 'accounting_firms'

export async function ensure (col: Collection<Document>): Promise<void> {
  await col.createIndex({ code: 1 }, { unique: true })
}

export const links = {
  collection: 'accounting_links',
  async ensure (col: Collection<Document>): Promise<void> {
    await col.createIndex({ firmId: 1, createdAt: -1 })
    await col.createIndex({ restaurantId: 1, status: 1 })
    // Um escritório ativo por restaurante, e um convite/pedido aberto por par escritório-restaurante.
    await col.createIndex({ restaurantId: 1 }, { unique: true, partialFilterExpression: { status: 'active' }, name: 'one_active_firm' })
    await col.createIndex({ firmId: 1, restaurantId: 1 }, { unique: true, partialFilterExpression: { status: 'pending' }, name: 'one_open_request' })
  },
}

export const openingChanges = {
  collection: 'activity_start_changes',
  async ensure (col: Collection<Document>): Promise<void> {
    await col.createIndex({ restaurantId: 1, at: -1 })
  },
}

export const exportMarks = {
  collection: 'accounting_exports',
  async ensure (col: Collection<Document>): Promise<void> {
    await col.createIndex({ firmId: 1, restaurantId: 1, month: 1 }, { unique: true })
  },
}

export const restaurantCodes = {
  collection: 'restaurant_codes',
  async ensure (col: Collection<Document>): Promise<void> {
    await col.createIndex({ code: 1 }, { unique: true })
    await col.createIndex({ restaurantId: 1 }, { unique: true })
  },
}
