import { Collection, Document } from 'mongodb'

/** Índices de `stock_purchases` (compras de insumo, fase 2). */
export const collection = 'stock_purchases'

export async function ensure (col: Collection<Document>): Promise<void> {
  await col.createIndex({ restaurantId: 1, date: -1 })
  // Histórico de preço de um insumo (análise de compras).
  await col.createIndex({ restaurantId: 1, 'items.stockItemId': 1, date: -1 })
}
