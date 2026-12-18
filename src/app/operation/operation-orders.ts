import { ClientSession, Document, ObjectId } from 'mongodb'
import {
  canCreateOrder,
  canManageOrders,
  canMarkPaid,
  canSeeAllOrders,
  MovementDirection,
  nextOrderStatuses,
  orderTotal,
} from 'mintly-lib'
import type {
  OperationCall,
  OperationMenuItem,
  Order,
  OrderCreateRequest,
  OrderItemInput,
  OrderPaidMethod,
  OrderPaymentMethod,
  OrderStatus,
} from 'mintly-lib'
import MongoDBConnection from '../../infrastructure/db/mongodb/mongodb-connection'
import { RequestContext } from '../../core/context/request-context'
import { ForbiddenError } from '../../core/errors/auth/forbidden-error'
import { ConflictError } from '../../core/errors/auth/conflict-error'
import { NotFoundError } from '../../core/errors/core/not-found-error'
import { ValidationError } from '../../core/errors/core/validation-error'
import { toLocalDay } from '../reports/shared/period'
import { applySaleStock, revertSaleStock } from '../stock/movement-stock-sync'
import { RegisterMovementUseCase } from '../financial-movement/use-cases/register-movement.use-case'
import type { OperationDevice } from './operation-auth'
import { col, OPERATION_SETTINGS, ORDER_COUNTERS, ORDERS, toOrder } from './operation-store'

const MENU_ITEM_PHOTOS = 'menu_item_photos'
const DAY_MS = 24 * 60 * 60 * 1000

const NOT_ALLOWED = 'Este aparelho não pode fazer isso.'
export const PAID = 'Este pedido já foi pago. Para corrigir, ajuste a venda em Movimentações.'
export const CANCELLED = 'Este pedido foi cancelado.'
export const SETTINGS_MISSING = 'Antes de marcar pedidos como pagos, o dono escolhe em Minha conta → Equipe → Aparelhos de pedidos a conta que recebe e a categoria das vendas.'

/** Contexto de quem age, para o estoque e a venda: o aparelho aparece como `operation:<id>` no histórico. */
function ctxOf (device: OperationDevice): RequestContext {
  return { env: device.env, restaurantId: device.restaurantId, userId: `operation:${device.accessId}` }
}

const PAYMENT_METHOD: Record<OrderPaymentMethod, string> = { cash: 'cash', debit: 'debit', credit: 'credit', pix: 'pix' }

/** Dinheiro e estoque mudam juntos ou não mudam. */
async function inTransaction<T> (fn: (session: ClientSession) => Promise<T>): Promise<T> {
  const session = MongoDBConnection.getInstance().getClient().startSession()
  try {
    let out!: T
    await session.withTransaction(async () => { out = await fn(session) })
    return out
  } finally {
    await session.endSession()
  }
}

/** Pratos ativos do cardápio, com nome e preço de agora. Cada linha guarda a sua observação. */
async function resolveItems (device: OperationDevice, items: OrderItemInput[]): Promise<Document[]> {
  if (items.some((i) => !ObjectId.isValid(i.menuItemId))) throw new ValidationError('Prato inválido no pedido.')
  const ids = [...new Set(items.map((i) => i.menuItemId))].map((id) => new ObjectId(id))
  const dishes = await col(device.env, 'menu_items').find({ _id: { $in: ids }, restaurantId: device.restaurantId }).toArray()
  const byId = new Map(dishes.map((d) => [String(d._id), d]))
  return items.map((i) => {
    const dish = byId.get(i.menuItemId)
    if (!dish || dish.status !== 'active') throw new ValidationError('Um dos pratos saiu do cardápio. Atualize o cardápio e tente de novo.')
    const note = i.note?.trim()
    return { menuItemId: i.menuItemId, name: String(dish.name), unitPrice: Number(dish.price), qty: i.qty, note: note || null }
  })
}

/** Pratos somados por prato, para a baixa de estoque (a observação não muda a ficha técnica). */
function stockLines (items: Document[]): Array<{ menuItemId: string, qty: number }> {
  const byDish = new Map<string, number>()
  for (const i of items) byDish.set(String(i.menuItemId), (byDish.get(String(i.menuItemId)) ?? 0) + Number(i.qty))
  return [...byDish].map(([menuItemId, qty]) => ({ menuItemId, qty }))
}

/** Estoque segue o status: baixado em "em preparo" e "pronto"; devolvido se voltar para "recebido" ou for cancelado. */
const usesStock = (status: OrderStatus): boolean => status === 'preparing' || status === 'ready'

export class OrderService {
  async menu (device: OperationDevice): Promise<OperationMenuItem[]> {
    const docs = await col(device.env, 'menu_items')
      .find({ restaurantId: device.restaurantId, status: 'active' }, { projection: { name: 1, price: 1, category: 1, photoUpdatedAt: 1 } })
      .sort({ category: 1, name: 1 })
      .toArray()
    return docs.map((d) => ({
      id: String(d._id),
      name: String(d.name),
      price: Number(d.price),
      category: d.category ?? null,
      hasPhoto: !!d.photoUpdatedAt,
    }))
  }

  async menuPhoto (device: OperationDevice, menuItemId: string): Promise<{ photo: string | null }> {
    const doc = await col(device.env, MENU_ITEM_PHOTOS).findOne({ restaurantId: device.restaurantId, menuItemId })
    return { photo: doc?.photo ?? null }
  }

  async create (device: OperationDevice, body: OrderCreateRequest, now = new Date()): Promise<Order> {
    if (!canCreateOrder(device.role)) throw new ForbiddenError(NOT_ALLOWED)
    const items = await resolveItems(device, body.items)
    const table = device.role === 'table' ? device.table : (body.table?.trim() || null)
    const day = toLocalDay(now)
    const counter = await col(device.env, ORDER_COUNTERS).findOneAndUpdate(
      { restaurantId: device.restaurantId, day },
      { $inc: { seq: 1 } },
      { upsert: true, returnDocument: 'after' },
    )
    const doc = {
      restaurantId: device.restaurantId,
      day,
      number: Number(counter?.seq),
      table,
      status: 'received',
      items,
      total: orderTotal(items as Array<{ unitPrice: number, qty: number }>),
      note: body.note?.trim() || null,
      createdBy: { accessId: device.accessId, role: device.role, name: device.name },
      statusHistory: [{ status: 'received', at: now, by: device.name }],
      stockApplied: false,
      paid: null,
      calls: [],
      createdAt: now,
      updatedAt: now,
    }
    const res = await col(device.env, ORDERS).insertOne(doc)
    return toOrder({ ...doc, _id: res.insertedId })
  }

  /**
   * Pedidos das últimas 24 horas que ainda importam: os do dia e os que ficaram abertos (sem pagar e sem cancelar) de
   * ontem. A mesa recebe só os seus.
   */
  async list (device: OperationDevice, now = new Date()): Promise<Order[]> {
    const filter: Document = {
      restaurantId: device.restaurantId,
      createdAt: { $gte: new Date(now.getTime() - DAY_MS) },
      $or: [{ day: toLocalDay(now) }, { paid: null, status: { $ne: 'cancelled' } }],
    }
    if (!canSeeAllOrders(device.role)) filter['createdBy.accessId'] = device.accessId
    const docs = await col(device.env, ORDERS).find(filter).sort({ createdAt: 1 }).toArray()
    return docs.map(toOrder)
  }

  private async load (device: OperationDevice, orderId: string): Promise<Document> {
    const doc = ObjectId.isValid(orderId)
      ? await col(device.env, ORDERS).findOne({ _id: new ObjectId(orderId), restaurantId: device.restaurantId })
      : null
    if (!doc) throw new NotFoundError('order', orderId)
    return doc
  }

  /** Quem não gerencia (mesa e garçom) só mexe no próprio pedido, e só enquanto ele está "recebido". */
  private assertCanTouch (device: OperationDevice, order: Document): void {
    if (order.paid) throw new ConflictError(PAID)
    if (order.status === 'cancelled') throw new ConflictError(CANCELLED)
    if (canManageOrders(device.role)) return
    if (order.createdBy?.accessId !== device.accessId) throw new ForbiddenError(NOT_ALLOWED)
    if (order.status !== 'received') throw new ConflictError('A cozinha já começou este pedido. Peça a mudança para a cozinha ou o caixa.')
  }

  async updateItems (device: OperationDevice, orderId: string, input: OrderItemInput[], now = new Date()): Promise<Order> {
    const order = await this.load(device, orderId)
    this.assertCanTouch(device, order)
    const items = await resolveItems(device, input)
    const ctx = ctxOf(device)
    const db = MongoDBConnection.getInstance().getDatabase(device.env)
    await inTransaction(async (session) => {
      if (order.stockApplied) {
        await revertSaleStock(db, ctx, orderId, session)
        await applySaleStock(db, ctx, orderId, stockLines(items), session)
      }
      await col(device.env, ORDERS).updateOne(
        { _id: order._id },
        { $set: { items, total: orderTotal(items as Array<{ unitPrice: number, qty: number }>), updatedAt: now } },
        { session },
      )
    })
    return toOrder(await this.load(device, orderId))
  }

  async setStatus (device: OperationDevice, orderId: string, status: OrderStatus, now = new Date()): Promise<Order> {
    const order = await this.load(device, orderId)
    if (!canManageOrders(device.role) && status !== 'cancelled') throw new ForbiddenError(NOT_ALLOWED)
    this.assertCanTouch(device, order)
    if (!nextOrderStatuses(order.status).includes(status)) throw new ConflictError('Este pedido não pode ir para esse status agora. Atualize a tela.')
    const ctx = ctxOf(device)
    const db = MongoDBConnection.getInstance().getDatabase(device.env)
    const stockApplied = usesStock(status)
    await inTransaction(async (session) => {
      // Baixa no "em preparo"; devolve se voltar para "recebido" ou for cancelado.
      if (stockApplied && !order.stockApplied) await applySaleStock(db, ctx, orderId, stockLines(order.items), session)
      if (!stockApplied && order.stockApplied) await revertSaleStock(db, ctx, orderId, session)
      await col(device.env, ORDERS).updateOne(
        { _id: order._id },
        {
          $set: { status, stockApplied, updatedAt: now },
          $push: { statusHistory: { status, at: now, by: device.name } } as Document,
        },
        { session },
      )
    })
    return toOrder(await this.load(device, orderId))
  }

  /** Cozinha ou caixa chamam o aparelho que fez o pedido (aparece no sininho dele). */
  async call (device: OperationDevice, orderId: string, message: string, now = new Date()): Promise<Order> {
    if (!canManageOrders(device.role)) throw new ForbiddenError(NOT_ALLOWED)
    const order = await this.load(device, orderId)
    const call = {
      id: new ObjectId().toHexString(),
      message: message.trim(),
      at: now,
      byName: device.name,
      targetAccessId: String(order.createdBy.accessId),
      readAt: null,
    }
    await col(device.env, ORDERS).updateOne({ _id: order._id }, { $push: { calls: call } as Document, $set: { updatedAt: now } })
    return toOrder(await this.load(device, orderId))
  }

  /** Chamadas ainda não lidas para este aparelho (últimas 24 horas). */
  async calls (device: OperationDevice, now = new Date()): Promise<OperationCall[]> {
    const docs = await col(device.env, ORDERS)
      .find({ restaurantId: device.restaurantId, createdAt: { $gte: new Date(now.getTime() - DAY_MS) }, calls: { $elemMatch: { targetAccessId: device.accessId, readAt: null } } })
      .toArray()
    return docs.flatMap((o) => (o.calls as Document[])
      .filter((c) => c.targetAccessId === device.accessId && c.readAt == null)
      .map((c) => ({ id: String(c.id), message: String(c.message), at: c.at, byName: String(c.byName), readAt: null, orderId: String(o._id), orderNumber: Number(o.number), table: o.table ?? null })))
      .sort((a, b) => new Date(a.at).getTime() - new Date(b.at).getTime())
  }

  async readCall (device: OperationDevice, orderId: string, callId: string, now = new Date()): Promise<void> {
    if (!ObjectId.isValid(orderId)) throw new NotFoundError('order', orderId)
    await col(device.env, ORDERS).updateOne(
      { _id: new ObjectId(orderId), restaurantId: device.restaurantId },
      { $set: { 'calls.$[c].readAt': now } },
      { arrayFilters: [{ 'c.id': callId, 'c.targetAccessId': device.accessId }] },
    )
  }

  /**
   * Só o caixa marca como pago. Gera a venda nas Movimentações (conta e categoria escolhidas pelo dono), com os pratos e
   * o `orderId`: a baixa de estoque já foi feita pelo pedido e a venda não baixa de novo.
   */
  async pay (device: OperationDevice, orderId: string, method: OrderPaymentMethod, now = new Date()): Promise<Order> {
    if (!canMarkPaid(device.role)) throw new ForbiddenError(NOT_ALLOWED)
    const order = await this.load(device, orderId)
    this.assertCanTouch(device, order)
    await settleOrder(device.env, device.restaurantId, order, { method, byName: device.name, receipt: null }, PAYMENT_METHOD[method], `operation:${device.accessId}`, now)
    return toOrder(await this.load(device, orderId))
  }
}

/**
 * Marca o pedido como pago e gera a venda nas Movimentações, juntos ou nada. Usado pelo caixa (`pay`) e pelo aviso
 * confirmado do Mercado Pago (parte 8b). Dois avisos ou dois cliques não geram duas vendas: só um consegue marcar.
 */
export async function settleOrder (
  env: string,
  restaurantId: string,
  order: Document,
  paid: { method: OrderPaidMethod, byName: string, receipt: string | null },
  movementPaymentMethod: string,
  actor: string,
  now: Date,
): Promise<void> {
  const settings = await col(env, OPERATION_SETTINGS).findOne({ restaurantId })
  if (!settings) throw new ConflictError(SETTINGS_MISSING)
  const ctx: RequestContext = { env, restaurantId, userId: actor }
  const orderId = String(order._id)
  const byDish = new Map<string, { menuItemId: string, name: string, qty: number, unitPrice: number }>()
  for (const i of order.items as Document[]) {
    const cur = byDish.get(String(i.menuItemId))
    if (cur) cur.qty += Number(i.qty)
    else byDish.set(String(i.menuItemId), { menuItemId: String(i.menuItemId), name: String(i.name), qty: Number(i.qty), unitPrice: Number(i.unitPrice) })
  }
  const label = order.table ? `Pedido ${order.number} · Mesa ${order.table}` : `Pedido ${order.number}`
  await inTransaction(async (session) => {
    const mark = await col(env, ORDERS).updateOne(
      { _id: order._id, restaurantId, paid: null, status: { $ne: 'cancelled' } },
      { $set: { paid: { method: paid.method, at: now, byName: paid.byName, movementId: '', receipt: paid.receipt }, updatedAt: now } },
      { session },
    )
    if (mark.modifiedCount !== 1) throw new ConflictError(PAID)
    const movement = await new RegisterMovementUseCase().execute({
      direction: MovementDirection.In,
      title: label,
      grossValue: Number(order.total),
      date: now,
      accountId: String(settings.accountId),
      categoryId: String(settings.categoryId),
      paymentMethod: movementPaymentMethod,
      items: [...byDish.values()].map(({ menuItemId, qty }) => ({ menuItemId, qty })),
      itemsSnapshot: [...byDish.values()],
      orderId,
      confirmDuplicate: true,
    }, ctx, session)
    await col(env, ORDERS).updateOne({ _id: order._id }, { $set: { 'paid.movementId': String(movement._id) } }, { session })
  })
}
