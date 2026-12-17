import { Collection, Document } from 'mongodb'

/**
 * Índices de `menu_item_photos` (foto do prato, fase 2). Coleção nova: a v1 não a lê. A foto fica fora do
 * documento do prato para a listagem do cardápio continuar leve.
 */
export const collection = 'menu_item_photos'

export async function ensure (col: Collection<Document>): Promise<void> {
  // Uma foto por prato.
  await col.createIndex({ restaurantId: 1, menuItemId: 1 }, { unique: true })
}
