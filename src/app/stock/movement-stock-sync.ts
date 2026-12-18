import { ClientSession, Db, ObjectId } from 'mongodb'
import { recipeNeeds, StockMoveKind, StockPurchaseStatus } from 'mintly-lib'
import type { RecipeLine } from 'mintly-lib'
import { RequestContext } from '../../core/context/request-context'
import { ConflictError } from '../../core/errors/auth/conflict-error'
import { consumeFefo, recordStockMove, refreshStockItem, STOCK_ITEMS, STOCK_LOTS, STOCK_MOVES, STOCK_PURCHASES } from './stock-service'

/**
 * Fase 2, parte 3: o estoque acompanha as movimentações.
 *
 * - **Venda com pratos** (entrada com `items`, não cancelada): baixa os insumos pela ficha técnica, em FEFO. Prato
 *   sem ficha não baixa nada (como na v1). Se o estoque não bastar, a venda NÃO é barrada: o que havia sai, o que
 *   faltou fica em `missingQty` e o saldo fica zerado (o aviso de estoque mínimo aparece).
 * - **Venda cancelada** (ou editada): o que ela tirou volta para os MESMOS lotes. Editar os pratos de uma venda
 *   devolve tudo e baixa de novo com a lista nova.
 * - **Saída de uma compra de insumos** cancelada em Movimentações: a compra é cancelada junto (os lotes saem), desde
 *   que nada deles tenha sido usado. Reativar essa saída é recusado: a compra precisa ser registrada de novo.
 *
 * Roda dentro da transação da movimentação: dinheiro e estoque mudam juntos ou não mudam.
 */

export interface MovementStockState {
  status: string
  direction: string
  items?: Array<{ menuItemId: string; qty: number }>
  stockPurchaseId?: string
}

const CANCELLED = 'cancelled'

/** O que interessa ao estoque numa movimentação (documento do banco ou o que vai ser gravado). */
export function stockStateOf (doc: Record<string, any>, status?: string): MovementStockState {
  return {
    status: String(status ?? doc.status),
    direction: String(doc.direction),
    // Parte 8a: a venda de um pedido não mexe no estoque (o pedido já baixou no "em preparo").
    items: Array.isArray(doc.items) && !doc.orderId ? doc.items.map((i: any) => ({ menuItemId: String(i.menuItemId), qty: Number(i.qty) })) : [],
    ...(doc.stockPurchaseId ? { stockPurchaseId: String(doc.stockPurchaseId) } : {}),
  }
}

/** Pratos vendidos que contam para o estoque: só os de venda (entrada) não cancelada. */
function soldItems (state: MovementStockState | null): Array<{ menuItemId: string; qty: number }> {
  if (!state || state.direction !== 'in' || state.status === CANCELLED) return []
  return (state.items ?? []).filter((i) => i.qty > 0)
}

function sameItems (a: Array<{ menuItemId: string; qty: number }>, b: Array<{ menuItemId: string; qty: number }>): boolean {
  const key = (l: Array<{ menuItemId: string; qty: number }>) => l.map((i) => `${i.menuItemId}:${i.qty}`).sort().join('|')
  return key(a) === key(b)
}

export async function syncMovementStock (
  db: Db,
  ctx: RequestContext,
  movementId: string,
  before: MovementStockState | null,
  after: MovementStockState,
  session: ClientSession,
): Promise<void> {
  // 1. Saída de compra de insumos.
  const purchaseId = after.stockPurchaseId ?? before?.stockPurchaseId
  if (purchaseId) {
    const wasActive = before ? before.status !== CANCELLED : true
    const isActive = after.status !== CANCELLED
    if (wasActive && !isActive) await cancelPurchaseStock(db, ctx, purchaseId, session)
    if (!wasActive && isActive) {
      const purchase = ObjectId.isValid(purchaseId)
        ? await db.collection(STOCK_PURCHASES).findOne({ _id: new ObjectId(purchaseId), restaurantId: ctx.restaurantId }, { session })
        : null
      if (purchase?.status === StockPurchaseStatus.Cancelled) {
        throw new ConflictError('Esta saída é de uma compra de insumos que foi cancelada. Para voltar com ela, registre a compra de novo em Estoque > Registrar compra.')
      }
    }
  }

  // 2. Venda com pratos.
  const old = soldItems(before)
  const now = soldItems(after)
  if (sameItems(old, now)) return
  if (old.length) await revertSaleStock(db, ctx, movementId, session)
  if (now.length) await applySaleStock(db, ctx, movementId, now, session)
}

/** Baixa os insumos da venda pela ficha técnica de cada prato (a ficha de agora). */
export async function applySaleStock (
  db: Db,
  ctx: RequestContext,
  movementId: string,
  items: Array<{ menuItemId: string; qty: number }>,
  session: ClientSession,
): Promise<void> {
  const ids = [...new Set(items.map((i) => i.menuItemId))].filter((id) => ObjectId.isValid(id)).map((id) => new ObjectId(id))
  const dishes = await db.collection('menu_items')
    .find({ _id: { $in: ids }, restaurantId: ctx.restaurantId, 'recipe.0': { $exists: true } }, { session, projection: { recipe: 1 } })
    .toArray()
  if (dishes.length === 0) return
  const needs = recipeNeeds(items, new Map(dishes.map((d) => [String(d._id), d.recipe as RecipeLine[]])))
  if (needs.size === 0) return
  // Insumo apagado da base não trava a venda: só some da conta.
  const existing = await db.collection(STOCK_ITEMS)
    .find({ _id: { $in: [...needs.keys()].filter((id) => ObjectId.isValid(id)).map((id) => new ObjectId(id)) }, restaurantId: ctx.restaurantId }, { session, projection: { _id: 1 } })
    .toArray()
  const ok = new Set(existing.map((e) => String(e._id)))
  for (const [stockItemId, qty] of needs) {
    if (!ok.has(stockItemId)) continue
    await consumeFefo(db, ctx, { stockItemId, qty, kind: StockMoveKind.Sale, refId: movementId }, session)
  }
}

/**
 * Devolve o que a venda tirou: o saldo líquido das saídas e devoluções dela, por lote, volta para o mesmo lote.
 * Idempotente (rodar duas vezes não devolve em dobro).
 */
export async function revertSaleStock (db: Db, ctx: RequestContext, movementId: string, session: ClientSession): Promise<void> {
  const moves = await db.collection(STOCK_MOVES)
    .find({ restaurantId: ctx.restaurantId, refId: movementId, kind: { $in: [StockMoveKind.Sale, StockMoveKind.SaleCancel] } }, { session })
    .toArray()
  const byItem = new Map<string, Map<string, { qty: number; unitCost: number }>>()
  for (const m of moves) {
    const lots = byItem.get(String(m.stockItemId)) ?? new Map()
    for (const l of (m.lots ?? []) as Array<{ lotId: string; qty: number; unitCost: number }>) {
      const cur = lots.get(l.lotId) ?? { qty: 0, unitCost: Number(l.unitCost) }
      cur.qty += Number(l.qty)
      lots.set(l.lotId, cur)
    }
    byItem.set(String(m.stockItemId), lots)
  }
  for (const [stockItemId, lots] of byItem) {
    const back = [...lots].filter(([, l]) => l.qty < -0.0005).map(([lotId, l]) => ({ lotId, qty: -l.qty, unitCost: l.unitCost }))
    if (back.length === 0) continue
    for (const b of back) {
      await db.collection(STOCK_LOTS).updateOne(
        { _id: new ObjectId(b.lotId), restaurantId: ctx.restaurantId },
        { $inc: { qtyRemaining: b.qty }, $set: { 'audit.updatedAt': new Date(), 'audit.updatedBy': ctx.userId } },
        { session },
      )
    }
    const qty = back.reduce((s, b) => s + b.qty, 0)
    await recordStockMove(db, ctx, {
      stockItemId,
      kind: StockMoveKind.SaleCancel,
      qty,
      value: back.reduce((s, b) => s + b.qty * b.unitCost, 0),
      lots: back,
      refId: movementId,
    }, session)
    await refreshStockItem(db, ctx, stockItemId, session)
  }
}

/**
 * Cancela a compra de insumos no estoque: os lotes dela saem. Recusa se algo dos lotes já foi usado (o custo do que
 * saiu ficaria sem origem). Já cancelada: nada a fazer.
 */
export async function cancelPurchaseStock (db: Db, ctx: RequestContext, purchaseId: string, session: ClientSession): Promise<void> {
  if (!ObjectId.isValid(purchaseId)) return
  const purchase = await db.collection(STOCK_PURCHASES).findOne({ _id: new ObjectId(purchaseId), restaurantId: ctx.restaurantId }, { session })
  if (!purchase || purchase.status === StockPurchaseStatus.Cancelled) return
  const lots = await db.collection(STOCK_LOTS).find({ restaurantId: ctx.restaurantId, purchaseId: String(purchase._id) }, { session }).toArray()
  if (lots.some((l) => Number(l.qtyRemaining) < Number(l.qtyInitial) - 0.0005)) {
    throw new ConflictError(PURCHASE_USED_MESSAGE)
  }
  for (const lot of lots) {
    await db.collection(STOCK_LOTS).updateOne(
      { _id: lot._id, restaurantId: ctx.restaurantId },
      { $set: { qtyRemaining: 0, 'audit.updatedAt': new Date(), 'audit.updatedBy': ctx.userId } },
      { session },
    )
    await recordStockMove(db, ctx, {
      stockItemId: lot.stockItemId,
      kind: StockMoveKind.PurchaseCancel,
      qty: -Number(lot.qtyInitial),
      value: -Number(lot.qtyInitial) * Number(lot.unitCost),
      lots: [{ lotId: String(lot._id), qty: -Number(lot.qtyInitial), unitCost: Number(lot.unitCost) }],
      refId: String(purchase._id),
    }, session)
    await refreshStockItem(db, ctx, lot.stockItemId, session)
  }
  await db.collection(STOCK_PURCHASES).updateOne(
    { _id: purchase._id, restaurantId: ctx.restaurantId },
    { $set: { status: StockPurchaseStatus.Cancelled, 'audit.updatedAt': new Date(), 'audit.updatedBy': ctx.userId } },
    { session },
  )
}

export const PURCHASE_USED_MESSAGE = 'Parte desta compra de insumos já saiu do estoque, então ela não pode ser cancelada. Para corrigir, lance um ajuste no insumo em Estoque.'
