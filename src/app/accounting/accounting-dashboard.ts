import { ObjectId } from 'mongodb'
import { DAS_DUE_DAY, DEFAULT_SUBSCRIPTION_TIER, MovementStatus, SIMPLES_CAP_WARNING_PCT, TaxRegime, computeCommission } from 'mintly-lib'
import type { AccountingClientRow, AccountingDashboard, AccountingWarning, CommissionPayment } from 'mintly-lib'
import { addMonths, startOfLocalMonth, toLocalDay, toLocalMonth } from '../reports/shared/period'
import { TaxContextLoader } from '../tax/tax-context'
import { SIMPLES_LIMIT, buildTaxProfile } from '../tax/tax-rules'
import { PAYMENTS_COLLECTION } from '../subscription/payment-repository'
import { firmOf } from './accounting-auth'
import { toPendingList } from './accounting-links'
import type { LinkDoc } from './accounting-links'
import { ACCOUNTING_EXPORTS, ACCOUNTING_LINKS, col } from './accounting-store'

const round2 = (n: number) => Math.round(n * 100) / 100

/** Pagamentos de assinatura efetivamente pagos durante o vínculo (estornado ou recusado não entra). */
async function paidDuring (env: string, link: LinkDoc): Promise<CommissionPayment[]> {
  const docs = await col(env, PAYMENTS_COLLECTION)
    .find({ restaurantId: link.restaurantId, status: 'approved' }, { projection: { appliedAt: 1, updatedAt: 1, months: 1, amountCents: 1 } })
    .toArray()
  const from = new Date(link.acceptedAt).getTime()
  const to = link.endedAt ? new Date(link.endedAt).getTime() : Infinity
  return docs
    .map((p) => ({ paidAt: new Date(p.appliedAt ?? p.updatedAt), months: Number(p.months), amountCents: Number(p.amountCents) }))
    .filter((p) => p.paidAt.getTime() >= from && p.paidAt.getTime() < to)
}

/**
 * Avisos de um cliente no mês `month` (o corrente): o mês anterior sem lançamento, o DAS do mês anterior (vence no dia
 * 20), o faturamento perto do teto do Simples ou do MEI, o regime não configurado, a exportação do mês anterior ainda
 * não feita pelo escritório e a assinatura vencida.
 */
async function warningsOf (env: string, restaurant: Record<string, any>, firmId: string, now: Date): Promise<{ warnings: AccountingWarning[], lastExportMonth: string | null }> {
  const restaurantId = String(restaurant._id)
  const month = toLocalMonth(now)
  const previous = addMonths(month, -1)
  const regime = (restaurant.taxRegime ?? null) as TaxRegime | null
  const [movement, exports, tax] = await Promise.all([
    col(env, 'financial_movements').findOne(
      { restaurantId, status: { $ne: MovementStatus.Cancelled }, date: { $gte: startOfLocalMonth(previous), $lt: startOfLocalMonth(month) } },
      { projection: { _id: 1 } },
    ),
    col(env, ACCOUNTING_EXPORTS).find({ firmId, restaurantId }, { projection: { month: 1 } }).sort({ month: -1 }).limit(1).toArray(),
    new TaxContextLoader().load({ env, restaurantId }, { regime, restaurant, months: [previous, month] }),
  ])
  const warnings: AccountingWarning[] = []
  const endsAt = restaurant.subscription?.endsAt ? new Date(restaurant.subscription.endsAt) : null
  if (!endsAt || endsAt <= now) warnings.push({ kind: 'subscriptionInactive' })
  if (!movement) warnings.push({ kind: 'noMovements', month: previous })
  const lastExportMonth = exports[0]?.month ?? null
  if (lastExportMonth == null || lastExportMonth < previous) warnings.push({ kind: 'exportPending', month: previous })

  if (regime == null) {
    warnings.push({ kind: 'regimeNotConfigured' })
    return { warnings, lastExportMonth }
  }
  const mei = regime === TaxRegime.Mei
  if (Number(toLocalDay(now).slice(8)) <= DAS_DUE_DAY) {
    const t = tax.taxOf(previous)
    const revenue = tax.history.revenueByMonth.get(previous) ?? 0
    // MEI sem DAS configurado nem pago ainda: sem estimativa (null), em vez de um R$ 0 enganoso.
    const estimate = mei ? t.fixedAmount : t.effectiveRate! * revenue
    warnings.push({ kind: 'dasDue', month: previous, dueDate: `${month}-${DAS_DUE_DAY}`, regime: mei ? 'mei' : 'simples', estimate: Number(estimate) > 0 ? round2(Number(estimate)) : null })
  }
  const profile = buildTaxProfile({
    regime,
    referenceMonth: month,
    firstMonth: tax.history.firstMonth,
    revenueByMonth: tax.history.revenueByMonth,
    unknownMonths: tax.history.unknownMonths,
    meiMonthlyDas: tax.das.get(month)?.value ?? null,
  })
  if (mei) {
    if (profile.insights.some((i) => i.kind === 'meiCapNear')) {
      warnings.push({ kind: 'meiCapNear', usedPct: profile.meiCap!.usedPct, yearToDateRevenue: profile.meiCap!.yearToDateRevenue })
    }
  } else if (profile.rbt12 > SIMPLES_LIMIT) {
    warnings.push({ kind: 'simplesLimitExceeded', rbt12: profile.rbt12 })
  } else if (profile.rbt12 >= SIMPLES_LIMIT * SIMPLES_CAP_WARNING_PCT) {
    warnings.push({ kind: 'simplesCapNear', usedPct: profile.rbt12 / SIMPLES_LIMIT, rbt12: profile.rbt12 })
  }
  return { warnings, lastExportMonth }
}

/** Painel do escritório (fase 2, parte 7): clientes com avisos e comissão, pendências e quanto o escritório ganhou. */
export async function buildAccountingDashboard (env: string, firmId: string, now: Date = new Date()): Promise<AccountingDashboard> {
  const docs = await col(env, ACCOUNTING_LINKS).find({ firmId }).sort({ createdAt: -1 }).toArray()
  const active = docs.filter((d) => d.status === 'active')
  const earning = docs.filter((d) => d.acceptedAt != null)
  const restaurants = await col(env, 'restaurants')
    .find({ _id: { $in: active.map((d) => new ObjectId(d.restaurantId as string)) } })
    .toArray()
  const byId = new Map(restaurants.map((r) => [String(r._id), r]))

  const commissions = new Map<string, ReturnType<typeof computeCommission>>()
  await Promise.all(earning.map(async (l) => { commissions.set(String(l._id), computeCommission(await paidDuring(env, l))) }))

  const clients: AccountingClientRow[] = []
  for (const link of active) {
    const r = byId.get(link.restaurantId)
    if (!r) continue
    const { warnings, lastExportMonth } = await warningsOf(env, r, firmId, now)
    const c = commissions.get(String(link._id))!
    const endsAt = r.subscription?.endsAt ? new Date(r.subscription.endsAt) : null
    clients.push({
      linkId: String(link._id),
      restaurantId: link.restaurantId,
      restaurantName: String(r.name),
      since: link.acceptedAt,
      subscription: { status: endsAt == null ? 'none' : endsAt > now ? 'active' : 'expired', endsAt, tier: r.subscription?.tier ?? DEFAULT_SUBSCRIPTION_TIER },
      warnings,
      commission: { paidMonths: c.paidMonths, nextRate: c.nextRate, totalCents: c.totalCents },
      lastExportMonth,
    })
  }
  clients.sort((a, b) => b.warnings.length - a.warnings.length || a.restaurantName.localeCompare(b.restaurantName, 'pt-BR'))

  const thisMonth = toLocalMonth(now)
  const months = Array.from({ length: 12 }, (_, i) => addMonths(thisMonth, i - 11))
  const perMonth = new Map(months.map((m) => [m, 0]))
  let totalCents = 0
  for (const c of commissions.values()) {
    for (const line of c.lines) {
      totalCents += line.commissionCents
      const m = toLocalMonth(line.paidAt)
      if (perMonth.has(m)) perMonth.set(m, perMonth.get(m)! + line.commissionCents)
    }
  }
  const byMonth = months.map((m) => ({ month: m, cents: perMonth.get(m)! }))

  return {
    firm: await firmOf(env, firmId),
    clients,
    pending: await toPendingList(env, docs.filter((d) => d.status === 'pending')),
    income: {
      thisMonthCents: perMonth.get(thisMonth)!,
      last12MonthsCents: byMonth.reduce((s, m) => s + m.cents, 0),
      totalCents,
      byMonth,
    },
  }
}
