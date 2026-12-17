import { StatusCodes } from 'http-status-codes'
import { MongoServerError, ObjectId } from 'mongodb'
import {
  daysUntilExpiry,
  formatStockQty,
  RecordStatus,
  roundMoney,
  roundQty,
  STOCK_ADJUSTMENT_KINDS,
  STOCK_EXPIRY_ALERT_DAYS,
  stockAdjustmentInsertSchema,
  stockItemInsertSchema,
  stockItemUpdateSchema,
  StockMoveKind,
  StockPurchaseStatus,
} from 'mintly-lib'
import type { StockAlerts, StockLotAlert, StockLowAlert, StockUnit } from 'mintly-lib'
import MongoDBConnection from '../../infrastructure/db/mongodb/mongodb-connection'
import { buildRequestContext } from '../../core/context/build-request-context'
import { ResponseBuilder } from '../../core/builders/response-builder/response-builder'
import { ConflictError } from '../../core/errors/auth/conflict-error'
import { NotFoundError } from '../../core/errors/core/not-found-error'
import { ValidationError } from '../../core/errors/core/validation-error'
import { Resource } from '../../core/types/resource'
import { escapeRegex } from '../../core/util/escape-regex'
import { ChangeMovementStatusUseCase } from '../financial-movement/use-cases/change-movement-status.use-case'
import { RegisterStockPurchaseUseCase } from './register-stock-purchase.use-case'
import {
  applyLotAllocations,
  consumeFefo,
  loadStockItem,
  recordStockMove,
  refreshStockItem,
  STOCK_ITEMS,
  STOCK_LOTS,
  STOCK_MOVES,
  STOCK_PURCHASES,
  toObjectId,
} from './stock-service'

const DUPLICATE_NAME = 'Já existe um insumo com este nome.'
const DAY_MS = 86_400_000

const page = (q: any, max = 100) => {
  const pageNum = Math.max(1, Math.floor(Number(q?.page) || 1))
  const sizeNum = Math.min(max, Math.max(1, Math.floor(Number(q?.size) || 20)))
  return { pageNum, sizeNum, skip: (pageNum - 1) * sizeNum }
}

const db = (ctx: { env: string }) => MongoDBConnection.getInstance().getDatabase(ctx.env)

/** Executa `fn` numa transação. */
async function inTransaction<T> (fn: (session: any) => Promise<T>): Promise<T> {
  const session = MongoDBConnection.getInstance().getClient().startSession()
  try {
    let out: T | undefined
    await session.withTransaction(async () => { out = await fn(session) })
    return out as T
  } finally {
    await session.endSession()
  }
}

/**
 * Estoque (fase 2, fatia 1): insumos, compras, lotes, ajustes e avisos. Tudo escopado pelo restaurante do JWT.
 * Coleções novas (`stock_*`): nada aqui grava em coleção da v1, exceto a saída da compra em `financial_movements`,
 * que passa pelo mesmo registro de qualquer saída.
 */
export class StockController {
  constructor (
    private readonly registerPurchase = new RegisterStockPurchaseUseCase(),
    private readonly changeMovementStatus = new ChangeMovementStatusUseCase(),
  ) {}

  // ---------- Insumos ----------

  async listItems (request: any, reply: any) {
    const ctx = buildRequestContext(request)
    const q = request.query ?? {}
    const { pageNum, sizeNum, skip } = page(q, 200)
    const filter: Record<string, unknown> = { restaurantId: ctx.restaurantId }
    if (q.name) filter.name = { $regex: escapeRegex(String(q.name)), $options: 'i' }
    if (q.group) filter.group = String(q.group)
    if (q.status === RecordStatus.Active || q.status === RecordStatus.Inactive) filter.status = q.status
    const col = db(ctx).collection(STOCK_ITEMS)
    const [items, totalItems] = await Promise.all([
      col.find(filter).collation({ locale: 'pt', strength: 1 }).sort({ status: 1, name: 1 }).skip(skip).limit(sizeNum).toArray(),
      col.countDocuments(filter),
    ])
    return new ResponseBuilder()
      .status(StatusCodes.OK)
      .payload(items as any)
      .pagination({ page: pageNum, size: sizeNum, totalItems, totalPages: Math.ceil(totalItems / sizeNum) } as any)
      .send(reply)
  }

  async insertItem (request: any, reply: any) {
    const ctx = buildRequestContext(request)
    const body = stockItemInsertSchema.parse(request.body ?? {}) as any
    const name = String(body.name).trim()
    if (!name) throw new ValidationError('Informe o nome do insumo.')
    const now = new Date()
    const doc = {
      restaurantId: ctx.restaurantId,
      name,
      unit: body.unit,
      ...(body.group?.trim() ? { group: body.group.trim() } : {}),
      minQty: roundQty(body.minQty ?? 0),
      ...(body.note?.trim() ? { note: body.note.trim() } : {}),
      status: RecordStatus.Active,
      qtyOnHand: 0,
      avgUnitCost: 0,
      audit: { createdAt: now, updatedAt: now, createdBy: ctx.userId, updatedBy: ctx.userId },
    }
    try {
      const res = await db(ctx).collection(STOCK_ITEMS).insertOne(doc)
      return new ResponseBuilder().status(StatusCodes.CREATED).payload({ ...doc, _id: res.insertedId } as any).send(reply)
    } catch (error) {
      if (error instanceof MongoServerError && error.code === 11000) throw new ConflictError(DUPLICATE_NAME)
      throw error
    }
  }

  async updateItem (request: any, reply: any) {
    const ctx = buildRequestContext(request)
    const current = await loadStockItem(db(ctx), ctx, request.params.id)
    if (request.body && typeof request.body === 'object' && 'unit' in request.body && request.body.unit !== current.unit) {
      throw new ValidationError('A unidade do insumo não muda depois do cadastro: os lotes já estão nela. Cadastre um insumo novo se precisar de outra unidade.')
    }
    const { unit: _mesmaUnidade, ...semUnidade } = (request.body ?? {}) as Record<string, unknown>
    const body = stockItemUpdateSchema.parse(semUnidade) as Record<string, any>
    const set: Record<string, unknown> = {}
    const unset: Record<string, ''> = {}
    if (body.name !== undefined) {
      const name = String(body.name).trim()
      if (!name) throw new ValidationError('Informe o nome do insumo.')
      set.name = name
    }
    for (const key of ['group', 'note'] as const) {
      if (body[key] === undefined) continue
      const v = String(body[key]).trim()
      if (v) set[key] = v
      else unset[key] = ''
    }
    if (body.minQty !== undefined) set.minQty = roundQty(body.minQty)
    try {
      const updated = await db(ctx).collection(STOCK_ITEMS).findOneAndUpdate(
        { _id: current._id, restaurantId: ctx.restaurantId },
        {
          $set: { ...set, 'audit.updatedAt': new Date(), 'audit.updatedBy': ctx.userId },
          ...(Object.keys(unset).length ? { $unset: unset } : {}),
        },
        { returnDocument: 'after' },
      )
      return new ResponseBuilder().status(StatusCodes.OK).payload(updated as any).send(reply)
    } catch (error) {
      if (error instanceof MongoServerError && error.code === 11000) throw new ConflictError(DUPLICATE_NAME)
      throw error
    }
  }

  async inactivateItem (request: any, reply: any) {
    return this.setItemStatus(request, reply, RecordStatus.Inactive, 'Insumo inativado. O histórico e os lotes continuam guardados.')
  }

  async reactivateItem (request: any, reply: any) {
    return this.setItemStatus(request, reply, RecordStatus.Active, 'Insumo reativado.')
  }

  private async setItemStatus (request: any, reply: any, status: RecordStatus, message: string) {
    const ctx = buildRequestContext(request)
    const current = await loadStockItem(db(ctx), ctx, request.params.id)
    if (current.status !== status) {
      await db(ctx).collection(STOCK_ITEMS).updateOne(
        { _id: current._id, restaurantId: ctx.restaurantId },
        { $set: { status, 'audit.updatedAt': new Date(), 'audit.updatedBy': ctx.userId } },
      )
    }
    return new ResponseBuilder().status(StatusCodes.OK).payload({ message }).send(reply)
  }

  /** Lotes do insumo: abertos primeiro (FEFO); `all=true` inclui os esgotados (mais recentes primeiro). */
  async itemLots (request: any, reply: any) {
    const ctx = buildRequestContext(request)
    const item = await loadStockItem(db(ctx), ctx, request.params.id)
    const all = String(request.query?.all) === 'true'
    const col = db(ctx).collection(STOCK_LOTS)
    const filter = { restaurantId: ctx.restaurantId, stockItemId: String(item._id) }
    const open = await col.find({ ...filter, qtyRemaining: { $gt: 0 } }).toArray()
    // FEFO: vence primeiro sai primeiro; sem vencimento por último.
    open.sort((a, b) => {
      const ea = a.expiresAt ? new Date(a.expiresAt).getTime() : Infinity
      const eb = b.expiresAt ? new Date(b.expiresAt).getTime() : Infinity
      return ea - eb || new Date(a.receivedAt).getTime() - new Date(b.receivedAt).getTime()
    })
    const closed = all
      ? await col.find({ ...filter, qtyRemaining: { $lte: 0 } }).sort({ receivedAt: -1 }).limit(100).toArray()
      : []
    return new ResponseBuilder().status(StatusCodes.OK).payload([...open, ...closed] as any).send(reply)
  }

  /** Histórico de entradas e saídas do insumo (mais recentes primeiro). */
  async itemMoves (request: any, reply: any) {
    const ctx = buildRequestContext(request)
    const item = await loadStockItem(db(ctx), ctx, request.params.id)
    const { pageNum, sizeNum, skip } = page(request.query)
    const filter = { restaurantId: ctx.restaurantId, stockItemId: String(item._id) }
    const col = db(ctx).collection(STOCK_MOVES)
    const [moves, totalItems] = await Promise.all([
      col.find(filter).sort({ date: -1, 'audit.createdAt': -1 }).skip(skip).limit(sizeNum).toArray(),
      col.countDocuments(filter),
    ])
    return new ResponseBuilder()
      .status(StatusCodes.OK)
      .payload(moves as any)
      .pagination({ page: pageNum, size: sizeNum, totalItems, totalPages: Math.ceil(totalItems / sizeNum) } as any)
      .send(reply)
  }

  // ---------- Compras ----------

  async insertPurchase (request: any, reply: any) {
    const ctx = buildRequestContext(request)
    const result = await this.registerPurchase.execute(request.body, ctx)
    return new ResponseBuilder().status(StatusCodes.CREATED).payload(result as any).send(reply)
  }

  async listPurchases (request: any, reply: any) {
    const ctx = buildRequestContext(request)
    const q = request.query ?? {}
    const { pageNum, sizeNum, skip } = page(q)
    const filter: Record<string, any> = { restaurantId: ctx.restaurantId }
    if (q.stockItemId) filter['items.stockItemId'] = String(q.stockItemId)
    const date: Record<string, Date> = {}
    if (q.from && !Number.isNaN(Date.parse(q.from))) date.$gte = new Date(q.from)
    if (q.to && !Number.isNaN(Date.parse(q.to))) date.$lte = new Date(q.to)
    if (Object.keys(date).length) filter.date = date
    const col = db(ctx).collection(STOCK_PURCHASES)
    const [purchases, totalItems] = await Promise.all([
      col.find(filter).sort({ date: -1, 'audit.createdAt': -1 }).skip(skip).limit(sizeNum).toArray(),
      col.countDocuments(filter),
    ])
    return new ResponseBuilder()
      .status(StatusCodes.OK)
      .payload(purchases as any)
      .pagination({ page: pageNum, size: sizeNum, totalItems, totalPages: Math.ceil(totalItems / sizeNum) } as any)
      .send(reply)
  }

  /**
   * Cancela a compra: só se NADA dos lotes saiu ainda (senão o custo do que já foi usado ficaria sem origem; para
   * corrigir quantidade, use um ajuste). Cancela também a saída em Movimentações, pelas regras de sempre (o saldo
   * da conta volta; o perfil Operação só cancela o que lançou no mês).
   */
  async cancelPurchase (request: any, reply: any) {
    const ctx = buildRequestContext(request)
    const _id = toObjectId(request.params.id)
    const purchase = _id ? await db(ctx).collection(STOCK_PURCHASES).findOne({ _id, restaurantId: ctx.restaurantId }) : null
    if (!purchase) throw new NotFoundError(Resource.StockPurchase, request.params.id)
    if (purchase.status === StockPurchaseStatus.Cancelled) {
      return new ResponseBuilder().status(StatusCodes.OK).payload({ message: 'Esta compra já estava cancelada.' }).send(reply)
    }
    const lots = await db(ctx).collection(STOCK_LOTS).find({ restaurantId: ctx.restaurantId, purchaseId: String(purchase._id) }).toArray()
    if (lots.some((l) => Number(l.qtyRemaining) < Number(l.qtyInitial))) {
      throw new ConflictError('Parte desta compra já saiu do estoque, então ela não pode ser cancelada. Para corrigir, lance um ajuste no insumo.')
    }

    // A saída em Movimentações primeiro: é ela que confere a permissão do perfil.
    if (purchase.movementId) {
      const mov = await db(ctx).collection('financial_movements').findOne({ _id: toObjectId(purchase.movementId) ?? undefined, restaurantId: ctx.restaurantId })
      if (mov && mov.status !== 'cancelled') await this.changeMovementStatus.execute(String(mov._id), 'cancelled', ctx)
    }

    await inTransaction(async (session) => {
      const database = db(ctx)
      for (const lot of lots) {
        await database.collection(STOCK_LOTS).updateOne(
          { _id: lot._id, restaurantId: ctx.restaurantId },
          { $set: { qtyRemaining: 0, 'audit.updatedAt': new Date(), 'audit.updatedBy': ctx.userId } },
          { session },
        )
        await recordStockMove(database, ctx, {
          stockItemId: lot.stockItemId,
          kind: StockMoveKind.PurchaseCancel,
          qty: -Number(lot.qtyInitial),
          value: -Number(lot.qtyInitial) * Number(lot.unitCost),
          lots: [{ lotId: String(lot._id), qty: -Number(lot.qtyInitial), unitCost: Number(lot.unitCost) }],
          refId: String(purchase._id),
        }, session)
        await refreshStockItem(database, ctx, lot.stockItemId, session)
      }
      await database.collection(STOCK_PURCHASES).updateOne(
        { _id: purchase._id, restaurantId: ctx.restaurantId },
        { $set: { status: StockPurchaseStatus.Cancelled, 'audit.updatedAt': new Date(), 'audit.updatedBy': ctx.userId } },
        { session },
      )
    })
    return new ResponseBuilder().status(StatusCodes.OK).payload({ message: 'Compra cancelada. Os lotes saíram do estoque e a saída em Movimentações foi cancelada.' }).send(reply)
  }

  // ---------- Ajustes ----------

  /**
   * Perda, vencido descartado, consumo interno ou contagem.
   * - perda/consumo: sai em FEFO; não sai mais do que há (para acertar o saldo, use a contagem).
   * - vencido com `lotId`: descarta daquele lote (qty 0 = o lote inteiro).
   * - contagem: `qty` é o que há agora; abaixo do saldo sai em FEFO, acima entra um lote sem vencimento ao custo médio.
   */
  async adjust (request: any, reply: any) {
    const ctx = buildRequestContext(request)
    const body = stockAdjustmentInsertSchema.parse(request.body ?? {}) as { stockItemId: string; kind: StockMoveKind; qty: number; lotId?: string; note?: string }
    if (!(STOCK_ADJUSTMENT_KINDS as readonly string[]).includes(body.kind)) {
      throw new ValidationError('Tipo de ajuste inválido. Use perda, vencido, consumo interno ou contagem.')
    }
    const note = body.note?.trim() || undefined
    const result = await inTransaction(async (session) => {
      const database = db(ctx)
      const item = await loadStockItem(database, ctx, body.stockItemId, session)
      const itemId = String(item._id)
      const onHand = Number(item.qtyOnHand ?? 0)
      const unit = item.unit as StockUnit

      if (body.kind === StockMoveKind.Count) {
        const diff = roundQty(body.qty - onHand)
        if (diff < 0) return consumeFefo(database, ctx, { stockItemId: itemId, qty: -diff, kind: StockMoveKind.Count, note }, session)
        if (diff === 0) {
          const move = await recordStockMove(database, ctx, { stockItemId: itemId, kind: StockMoveKind.Count, qty: 0, value: 0, lots: [], note }, session)
          return { move, item }
        }
        const unitCost = Number(item.avgUnitCost || item.lastUnitCost || 0)
        const lotId = new ObjectId()
        const now = new Date()
        await database.collection(STOCK_LOTS).insertOne({
          _id: lotId,
          restaurantId: ctx.restaurantId,
          stockItemId: itemId,
          qtyInitial: diff,
          qtyRemaining: diff,
          unitCost,
          unitCostNoFreight: unitCost,
          receivedAt: now,
          audit: { createdAt: now, updatedAt: now, createdBy: ctx.userId, updatedBy: ctx.userId },
        }, { session })
        const move = await recordStockMove(database, ctx, {
          stockItemId: itemId, kind: StockMoveKind.Count, qty: diff, value: diff * unitCost, lots: [{ lotId: String(lotId), qty: diff, unitCost }], note,
        }, session)
        return { move, item: await refreshStockItem(database, ctx, itemId, session) }
      }

      if (body.kind === StockMoveKind.Expired && body.lotId) {
        const lotObjectId = toObjectId(body.lotId)
        const lot = lotObjectId ? await database.collection(STOCK_LOTS).findOne({ _id: lotObjectId, restaurantId: ctx.restaurantId, stockItemId: itemId }, { session }) : null
        if (!lot) throw new NotFoundError(Resource.StockLot, body.lotId)
        const remaining = Number(lot.qtyRemaining)
        const qty = body.qty > 0 ? body.qty : remaining
        if (qty > remaining + 0.0005) throw new ValidationError(`Este lote tem só ${formatStockQty(remaining, unit)}.`)
        const take = roundQty(Math.min(qty, remaining))
        const pick = { allocations: [{ lotId: String(lot._id), qty: take, unitCost: Number(lot.unitCost) }], missing: 0, value: roundMoney(take * Number(lot.unitCost)) }
        await applyLotAllocations(database, ctx, pick, session)
        const move = await recordStockMove(database, ctx, {
          stockItemId: itemId, kind: StockMoveKind.Expired, qty: -take, value: -pick.value, lots: [{ ...pick.allocations[0]!, qty: -take }], note,
        }, session)
        return { move, item: await refreshStockItem(database, ctx, itemId, session) }
      }

      if (body.qty <= 0) throw new ValidationError('Informe quanto saiu do estoque.')
      if (body.qty > onHand + 0.0005) {
        throw new ValidationError(`O estoque tem só ${formatStockQty(onHand, unit)} de ${item.name}. Se o saldo está errado, lance uma contagem.`)
      }
      return consumeFefo(database, ctx, { stockItemId: itemId, qty: body.qty, kind: body.kind, note }, session)
    })
    return new ResponseBuilder().status(StatusCodes.CREATED).payload({ move: result.move, item: result.item } as any).send(reply)
  }

  // ---------- Avisos ----------

  /** Lotes vencendo (até 3 dias) e vencidos, e insumos ativos no estoque mínimo ou abaixo dele. */
  async alerts (request: any, reply: any) {
    const ctx = buildRequestContext(request)
    const database = db(ctx)
    const now = new Date()
    const alertDays = STOCK_EXPIRY_ALERT_DAYS
    // Margem de 1 dia no corte: o dia exato é decidido por `daysUntilExpiry` (calendário de São Paulo).
    const cutoff = new Date(now.getTime() + (alertDays + 1) * DAY_MS)
    const [lots, items] = await Promise.all([
      database.collection(STOCK_LOTS).find({ restaurantId: ctx.restaurantId, qtyRemaining: { $gt: 0 }, expiresAt: { $lte: cutoff } }).toArray(),
      database.collection(STOCK_ITEMS).find({ restaurantId: ctx.restaurantId, status: RecordStatus.Active }).toArray(),
    ])
    const byId = new Map(items.map((i) => [String(i._id), i]))
    const expiring: StockLotAlert[] = []
    const expired: StockLotAlert[] = []
    for (const lot of lots) {
      const item = byId.get(String(lot.stockItemId))
      if (!item) continue // insumo inativo: sem aviso
      const daysLeft = daysUntilExpiry(lot.expiresAt, now)
      if (daysLeft > alertDays) continue
      const alert: StockLotAlert = {
        lotId: String(lot._id),
        stockItemId: String(item._id),
        name: item.name,
        unit: item.unit,
        qtyRemaining: Number(lot.qtyRemaining),
        expiresAt: lot.expiresAt,
        daysLeft,
        value: roundMoney(Number(lot.qtyRemaining) * Number(lot.unitCost)),
      }
      ;(daysLeft < 0 ? expired : expiring).push(alert)
    }
    expiring.sort((a, b) => a.daysLeft - b.daysLeft)
    expired.sort((a, b) => a.daysLeft - b.daysLeft)
    const lowStock: StockLowAlert[] = items
      .filter((i) => Number(i.minQty ?? 0) > 0 && Number(i.qtyOnHand ?? 0) <= Number(i.minQty))
      .map((i) => ({ stockItemId: String(i._id), name: i.name, unit: i.unit, qtyOnHand: Number(i.qtyOnHand ?? 0), minQty: Number(i.minQty) }))
      .sort((a, b) => a.qtyOnHand / a.minQty - b.qtyOnHand / b.minQty)
    const payload: StockAlerts = { alertDays, expiring, expired, lowStock }
    return new ResponseBuilder().status(StatusCodes.OK).payload(payload as any).send(reply)
  }
}
