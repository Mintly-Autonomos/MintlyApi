import { Collection, Document } from 'mongodb'

/** Índices de `stock_moves` (entradas e saídas do estoque, fase 2). */
export const collection = 'stock_moves'

export async function ensure (col: Collection<Document>): Promise<void> {
  // Histórico de um insumo, mais recentes primeiro.
  await col.createIndex({ restaurantId: 1, stockItemId: 1, date: -1 })
  // O que uma compra, venda ou pedido movimentou (para desfazer).
  await col.createIndex({ restaurantId: 1, refId: 1 })
}
