import { Db, ObjectId } from 'mongodb'
import {
  isPartnerFor,
  normalizeSupplyName,
  REGION_MIN_RESTAURANTS,
  RecordStatus,
  roundMoney,
  sameRegion,
  SMART_PRICE_WINDOW_DAYS,
  SMART_SPEND_WINDOW_DAYS,
  StockPurchaseStatus,
  weightedUnitCost,
} from 'mintly-lib'
import type {
  PartnerSupplier,
  RegionPrice,
  RegionSupplierRow,
  RegionSuppliersReport,
  RestaurantRegion,
  SmartPurchaseItem,
  SmartPurchasesReport,
  StockItemPrices,
  StockPurchaseLine,
  StockUnit,
  SupplierSummary,
} from 'mintly-lib'
import { RequestContext } from '../../core/context/request-context'
import { NotFoundError } from '../../core/errors/core/not-found-error'
import { Resource } from '../../core/types/resource'
import { STOCK_ITEMS, STOCK_PURCHASES, toObjectId } from './stock-service'

/** Fornecedores parceiros (cadastrados no painel do administrador, parte 6). Só leitura aqui. */
export const PARTNER_SUPPLIERS = 'partner_suppliers'

const DAY_MS = 86_400_000
const num = (v: unknown): number => Number(v ?? 0)
const NO_SUPPLIER = 'Sem fornecedor informado'

/** Uma linha de item de compra já achatada (o que as contas usam). */
interface FlatLine {
  restaurantId: string
  purchaseId: string
  date: Date
  supplierName: string
  stockItemId: string
  itemName: string
  unit: StockUnit
  qtyBase: number
  total: number
  extraCost: number
  unitCost: number
  unitCostNoFreight: number
  /** Frete + transporte da compra inteira (para o frete médio por compra). */
  purchaseExtra: number
}

/** Chave do "mesmo insumo" entre restaurantes: nome normalizado + unidade-base. */
const supplyKey = (name: string, unit: string) => `${normalizeSupplyName(name)}|${unit}`

async function loadRegion (db: Db, restaurantId: string): Promise<RestaurantRegion | null> {
  if (!ObjectId.isValid(restaurantId)) return null
  const r = await db.collection('restaurants').findOne({ _id: new ObjectId(restaurantId) }, { projection: { region: 1 } })
  return r?.region?.uf && r?.region?.city ? { uf: r.region.uf, city: r.region.city } : null
}

/** Restaurantes da mesma cidade (inclui o próprio). A cidade é comparada sem acento e sem maiúscula. */
async function regionRestaurantIds (db: Db, region: RestaurantRegion): Promise<string[]> {
  const list = await db.collection('restaurants').find({ 'region.uf': region.uf }, { projection: { region: 1 } }).toArray()
  return list.filter((r) => sameRegion(r.region, region)).map((r) => String(r._id))
}

async function loadPartners (db: Db): Promise<PartnerSupplier[]> {
  return (await db.collection(PARTNER_SUPPLIERS).find({ active: true }).toArray()) as unknown as PartnerSupplier[]
}

/** Itens das compras não canceladas, desde `from`, dos restaurantes dados (opcionalmente de um insumo só). */
async function purchaseLines (db: Db, restaurantIds: string[], from: Date, stockItemId?: string): Promise<FlatLine[]> {
  const purchases = await db.collection(STOCK_PURCHASES)
    .find(
      { restaurantId: { $in: restaurantIds }, status: { $ne: StockPurchaseStatus.Cancelled }, date: { $gte: from }, ...(stockItemId ? { 'items.stockItemId': stockItemId } : {}) },
      { projection: { restaurantId: 1, date: 1, supplierName: 1, items: 1, freight: 1, transportCost: 1 } },
    )
    .toArray()
  const out: FlatLine[] = []
  for (const p of purchases) {
    for (const it of (p.items ?? []) as Array<Record<string, any>>) {
      if (stockItemId && String(it.stockItemId) !== stockItemId) continue
      out.push({
        restaurantId: String(p.restaurantId),
        purchaseId: String(p._id),
        date: p.date,
        supplierName: String(p.supplierName ?? '').trim(),
        stockItemId: String(it.stockItemId),
        itemName: String(it.name ?? ''),
        unit: it.unit as StockUnit,
        qtyBase: num(it.qtyBase),
        total: num(it.total),
        extraCost: num(it.extraCost),
        unitCost: num(it.unitCost),
        unitCostNoFreight: num(it.unitCostNoFreight),
        purchaseExtra: num(p.freight) + num(p.transportCost),
      })
    }
  }
  return out
}

/** O nome que mais aparece num grupo (para mostrar "Laticínios Boa Vista" e não "laticinios boa vista"). */
function mostCommon (names: string[]): string {
  const count = new Map<string, number>()
  for (const n of names) count.set(n, (count.get(n) ?? 0) + 1)
  return [...count].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0], 'pt-BR'))[0]?.[0] ?? ''
}

/**
 * Preço do mesmo insumo por fornecedor na região, só com `REGION_MIN_RESTAURANTS` restaurantes ou mais (nada que
 * identifique um restaurante sai daqui: só médias e contagens). Compra sem fornecedor não entra.
 */
function regionPricesByKey (lines: FlatLine[], region: RestaurantRegion | null, partners: PartnerSupplier[]): Map<string, RegionPrice[]> {
  const groups = new Map<string, Map<string, FlatLine[]>>()
  for (const l of lines) {
    const supplier = normalizeSupplyName(l.supplierName)
    if (!supplier || !(l.qtyBase > 0)) continue
    const key = supplyKey(l.itemName, l.unit)
    const bySupplier = groups.get(key) ?? new Map<string, FlatLine[]>()
    bySupplier.set(supplier, [...(bySupplier.get(supplier) ?? []), l])
    groups.set(key, bySupplier)
  }
  const out = new Map<string, RegionPrice[]>()
  for (const [key, bySupplier] of groups) {
    const rows: RegionPrice[] = []
    for (const ls of bySupplier.values()) {
      const restaurants = new Set(ls.map((l) => l.restaurantId)).size
      if (restaurants < REGION_MIN_RESTAURANTS) continue
      const avgUnitCost = weightedUnitCost(ls.map((l) => ({ qty: l.qtyBase, unitCost: l.unitCost })))
      const avgUnitCostNoFreight = weightedUnitCost(ls.map((l) => ({ qty: l.qtyBase, unitCost: l.unitCostNoFreight })))
      const supplierName = mostCommon(ls.map((l) => l.supplierName))
      rows.push({
        supplierName,
        restaurants,
        purchases: new Set(ls.map((l) => l.purchaseId)).size,
        avgUnitCost,
        avgUnitCostNoFreight,
        avgFreightPerUnit: Math.max(0, Math.round((avgUnitCost - avgUnitCostNoFreight) * 1e6) / 1e6),
        recommended: isPartnerFor(supplierName, region, partners),
      })
    }
    if (rows.length) out.set(key, rows.sort((a, b) => a.avgUnitCost - b.avgUnitCost || Number(b.recommended) - Number(a.recommended)))
  }
  return out
}

async function regionContext (db: Db, ctx: RequestContext, from: Date) {
  const region = await loadRegion(db, String(ctx.restaurantId))
  if (!region) return { region, lines: [] as FlatLine[], partners: [] as PartnerSupplier[] }
  const [ids, partners] = await Promise.all([regionRestaurantIds(db, region), loadPartners(db)])
  return { region, lines: await purchaseLines(db, ids, from), partners }
}

/** GET /stock/smart-purchases — uma linha por insumo ativo: gasto de 30 dias, preço médio e o melhor da região. */
export async function buildSmartPurchases (db: Db, ctx: RequestContext, now: Date): Promise<SmartPurchasesReport> {
  const restaurantId = String(ctx.restaurantId)
  const from = new Date(now.getTime() - SMART_PRICE_WINDOW_DAYS * DAY_MS)
  const from30 = new Date(now.getTime() - SMART_SPEND_WINDOW_DAYS * DAY_MS)
  const [items, mine, reg] = await Promise.all([
    db.collection(STOCK_ITEMS).find({ restaurantId, status: RecordStatus.Active }).toArray(),
    purchaseLines(db, [restaurantId], from),
    regionContext(db, ctx, from),
  ])
  const regionPrices = regionPricesByKey(reg.lines, reg.region, reg.partners)
  const rows: SmartPurchaseItem[] = items.map((item) => {
    const id = String(item._id)
    const lines = mine.filter((l) => l.stockItemId === id).sort((a, b) => b.date.getTime() - a.date.getTime())
    const last30 = lines.filter((l) => l.date >= from30)
    const qty30 = last30.reduce((s, l) => s + l.qtyBase, 0)
    const avgUnitCost = weightedUnitCost(lines.map((l) => ({ qty: l.qtyBase, unitCost: l.unitCost })))
    const best = regionPrices.get(supplyKey(item.name, item.unit))?.[0]
    // Economia possível: a quantidade dos últimos 30 dias pelo preço do mais barato da região (frete incluído).
    const reference = avgUnitCost || num(item.lastUnitCost)
    const potential = best && reference > best.avgUnitCost ? roundMoney((reference - best.avgUnitCost) * qty30) : 0
    return {
      stockItemId: id,
      name: item.name,
      unit: item.unit as StockUnit,
      spent30: roundMoney(last30.reduce((s, l) => s + l.total + l.extraCost, 0)),
      qty30: Math.round(qty30 * 1000) / 1000,
      purchases30: new Set(last30.map((l) => l.purchaseId)).size,
      avgUnitCost,
      ...(item.lastUnitCost != null ? { lastUnitCost: num(item.lastUnitCost) } : {}),
      ...(lines[0]?.supplierName ? { lastSupplier: lines[0].supplierName } : {}),
      ...(best ? { regionBest: best } : {}),
      potentialSavings30: potential,
    }
  })
  rows.sort((a, b) => b.spent30 - a.spent30 || a.name.localeCompare(b.name, 'pt-BR'))
  return {
    region: reg.region,
    minRestaurants: REGION_MIN_RESTAURANTS,
    items: rows,
    totalSpent30: roundMoney(rows.reduce((s, r) => s + r.spent30, 0)),
    totalPotentialSavings30: roundMoney(rows.reduce((s, r) => s + r.potentialSavings30, 0)),
  }
}

/** GET /stock/prices/:id — histórico do insumo, médias, por fornecedor e o mesmo insumo na região. */
export async function buildItemPrices (db: Db, ctx: RequestContext, id: string, now: Date): Promise<StockItemPrices> {
  const restaurantId = String(ctx.restaurantId)
  const _id = toObjectId(id)
  const item = _id ? await db.collection(STOCK_ITEMS).findOne({ _id, restaurantId }) : null
  if (!item) throw new NotFoundError(Resource.StockItem, id)
  const from = new Date(now.getTime() - SMART_PRICE_WINDOW_DAYS * DAY_MS)
  const [mine, reg] = await Promise.all([purchaseLines(db, [restaurantId], from, String(item._id)), regionContext(db, ctx, from)])
  mine.sort((a, b) => b.date.getTime() - a.date.getTime())

  const bySupplier = new Map<string, FlatLine[]>()
  for (const l of mine) {
    const key = normalizeSupplyName(l.supplierName) || NO_SUPPLIER
    bySupplier.set(key, [...(bySupplier.get(key) ?? []), l])
  }
  const suppliers: SupplierSummary[] = [...bySupplier.values()].map((ls) => {
    const name = mostCommon(ls.map((l) => l.supplierName)) || NO_SUPPLIER
    return {
      supplierName: name,
      purchases: new Set(ls.map((l) => l.purchaseId)).size,
      qtyBase: Math.round(ls.reduce((s, l) => s + l.qtyBase, 0) * 1000) / 1000,
      avgUnitCost: weightedUnitCost(ls.map((l) => ({ qty: l.qtyBase, unitCost: l.unitCost }))),
      avgUnitCostNoFreight: weightedUnitCost(ls.map((l) => ({ qty: l.qtyBase, unitCost: l.unitCostNoFreight }))),
      lastDate: ls[0].date,
      recommended: name !== NO_SUPPLIER && isPartnerFor(name, reg.region, reg.partners),
    }
  }).sort((a, b) => a.avgUnitCost - b.avgUnitCost)

  const costs = mine.map((l) => l.unitCost)
  const lines: StockPurchaseLine[] = mine.slice(0, 30).map((l) => ({
    purchaseId: l.purchaseId,
    date: l.date,
    ...(l.supplierName ? { supplierName: l.supplierName } : {}),
    qtyBase: l.qtyBase,
    total: l.total,
    extraCost: l.extraCost,
    unitCost: l.unitCost,
    unitCostNoFreight: l.unitCostNoFreight,
  }))
  return {
    stockItemId: String(item._id),
    name: item.name,
    unit: item.unit as StockUnit,
    lines,
    avgUnitCost: weightedUnitCost(mine.map((l) => ({ qty: l.qtyBase, unitCost: l.unitCost }))),
    avgUnitCostNoFreight: weightedUnitCost(mine.map((l) => ({ qty: l.qtyBase, unitCost: l.unitCostNoFreight }))),
    minUnitCost: costs.length ? Math.min(...costs) : 0,
    maxUnitCost: costs.length ? Math.max(...costs) : 0,
    bySupplier: suppliers,
    region: reg.region,
    regionPrices: regionPricesByKey(reg.lines, reg.region, reg.partners).get(supplyKey(item.name, item.unit)) ?? [],
  }
}

/** GET /stock/suppliers/region — fornecedores da cidade com 3 ou mais restaurantes, anônimos. */
export async function buildRegionSuppliers (db: Db, ctx: RequestContext, now: Date): Promise<RegionSuppliersReport> {
  const from = new Date(now.getTime() - SMART_PRICE_WINDOW_DAYS * DAY_MS)
  const reg = await regionContext(db, ctx, from)
  if (!reg.region) return { region: null, minRestaurants: REGION_MIN_RESTAURANTS, suppliers: [] }
  const bySupplier = new Map<string, FlatLine[]>()
  for (const l of reg.lines) {
    const key = normalizeSupplyName(l.supplierName)
    if (!key) continue
    bySupplier.set(key, [...(bySupplier.get(key) ?? []), l])
  }
  const suppliers: RegionSupplierRow[] = []
  for (const ls of bySupplier.values()) {
    const restaurants = new Set(ls.map((l) => l.restaurantId)).size
    if (restaurants < REGION_MIN_RESTAURANTS) continue
    const purchases = new Map(ls.map((l) => [l.purchaseId, l.purchaseExtra]))
    const byItem = new Map<string, FlatLine[]>()
    for (const l of ls) byItem.set(supplyKey(l.itemName, l.unit), [...(byItem.get(supplyKey(l.itemName, l.unit)) ?? []), l])
    const supplierName = mostCommon(ls.map((l) => l.supplierName))
    suppliers.push({
      supplierName,
      restaurants,
      purchases: purchases.size,
      avgFreight: roundMoney([...purchases.values()].reduce((s, v) => s + v, 0) / purchases.size),
      recommended: isPartnerFor(supplierName, reg.region, reg.partners),
      // Insumo só aparece se também foi comprado por 3 restaurantes ou mais nesse fornecedor (o nome é digitado
      // por cada restaurante: um insumo de um restaurante só poderia identificá-lo).
      items: [...byItem.values()]
        .filter((il) => new Set(il.map((l) => l.restaurantId)).size >= REGION_MIN_RESTAURANTS)
        .map((il) => ({
          name: mostCommon(il.map((l) => l.itemName)),
          unit: il[0].unit,
          avgUnitCost: weightedUnitCost(il.map((l) => ({ qty: l.qtyBase, unitCost: l.unitCost }))),
          avgUnitCostNoFreight: weightedUnitCost(il.map((l) => ({ qty: l.qtyBase, unitCost: l.unitCostNoFreight }))),
          purchases: new Set(il.map((l) => l.purchaseId)).size,
        }))
        .sort((a, b) => b.purchases - a.purchases || a.name.localeCompare(b.name, 'pt-BR'))
        .slice(0, 8),
    })
  }
  suppliers.sort((a, b) => Number(b.recommended) - Number(a.recommended) || b.restaurants - a.restaurants || b.purchases - a.purchases)
  return { region: reg.region, minRestaurants: REGION_MIN_RESTAURANTS, suppliers }
}
