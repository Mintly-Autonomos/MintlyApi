import { Db } from 'mongodb'
import { daysUntilExpiry, RecordStatus, roundMoney, STOCK_EXPIRY_ALERT_DAYS } from 'mintly-lib'
import type { StockAlerts, StockLotAlert, StockLowAlert } from 'mintly-lib'
import { RequestContext } from '../../core/context/request-context'
import { STOCK_ITEMS, STOCK_LOTS } from './stock-service'

const DAY_MS = 86_400_000

/** Lotes vencendo (até 3 dias) e vencidos, e insumos ativos no estoque mínimo ou abaixo dele (avisos e Despensa). */
export async function buildStockAlerts (database: Db, ctx: RequestContext, now: Date): Promise<StockAlerts> {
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
  return { alertDays, expiring, expired, lowStock }
}
