import { ClientSession, Db, ObjectId } from 'mongodb'
import { recipeCost } from 'mintly-lib'
import type { RecipeLine, RecipeStockInfo } from 'mintly-lib'

/**
 * Custo do prato pela ficha técnica (fase 2).
 *
 * O `cost` do prato continua sendo O campo que margem, análise de cardápio e simulador leem. Com ficha, ele é
 * calculado aqui e mantido em dia sempre que o custo de um insumo muda (o estoque chama `refreshRecipeCosts`
 * ao recalcular o insumo). Prato sem ficha nunca é tocado: vale o custo digitado, como na v1.
 */

const MENU_ITEMS = 'menu_items'
const STOCK_ITEMS = 'stock_items'

/** Insumos do restaurante usados na ficha, por id (só os que existem nele). */
export async function loadRecipeStock (
  db: Db,
  restaurantId: string | undefined,
  ids: string[],
  session?: ClientSession,
): Promise<Map<string, RecipeStockInfo & { name: string; status: string }>> {
  const oids = [...new Set(ids)].filter((id) => ObjectId.isValid(id)).map((id) => new ObjectId(id))
  if (oids.length === 0) return new Map()
  const docs = await db.collection(STOCK_ITEMS)
    .find({ _id: { $in: oids }, restaurantId }, { session, projection: { name: 1, status: 1, qtyOnHand: 1, avgUnitCost: 1, lastUnitCost: 1 } })
    .toArray()
  return new Map(docs.map((d) => [String(d._id), {
    name: String(d.name),
    status: String(d.status),
    qtyOnHand: Number(d.qtyOnHand ?? 0),
    avgUnitCost: Number(d.avgUnitCost ?? 0),
    lastUnitCost: d.lastUnitCost == null ? undefined : Number(d.lastUnitCost),
  }]))
}

/** Custo da porção pela ficha, com os insumos atuais do restaurante. */
export async function costOfRecipe (db: Db, restaurantId: string | undefined, recipe: RecipeLine[], session?: ClientSession): Promise<number> {
  const stock = await loadRecipeStock(db, restaurantId, recipe.map((l) => l.stockItemId), session)
  return recipeCost(recipe, stock).total
}

/**
 * Recalcula o custo dos pratos cuja ficha usa algum destes insumos. Roda dentro da transação de quem mudou o
 * estoque: o custo do prato e o do insumo mudam juntos. Só grava quando o valor mudou.
 */
export async function refreshRecipeCosts (
  db: Db,
  ctx: { restaurantId?: string; userId?: string },
  stockItemIds: string[],
  session?: ClientSession,
): Promise<number> {
  if (stockItemIds.length === 0) return 0
  const dishes = await db.collection(MENU_ITEMS)
    .find({ restaurantId: ctx.restaurantId, 'recipe.stockItemId': { $in: stockItemIds } }, { session, projection: { recipe: 1, cost: 1 } })
    .toArray()
  let changed = 0
  for (const d of dishes) {
    const recipe = (d.recipe ?? []) as RecipeLine[]
    if (recipe.length === 0) continue
    const cost = await costOfRecipe(db, ctx.restaurantId, recipe, session)
    if (Math.abs(cost - Number(d.cost ?? 0)) < 0.005) continue
    await db.collection(MENU_ITEMS).updateOne(
      { _id: d._id, restaurantId: ctx.restaurantId },
      { $set: { cost, 'audit.updatedAt': new Date(), 'audit.updatedBy': ctx.userId } },
      { session },
    )
    changed++
  }
  return changed
}
