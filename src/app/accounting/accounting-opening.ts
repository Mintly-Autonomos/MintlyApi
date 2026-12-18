import { ObjectId } from 'mongodb'
import { accountingOpeningSchema } from 'mintly-lib'
import type { ActivityStartChange, ActivityStartChangeSource, OpeningValues, RestaurantOpeningView } from 'mintly-lib'
import { NotFoundError } from '../../core/errors/core/not-found-error'
import { ValidationError } from '../../core/errors/core/validation-error'
import { toLocalMonth } from '../reports/shared/period'
import { ACCOUNTING_FIRMS, ACCOUNTING_LINKS, ACTIVITY_START_CHANGES, col } from './accounting-store'
import type { Accountant } from './accounting-auth'

/**
 * Abertura da empresa (Simples Nacional, CGSN 140/2018, art. 22), mantida pelo escritório:
 * - ao ativar o vínculo, se o restaurante não tem abertura, o mês do vínculo vira o mês de abertura;
 * - o escritório vinculado corrige o mês e o faturamento anterior ao Mintly, sempre com motivo;
 * - o dono só vê (o PATCH /restaurants/me recusa esses campos).
 * Os campos continuam os mesmos de `restaurants` (`activityStart`, `revenueBeforeMintly`), que a v1 já lê. Cada
 * mudança vai para `activity_start_changes`, coleção nova que só cresce.
 */

const HISTORY_MAX = 50

const restaurants = (env: string) => col(env, 'restaurants')
const changes = (env: string) => col(env, ACTIVITY_START_CHANGES)

function valuesOf (doc: Record<string, any> | null): OpeningValues {
  return {
    activityStart: typeof doc?.activityStart === 'string' ? doc.activityStart : '',
    revenueBeforeMintly: Array.isArray(doc?.revenueBeforeMintly)
      ? doc.revenueBeforeMintly.map((r: { month: string, amount: number }) => ({ month: r.month, amount: r.amount }))
      : [],
  }
}

async function restaurantOrFail (env: string, restaurantId: string): Promise<Record<string, any>> {
  const doc = ObjectId.isValid(restaurantId)
    ? await restaurants(env).findOne({ _id: new ObjectId(restaurantId) }, { projection: { activityStart: 1, revenueBeforeMintly: 1 } })
    : null
  if (!doc) throw new NotFoundError('restaurant', restaurantId)
  return doc
}

async function record (
  env: string,
  restaurantId: string,
  source: ActivityStartChangeSource,
  firmId: string,
  by: { id: string, name: string } | null,
  before: OpeningValues,
  after: OpeningValues,
  reason: string | null,
  at: Date,
): Promise<void> {
  await changes(env).insertOne({ restaurantId, source, firmId, byId: by?.id ?? null, byName: by?.name ?? null, before, after, reason, at })
}

/**
 * Preenche a abertura com o mês do vínculo, se o restaurante ainda não tem. Grava só se continuar vazia no momento do
 * update (dois vínculos não disputam, e um valor já salvo nunca é trocado aqui).
 */
export async function fillOpeningFromLink (env: string, restaurantId: string, firmId: string, linkedAt: Date): Promise<void> {
  if (!ObjectId.isValid(restaurantId)) return
  const month = toLocalMonth(linkedAt)
  const before = valuesOf(await restaurants(env).findOne({ _id: new ObjectId(restaurantId) }, { projection: { activityStart: 1, revenueBeforeMintly: 1 } }))
  if (before.activityStart !== '') return
  const res = await restaurants(env).updateOne(
    { _id: new ObjectId(restaurantId), $or: [{ activityStart: { $exists: false } }, { activityStart: '' }, { activityStart: null }] },
    { $set: { activityStart: month, 'audit.updatedAt': new Date(), 'audit.updatedBy': `accounting-link:${firmId}` } },
  )
  if (res.modifiedCount !== 1) return
  await record(env, restaurantId, 'link', firmId, null, before, { ...before, activityStart: month }, null, linkedAt)
}

/** Valida e normaliza o que o escritório mandou (sem mês futuro, cada mês uma vez, centavos, em ordem). */
function normalize (body: unknown): { values: OpeningValues, reason: string } {
  const parsed = accountingOpeningSchema.parse(body)
  const current = toLocalMonth(new Date())
  if (parsed.activityStart > current) throw new ValidationError('O mês de abertura não pode ser depois do mês atual.')
  const rows = parsed.revenueBeforeMintly
  if (rows.some((r) => r.month > current)) throw new ValidationError('O faturamento anterior não pode ser de um mês futuro.')
  if (new Set(rows.map((r) => r.month)).size !== rows.length) throw new ValidationError('Cada mês do faturamento anterior aparece uma vez só.')
  const reason = parsed.reason.trim()
  if (reason.length < 3) throw new ValidationError('Explique o motivo da correção.')
  return {
    values: {
      activityStart: parsed.activityStart,
      revenueBeforeMintly: rows
        .map((r) => ({ month: r.month, amount: Math.round(r.amount * 100) / 100 }))
        .sort((a, b) => a.month.localeCompare(b.month)),
    },
    reason,
  }
}

const sameValues = (a: OpeningValues, b: OpeningValues) => JSON.stringify(a) === JSON.stringify(b)

export class AccountingOpening {
  /**
   * Abertura e histórico. Restaurante com escritório ativo e sem abertura (vínculo anterior a esta regra) recebe aqui o
   * mês do vínculo, uma vez só.
   */
  async view (env: string, restaurantId: string): Promise<RestaurantOpeningView> {
    const active = await col(env, ACCOUNTING_LINKS).findOne({ restaurantId, status: 'active' }, { projection: { firmId: 1, acceptedAt: 1 } })
    if (active?.acceptedAt) await fillOpeningFromLink(env, restaurantId, String(active.firmId), active.acceptedAt)
    const [doc, rows] = await Promise.all([
      restaurantOrFail(env, restaurantId),
      changes(env).find({ restaurantId }).sort({ at: -1, _id: -1 }).limit(HISTORY_MAX).toArray(),
    ])
    const firmIds = [...new Set(rows.map((r) => String(r.firmId)))].filter((id) => ObjectId.isValid(id))
    const firms = await col(env, ACCOUNTING_FIRMS).find({ _id: { $in: firmIds.map((id) => new ObjectId(id)) } }, { projection: { name: 1 } }).toArray()
    const firmName = new Map(firms.map((f) => [String(f._id), String(f.name)]))
    const history: ActivityStartChange[] = rows.map((r) => ({
      id: String(r._id),
      at: r.at,
      source: r.source,
      firmName: firmName.get(String(r.firmId)) ?? 'Escritório',
      byName: r.byName ?? null,
      before: r.before,
      after: r.after,
      reason: r.reason ?? null,
    }))
    return { ...valuesOf(doc), history }
  }

  /** O escritório com vínculo ativo corrige a abertura. Sem mudança de valores, nada é gravado. */
  async save (env: string, accountant: Accountant, restaurantId: string, body: unknown): Promise<RestaurantOpeningView> {
    const link = await col(env, ACCOUNTING_LINKS).findOne({ firmId: accountant.firmId, restaurantId, status: 'active' }, { projection: { _id: 1 } })
    if (!link) throw new NotFoundError('accounting_client', restaurantId)
    const { values, reason } = normalize(body)
    const before = valuesOf(await restaurantOrFail(env, restaurantId))
    if (!sameValues(before, values)) {
      const now = new Date()
      await restaurants(env).updateOne(
        { _id: new ObjectId(restaurantId) },
        { $set: { ...values, 'audit.updatedAt': now, 'audit.updatedBy': `accountant:${accountant.id}` } },
      )
      await record(env, restaurantId, 'accountant', accountant.firmId, { id: accountant.id, name: accountant.name }, before, values, reason, now)
    }
    return this.view(env, restaurantId)
  }
}
