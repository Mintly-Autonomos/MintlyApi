import { Collection, Document } from 'mongodb'

/** Índices de `stock_lots` (lotes com vencimento, fase 2). */
export const collection = 'stock_lots'

export async function ensure (col: Collection<Document>): Promise<void> {
  // Lotes abertos de um insumo, em ordem de vencimento (FEFO).
  await col.createIndex({ restaurantId: 1, stockItemId: 1, qtyRemaining: 1, expiresAt: 1 })
  // Avisos: lotes abertos que vencem até uma data.
  await col.createIndex({ restaurantId: 1, expiresAt: 1, qtyRemaining: 1 })
  // Cancelamento da compra.
  await col.createIndex({ restaurantId: 1, purchaseId: 1 })
}
