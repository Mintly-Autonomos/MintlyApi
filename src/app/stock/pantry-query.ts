import { Db } from 'mongodb'
import {
  coverageDays,
  PANTRY_CARD_ITEMS_MAX,
  PANTRY_PRICE_LOOKBACK_DAYS,
  PANTRY_PRICE_UP_MIN,
  PANTRY_USAGE_WINDOW_DAYS,
  priceIncrease,
  RecordStatus,
  roundMoney,
  roundQty,
  StockMoveKind,
  StockPurchaseStatus,
  suggestPurchase,
} from 'mintly-lib'
import type { PantryBuyItem, PantryExpiryItem, PantryPriceItem, PantryReport, PantryWasteItem, StockUnit } from 'mintly-lib'
import { RequestContext } from '../../core/context/request-context'
import { addMonths, parseReferenceMonth, startOfLocalMonth, toLocalMonth } from '../reports/shared/period'
import { buildStockAlerts } from './stock-alerts'
import { STOCK_ITEMS, STOCK_LOTS, STOCK_MOVES, STOCK_PURCHASES } from './stock-service'

const DAY_MS = 86_400_000

/** O que saiu do estoque de verdade (compra cancelada não é consumo: é o lote que nunca deveria ter entrado). */
const OUTFLOW_KINDS = [StockMoveKind.Sale, StockMoveKind.SaleCancel, StockMoveKind.Loss, StockMoveKind.Expired, StockMoveKind.Consumption, StockMoveKind.Count]
/** Uso que pede reposição: vendas, consumo interno e perdas (vencido descartado não é motivo para comprar mais). */
const USAGE_KINDS = [StockMoveKind.Sale, StockMoveKind.SaleCancel, StockMoveKind.Consumption, StockMoveKind.Loss]

const num = (v: unknown): number => Number(v ?? 0)

/**
 * Despensa (fase 2, parte 4). Tudo a custo, a partir das coleções do estoque (nada da v1 é lido além dos pratos).
 *
 * - Saldo, avisos e sugestões são de HOJE; compras, CMV e desperdício são do mês pedido (padrão: o atual).
 * - CMV teórico: o que as vendas tiraram pela ficha. CMV real: tudo o que saiu (vendas, perdas, vencidos, consumo
 *   interno, contagens). A diferença é o que se perdeu fora das vendas.
 * - Desperdício: perdas, vencidos descartados e contagens que acharam menos do que o sistema tinha.
 */
export async function buildPantryReport (database: Db, ctx: RequestContext, monthParam: string | undefined, now: Date): Promise<PantryReport> {
  const restaurantId = ctx.restaurantId
  const month = parseReferenceMonth(monthParam, now)
  const prevMonth = addMonths(month, -1)
  const monthStart = startOfLocalMonth(month)
  const monthEnd = startOfLocalMonth(addMonths(month, 1))
  const prevStart = startOfLocalMonth(prevMonth)
  const usageFrom = new Date(now.getTime() - PANTRY_USAGE_WINDOW_DAYS * DAY_MS)
  const priceFrom = new Date(now.getTime() - PANTRY_PRICE_LOOKBACK_DAYS * DAY_MS)

  const [items, anyItem, alerts, openLots, purchases, monthMoves, usageMoves, recentLots] = await Promise.all([
    database.collection(STOCK_ITEMS).find({ restaurantId, status: RecordStatus.Active }).toArray(),
    database.collection(STOCK_ITEMS).findOne({ restaurantId }, { projection: { _id: 1 } }),
    buildStockAlerts(database, ctx, now),
    database.collection(STOCK_LOTS).find({ restaurantId, qtyRemaining: { $gt: 0 } }, { projection: { qtyRemaining: 1, unitCost: 1 } }).toArray(),
    database.collection(STOCK_PURCHASES)
      .find({ restaurantId, status: { $ne: StockPurchaseStatus.Cancelled }, date: { $gte: prevStart, $lt: monthEnd } }, { projection: { date: 1, total: 1 } })
      .toArray(),
    database.collection(STOCK_MOVES)
      .find({ restaurantId, kind: { $in: OUTFLOW_KINDS }, date: { $gte: prevStart, $lt: monthEnd } }, { projection: { stockItemId: 1, kind: 1, value: 1, date: 1 } })
      .toArray(),
    database.collection(STOCK_MOVES)
      .find({ restaurantId, kind: { $in: OUTFLOW_KINDS }, date: { $gte: usageFrom, $lte: now } }, { projection: { stockItemId: 1, kind: 1, qty: 1, value: 1 } })
      .toArray(),
    database.collection(STOCK_LOTS)
      .find({ restaurantId, purchaseId: { $exists: true }, receivedAt: { $gte: priceFrom } }, { projection: { stockItemId: 1, unitCostNoFreight: 1, receivedAt: 1, supplierName: 1, purchaseId: 1 } })
      .sort({ receivedAt: 1, _id: 1 })
      .toArray(),
  ])
  const byId = new Map(items.map((i) => [String(i._id), i]))
  const nameOf = (id: string) => String(byId.get(id)?.name ?? '')

  // ---------- Indicadores ----------
  const stockValue = roundMoney(openLots.reduce((s, l) => s + num(l.qtyRemaining) * num(l.unitCost), 0))
  const purchasesIn = (m: string) => roundMoney(purchases.filter((p) => toLocalMonth(p.date) === m).reduce((s, p) => s + num(p.total), 0))
  const inMonth = monthMoves.filter((m) => m.date >= monthStart)
  const spent = (list: typeof monthMoves) => roundMoney(-list.reduce((s, m) => s + num(m.value), 0))
  const isWaste = (m: Record<string, any>) =>
    m.kind === StockMoveKind.Loss || m.kind === StockMoveKind.Expired || (m.kind === StockMoveKind.Count && num(m.value) < 0)
  const cmvTheoretical = spent(inMonth.filter((m) => m.kind === StockMoveKind.Sale || m.kind === StockMoveKind.SaleCancel))
  const cmvReal = spent(inMonth)
  const outflowLastDays = -usageMoves.reduce((s, m) => s + num(m.value), 0)

  // ---------- O que comprar ----------
  const usedQty = new Map<string, number>()
  for (const m of usageMoves) {
    if (!USAGE_KINDS.includes(m.kind)) continue
    usedQty.set(String(m.stockItemId), (usedQty.get(String(m.stockItemId)) ?? 0) - num(m.qty))
  }
  const buy: PantryBuyItem[] = []
  for (const item of items) {
    const id = String(item._id)
    const rawUse = Math.max(0, usedQty.get(id) ?? 0) / PANTRY_USAGE_WINDOW_DAYS
    const dailyUse = roundQty(rawUse)
    const qtyOnHand = num(item.qtyOnHand)
    const minQty = num(item.minQty)
    const s = suggestPurchase({ qtyOnHand, minQty, dailyUse: rawUse })
    if (!s) continue
    const unitCost = item.lastUnitCost != null ? num(item.lastUnitCost) : num(item.avgUnitCost)
    buy.push({
      stockItemId: id,
      name: item.name,
      unit: item.unit as StockUnit,
      qtyOnHand,
      minQty,
      dailyUse,
      daysLeft: s.daysLeft,
      suggestQty: s.suggestQty,
      estimatedCost: roundMoney(s.suggestQty * unitCost),
    })
  }
  // Mais urgente primeiro: o que acaba antes; sem uso (só abaixo do mínimo) por último, pelo quanto falta.
  buy.sort((a, b) => (a.daysLeft ?? Infinity) - (b.daysLeft ?? Infinity) || a.qtyOnHand / (a.minQty || 1) - b.qtyOnHand / (b.minQty || 1))

  // ---------- O que usar antes de vencer ----------
  const expiringIds = [...new Set(alerts.expiring.map((a) => a.stockItemId))]
  const dishes = expiringIds.length
    ? await database.collection('menu_items')
      .find({ restaurantId, status: RecordStatus.Active, 'recipe.stockItemId': { $in: expiringIds } }, { projection: { name: 1, recipe: 1 } })
      .toArray()
    : []
  const dishesOf = (stockItemId: string) => dishes
    .filter((d) => (d.recipe ?? []).some((l: any) => String(l.stockItemId) === stockItemId))
    .map((d) => String(d.name))
    .sort((a, b) => a.localeCompare(b, 'pt-BR'))
  const useFirst: PantryExpiryItem[] = alerts.expiring.map((a) => ({ ...a, dishes: dishesOf(a.stockItemId) }))

  // ---------- Preço que subiu ----------
  const lotsByItem = new Map<string, typeof recentLots>()
  for (const l of recentLots) {
    const id = String(l.stockItemId)
    if (!byId.has(id)) continue
    lotsByItem.set(id, [...(lotsByItem.get(id) ?? []), l])
  }
  const priceUp: PantryPriceItem[] = []
  for (const [id, lots] of lotsByItem) {
    const last = lots[lots.length - 1]
    // Mesma compra com dois lotes do mesmo insumo não é "compra anterior".
    const previous = lots.filter((l) => String(l.purchaseId) !== String(last.purchaseId)).map((l) => num(l.unitCostNoFreight))
    const increase = priceIncrease(num(last.unitCostNoFreight), previous)
    if (increase == null || increase < PANTRY_PRICE_UP_MIN) continue
    const prevAvg = previous.reduce((s, v) => s + v, 0) / previous.length
    priceUp.push({
      stockItemId: id,
      name: nameOf(id),
      unit: byId.get(id)!.unit as StockUnit,
      lastUnitCost: num(last.unitCostNoFreight),
      previousUnitCost: Math.round(prevAvg * 1e6) / 1e6,
      increase,
      ...(last.supplierName ? { lastSupplier: String(last.supplierName) } : {}),
    })
  }
  priceUp.sort((a, b) => b.increase - a.increase)

  // ---------- Desperdício ----------
  const wasteBy = new Map<string, number>()
  for (const m of inMonth.filter(isWaste)) wasteBy.set(String(m.stockItemId), (wasteBy.get(String(m.stockItemId)) ?? 0) - num(m.value))
  const wasteItems: PantryWasteItem[] = [...wasteBy]
    .map(([id, value]) => ({ stockItemId: id, name: nameOf(id) || 'Insumo inativo', value: roundMoney(value) }))
    .filter((w) => w.value > 0)
    .sort((a, b) => b.value - a.value)

  return {
    month,
    alertDays: alerts.alertDays,
    empty: !anyItem,
    indicators: {
      stockValue,
      expiringCount: alerts.expiring.length,
      expiringValue: roundMoney(alerts.expiring.reduce((s, a) => s + a.value, 0)),
      expiredCount: alerts.expired.length,
      expiredValue: roundMoney(alerts.expired.reduce((s, a) => s + a.value, 0)),
      lowStockCount: alerts.lowStock.length,
      purchasesMonth: purchasesIn(month),
      purchasesPrevMonth: purchasesIn(prevMonth),
      cmvTheoretical,
      cmvReal,
      coverageDays: coverageDays(stockValue, outflowLastDays),
    },
    cards: [
      { kind: 'buyThisWeek', items: buy.slice(0, PANTRY_CARD_ITEMS_MAX) },
      { kind: 'useBeforeExpiry', items: useFirst.slice(0, PANTRY_CARD_ITEMS_MAX) },
      { kind: 'priceUp', items: priceUp.slice(0, PANTRY_CARD_ITEMS_MAX) },
      {
        kind: 'wasteMonth',
        value: roundMoney(wasteItems.reduce((s, w) => s + w.value, 0)),
        prevValue: spent(monthMoves.filter((m) => m.date < monthStart && isWaste(m))),
        items: wasteItems.slice(0, PANTRY_CARD_ITEMS_MAX),
      },
    ],
  }
}
