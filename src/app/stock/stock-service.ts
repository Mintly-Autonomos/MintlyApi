import { ClientSession, Db, ObjectId } from 'mongodb'
import { pickFefo, roundMoney, roundQty, StockMoveKind, summarizeLots } from 'mintly-lib'
import type { FefoPick } from 'mintly-lib'
import { RequestContext } from '../../core/context/request-context'
import { NotFoundError } from '../../core/errors/core/not-found-error'
import { Resource } from '../../core/types/resource'
import { refreshRecipeCosts } from '../menu-item/menu-recipe-service'

/**
 * Operações do estoque que mais de uma rota usa (compra, ajuste e, na fatia 3, a venda). Todas recebem a sessão
 * da transação de quem chama: lote, histórico e o cache do insumo mudam juntos ou não mudam.
 *
 * Coleções da fase 2 (a v1 não lê nenhuma): `stock_items`, `stock_lots`, `stock_purchases`, `stock_moves`.
 */

export const STOCK_ITEMS = 'stock_items'
export const STOCK_LOTS = 'stock_lots'
export const STOCK_PURCHASES = 'stock_purchases'
export const STOCK_MOVES = 'stock_moves'

export const toObjectId = (id: string): ObjectId | null => (ObjectId.isValid(id) ? new ObjectId(id) : null)

/** Insumo do restaurante, ou 404. */
export async function loadStockItem (db: Db, ctx: RequestContext, id: string, session?: ClientSession): Promise<Record<string, any>> {
  const _id = toObjectId(id)
  const item = _id ? await db.collection(STOCK_ITEMS).findOne({ _id, restaurantId: ctx.restaurantId }, { session }) : null
  if (!item) throw new NotFoundError(Resource.StockItem, id)
  return item
}

/** Lotes ABERTOS do insumo (o FEFO ordena). */
export async function openLots (db: Db, ctx: RequestContext, stockItemId: string, session?: ClientSession): Promise<Array<Record<string, any>>> {
  return db.collection(STOCK_LOTS)
    .find({ restaurantId: ctx.restaurantId, stockItemId, qtyRemaining: { $gt: 0 } }, { session })
    .toArray()
}

/** Recalcula o cache do insumo (saldo e custo médio) a partir dos lotes abertos. */
export async function refreshStockItem (
  db: Db,
  ctx: RequestContext,
  stockItemId: string,
  session: ClientSession,
  extraSet: Record<string, unknown> = {},
): Promise<Record<string, any>> {
  const lots = await openLots(db, ctx, stockItemId, session)
  const { qtyOnHand, avgUnitCost } = summarizeLots(lots.map((l) => ({ qtyRemaining: Number(l.qtyRemaining), unitCost: Number(l.unitCost) })))
  const updated = await db.collection(STOCK_ITEMS).findOneAndUpdate(
    { _id: new ObjectId(stockItemId), restaurantId: ctx.restaurantId },
    { $set: { qtyOnHand, avgUnitCost, ...extraSet, 'audit.updatedAt': new Date(), 'audit.updatedBy': ctx.userId } },
    { returnDocument: 'after', session },
  )
  if (!updated) throw new NotFoundError(Resource.StockItem, stockItemId)
  // Fase 2, ficha técnica: o custo dos pratos que usam este insumo acompanha o novo custo médio.
  await refreshRecipeCosts(db, ctx, [stockItemId], session)
  return updated
}

/** Tira de cada lote o que a escolha FEFO decidiu. */
export async function applyLotAllocations (db: Db, ctx: RequestContext, pick: FefoPick, session: ClientSession): Promise<void> {
  for (const a of pick.allocations) {
    await db.collection(STOCK_LOTS).updateOne(
      { _id: new ObjectId(a.lotId), restaurantId: ctx.restaurantId },
      { $inc: { qtyRemaining: -a.qty }, $set: { 'audit.updatedAt': new Date(), 'audit.updatedBy': ctx.userId } },
      { session },
    )
  }
  // $inc com decimais pode deixar 1e-13 sobrando: lote "quase vazio" fecha em 0.
  await db.collection(STOCK_LOTS).updateMany(
    { _id: { $in: pick.allocations.map((a) => new ObjectId(a.lotId)) }, qtyRemaining: { $lt: 0.0005 } },
    { $set: { qtyRemaining: 0 } },
    { session },
  )
}

/** Grava uma linha no histórico do estoque. `qty` e `value` com sinal (negativo = saiu). */
export async function recordStockMove (
  db: Db,
  ctx: RequestContext,
  move: {
    stockItemId: string
    kind: StockMoveKind
    qty: number
    value: number
    lots: Array<{ lotId: string; qty: number; unitCost: number }>
    refId?: string
    date?: Date
    note?: string
    missingQty?: number
  },
  session: ClientSession,
): Promise<Record<string, any>> {
  const now = new Date()
  const doc = {
    restaurantId: ctx.restaurantId,
    stockItemId: move.stockItemId,
    kind: move.kind,
    qty: roundQty(move.qty),
    value: roundMoney(move.value),
    lots: move.lots,
    ...(move.refId ? { refId: move.refId } : {}),
    ...(move.missingQty && move.missingQty > 0 ? { missingQty: roundQty(move.missingQty) } : {}),
    date: move.date ?? now,
    ...(move.note ? { note: move.note } : {}),
    audit: { createdAt: now, updatedAt: now, createdBy: ctx.userId, updatedBy: ctx.userId },
  }
  const res = await db.collection(STOCK_MOVES).insertOne(doc, { session })
  return { ...doc, _id: res.insertedId }
}

/**
 * Saída em FEFO de um insumo: escolhe os lotes, baixa, grava o histórico e atualiza o cache. Devolve a escolha
 * (com o que faltou, se o estoque não bastava).
 */
export async function consumeFefo (
  db: Db,
  ctx: RequestContext,
  p: { stockItemId: string; qty: number; kind: StockMoveKind; refId?: string; note?: string; date?: Date },
  session: ClientSession,
): Promise<{ pick: FefoPick; move: Record<string, any>; item: Record<string, any> }> {
  const lots = await openLots(db, ctx, p.stockItemId, session)
  const pick = pickFefo(lots.map((l) => ({
    _id: String(l._id),
    qtyRemaining: Number(l.qtyRemaining),
    unitCost: Number(l.unitCost),
    expiresAt: l.expiresAt ?? null,
    receivedAt: l.receivedAt,
  })), p.qty)
  await applyLotAllocations(db, ctx, pick, session)
  const taken = roundQty(pick.allocations.reduce((s, a) => s + a.qty, 0))
  const move = await recordStockMove(db, ctx, {
    stockItemId: p.stockItemId,
    kind: p.kind,
    qty: -taken,
    value: -pick.value,
    lots: pick.allocations.map((a) => ({ ...a, qty: -a.qty })),
    refId: p.refId,
    note: p.note,
    date: p.date,
    // Venda que pediu mais do que havia: o que faltou fica registrado (a venda não é barrada).
    missingQty: pick.missing,
  }, session)
  const item = await refreshStockItem(db, ctx, p.stockItemId, session)
  return { pick, move, item }
}
