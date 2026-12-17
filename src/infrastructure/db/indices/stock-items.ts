import { Collection, Document } from 'mongodb'

/** Índices de `stock_items` (insumos do estoque, fase 2). Coleção nova: a v1 não a lê. */
export const collection = 'stock_items'

export async function ensure (col: Collection<Document>): Promise<void> {
  // Nome único por restaurante (ignora caixa e acento) -> 409 no cadastro.
  await col.createIndex({ restaurantId: 1, name: 1 }, { unique: true, collation: { locale: 'pt', strength: 2 } })
  // Listagem (ativos primeiro) e avisos de estoque mínimo.
  await col.createIndex({ restaurantId: 1, status: 1, name: 1 })
}
