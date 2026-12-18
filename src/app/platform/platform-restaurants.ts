import { ObjectId } from 'mongodb'
import {
  DEFAULT_SUBSCRIPTION_TIER,
  MemberProfile,
  PLATFORM_PAGE_SIZE,
  SUBSCRIPTION_TIER_LABEL,
  UserRole,
  platformBanSchema,
  platformOwnerChangeSchema,
} from 'mintly-lib'
import type {
  PlatformBanResult,
  PlatformHistoryEntry,
  PlatformMember,
  PlatformPage,
  PlatformRestaurantDetail,
  PlatformRestaurantFilter,
  PlatformRestaurantRow,
  PlatformSubscriptionStatus,
  SubscriptionTier,
} from 'mintly-lib'
import MongoDBConnection from '../../infrastructure/db/mongodb/mongodb-connection'
import { ConflictError } from '../../core/errors/auth/conflict-error'
import { NotFoundError } from '../../core/errors/core/not-found-error'
import { ValidationError } from '../../core/errors/core/validation-error'
import { escapeRegex } from '../../core/util/escape-regex'
import { CancelRenewalUseCase } from '../subscription/recurring-use-cases'
import { getPaymentProvider } from '../subscription/get-payment-provider'
import type { PaymentProvider } from '../subscription/payment-provider'
import { PAYMENTS_COLLECTION } from '../subscription/payment-repository'
import { PLATFORM_AUDIT, platformDb, recordPlatformAudit } from './platform-store'
import type { PlatformAdmin } from './platform-store'

const restaurantsOf = (env: string) => platformDb(env).collection('restaurants')
const usersOf = (env: string) => platformDb(env).collection('users')
const brl = new Intl.NumberFormat('pt-BR', { style: 'currency', currency: 'BRL' })

/** O restaurante está banido? (login, renovação de sessão e cada chamada consultam isto). */
export async function isRestaurantBanned (env: string, restaurantId: string | undefined): Promise<boolean> {
  if (!restaurantId || !ObjectId.isValid(restaurantId)) return false
  const doc = await restaurantsOf(env).findOne({ _id: new ObjectId(restaurantId) }, { projection: { 'ban.at': 1 } })
  return !!doc?.ban
}

/** Revoga os refresh tokens de todos os usuários dados: ninguém renova o acesso (o access token dura 15 min). */
async function revokeSessions (env: string, userIds: string[], reason: string): Promise<void> {
  await platformDb(env).collection('valkyrie_refresh_tokens').updateMany(
    { subject: { $in: userIds }, revokedAt: null },
    { $set: { revokedAt: new Date(), revocationReason: reason } },
  )
}

function subscriptionStatus (doc: Record<string, any>, now: Date): PlatformSubscriptionStatus {
  const raw = doc.subscription?.endsAt
  if (!raw) return 'none'
  return new Date(raw) > now ? 'active' : 'expired'
}

type UserDoc = Record<string, any>

const nameOf = (u: UserDoc): string => u.person?.name ?? ''
/** Quando o restaurante foi criado (o id do Mongo guarda o instante). */
const createdAtOf = (doc: Record<string, any>): Date => (doc._id as ObjectId).getTimestamp()

function toRow (doc: Record<string, any>, members: UserDoc[], now: Date): PlatformRestaurantRow {
  const owner = members.find((u) => u.role === UserRole.Owner && u.status === 'active')
  // E-mails de quem está ativo ou convidado, o do dono primeiro.
  const emails = members
    .filter((u) => u.status === 'active' || u.status === 'invited')
    .sort((a, b) => Number(b === owner) - Number(a === owner))
    .map((u) => u.email as string)
  const recurring = doc.subscription?.recurring
  return {
    id: String(doc._id),
    name: doc.name,
    createdAt: createdAtOf(doc),
    owner: owner ? { id: String(owner._id), name: nameOf(owner), email: owner.email } : null,
    emails,
    tier: (doc.subscription?.tier ?? DEFAULT_SUBSCRIPTION_TIER) as SubscriptionTier,
    subscriptionStatus: subscriptionStatus(doc, now),
    endsAt: doc.subscription?.endsAt ?? null,
    recurringStatus: recurring?.preapprovalId ? recurring.status : null,
    region: doc.region?.uf ? { uf: doc.region.uf, city: doc.region.city } : null,
    ban: doc.ban ? { at: doc.ban.at, reason: doc.ban.reason, byName: doc.ban.byName } : null,
  }
}

async function membersByRestaurant (env: string, ids: string[]): Promise<Map<string, UserDoc[]>> {
  const list = await usersOf(env)
    .find({ restaurantId: { $in: ids }, status: { $ne: 'removed' } }, { projection: { restaurantId: 1, email: 1, role: 1, status: 1, memberProfile: 1, lastAccessAt: 1, 'person.name': 1 } })
    .toArray()
  const map = new Map<string, UserDoc[]>(ids.map((id) => [id, []]))
  for (const u of list) (map.get(String(u.restaurantId)) as UserDoc[]).push(u)
  return map
}

export class PlatformRestaurantsService {
  constructor (private readonly provider: () => PaymentProvider = getPaymentProvider) {}

  async list (env: string, filter: PlatformRestaurantFilter, now: Date = new Date()): Promise<PlatformPage<PlatformRestaurantRow>> {
    const page = Math.max(1, Math.floor(Number(filter.page) || 1))
    const q: Record<string, unknown> = {}
    const search = String(filter.search ?? '').trim()
    if (search) {
      const rx = new RegExp(escapeRegex(search), 'i')
      const byEmail = await usersOf(env).find({ email: rx }, { projection: { restaurantId: 1 } }).toArray()
      const ids = [...new Set(byEmail.map((u) => String(u.restaurantId)))].map((id) => new ObjectId(id))
      q.$or = [{ name: rx }, { _id: { $in: ids } }]
    }
    if (filter.status === 'banned') q.ban = { $exists: true }
    else if (filter.status === 'active') q['subscription.endsAt'] = { $gt: now }
    else if (filter.status === 'expired') q['subscription.endsAt'] = { $lte: now }
    else if (filter.status === 'none') q['subscription.endsAt'] = { $in: [null] }
    const [docs, total] = await Promise.all([
      restaurantsOf(env).find(q).sort({ _id: -1 }).skip((page - 1) * PLATFORM_PAGE_SIZE).limit(PLATFORM_PAGE_SIZE).toArray(),
      restaurantsOf(env).countDocuments(q),
    ])
    const members = await membersByRestaurant(env, docs.map((d) => String(d._id)))
    return { items: docs.map((d) => toRow(d, members.get(String(d._id)) as UserDoc[], now)), total, page, size: PLATFORM_PAGE_SIZE }
  }

  private async find (env: string, id: string): Promise<Record<string, any>> {
    const doc = ObjectId.isValid(id) ? await restaurantsOf(env).findOne({ _id: new ObjectId(id) }) : null
    if (!doc) throw new NotFoundError('restaurants', id)
    return doc
  }

  private async row (env: string, id: string, now: Date): Promise<PlatformRestaurantRow> {
    const doc = await this.find(env, id)
    const members = await membersByRestaurant(env, [id])
    return toRow(doc, members.get(id) as UserDoc[], now)
  }

  async detail (env: string, id: string, now: Date = new Date()): Promise<PlatformRestaurantDetail> {
    const doc = await this.find(env, id)
    const users = (await membersByRestaurant(env, [id])).get(id) as UserDoc[]
    const members: PlatformMember[] = users
      .map((u) => ({
        id: String(u._id),
        name: nameOf(u),
        email: u.email,
        role: u.role === UserRole.Owner ? 'owner' as const : 'member' as const,
        ...(u.role !== UserRole.Owner ? { profile: u.memberProfile ?? MemberProfile.Manager } : {}),
        status: u.status,
        lastAccessAt: u.lastAccessAt ?? null,
      }))
      .sort((a, b) => Number(b.role === 'owner') - Number(a.role === 'owner') || a.name.localeCompare(b.name, 'pt-BR'))

    const [payments, actions] = await Promise.all([
      platformDb(env).collection(PAYMENTS_COLLECTION)
        .find({ restaurantId: id, status: { $in: ['approved', 'rejected', 'refunded'] } })
        .sort({ createdAt: -1 }).limit(50).toArray(),
      platformDb(env).collection(PLATFORM_AUDIT).find({ restaurantId: id }).sort({ at: -1 }).limit(50).toArray(),
    ])
    const history: PlatformHistoryEntry[] = [
      { at: createdAtOf(doc), kind: 'created', text: 'Restaurante cadastrado' },
      ...payments.map((p): PlatformHistoryEntry => {
        const what = `${SUBSCRIPTION_TIER_LABEL[(p.tier ?? DEFAULT_SUBSCRIPTION_TIER) as SubscriptionTier]}, ${p.months} ${p.months === 1 ? 'mês' : 'meses'}, ${brl.format(p.amountCents / 100)}`
        const label = p.status === 'approved' ? 'Pagamento aprovado' : p.status === 'rejected' ? 'Pagamento recusado' : 'Pagamento estornado'
        return { at: p.updatedAt ?? p.createdAt, kind: 'payment', text: `${label}: ${what}` }
      }),
      ...actions.map((a): PlatformHistoryEntry => ({ at: a.at, kind: a.action, text: actionText(a), actorName: a.actorName })),
      ...(doc.deletionRequestedAt ? [{ at: doc.deletionRequestedAt, kind: 'deletionRequested' as const, text: 'O dono pediu a exclusão da conta' }] : []),
    ]
    history.sort((a, b) => new Date(b.at).getTime() - new Date(a.at).getTime())
    return { restaurant: toRow(doc, users, now), members, history: history.slice(0, 100) }
  }

  /** Bane: bloqueia o login de todos, derruba as sessões e cancela a renovação da assinatura. */
  async ban (env: string, admin: PlatformAdmin, id: string, body: unknown, now: Date = new Date()): Promise<PlatformBanResult> {
    const { reason } = platformBanSchema.parse(body)
    const doc = await this.find(env, id)
    if (doc.ban) throw new ConflictError('Este restaurante já está banido.')
    const clean = reason.trim().replace(/\s+/g, ' ')
    await restaurantsOf(env).updateOne({ _id: doc._id }, { $set: { ban: { at: now, reason: clean, byName: admin.name, byId: admin.id } } })
    await recordPlatformAudit(env, admin, 'ban', id, { reason: clean }, now)
    const userIds = (await usersOf(env).find({ restaurantId: id }, { projection: { _id: 1 } }).toArray()).map((u) => String(u._id))
    await revokeSessions(env, userIds, 'restaurant_banned')

    let renewalCancelled = true
    let renewalError: string | undefined
    const recurring = doc.subscription?.recurring
    if (recurring?.preapprovalId && recurring.status !== 'cancelled') {
      try {
        await new CancelRenewalUseCase(this.provider).execute({ env, restaurantId: id }, now)
        await recordPlatformAudit(env, admin, 'renewalCancelled', id, {}, now)
      } catch (error) {
        renewalCancelled = false
        renewalError = (error as Error).message
      }
    }
    return { restaurant: await this.row(env, id, now), renewalCancelled, ...(renewalError ? { renewalError } : {}) }
  }

  async unban (env: string, admin: PlatformAdmin, id: string, now: Date = new Date()): Promise<PlatformRestaurantRow> {
    const doc = await this.find(env, id)
    if (!doc.ban) throw new ConflictError('Este restaurante não está banido.')
    await restaurantsOf(env).updateOne({ _id: doc._id }, { $unset: { ban: '' } })
    await recordPlatformAudit(env, admin, 'unban', id, { previousReason: doc.ban.reason }, now)
    return this.row(env, id, now)
  }

  /** Troca o dono por um funcionário ativo do restaurante; o dono antigo vira Gerente. */
  async changeOwner (env: string, admin: PlatformAdmin, id: string, body: unknown, now: Date = new Date()): Promise<PlatformRestaurantDetail> {
    const { userId } = platformOwnerChangeSchema.parse(body)
    await this.find(env, id)
    const target = ObjectId.isValid(userId) ? await usersOf(env).findOne({ _id: new ObjectId(userId), restaurantId: id }) : null
    if (!target || target.status !== 'active') throw new ValidationError('O novo dono precisa ser um funcionário ativo deste restaurante.')
    if (target.role === UserRole.Owner) throw new ConflictError('Essa pessoa já é a dona do restaurante.')
    const owners = await usersOf(env).find({ restaurantId: id, role: UserRole.Owner }, { projection: { 'person.name': 1 } }).toArray()

    const session = MongoDBConnection.getInstance().getClient().startSession()
    try {
      await session.withTransaction(async () => {
        await usersOf(env).updateMany(
          { restaurantId: id, role: UserRole.Owner },
          { $set: { role: UserRole.Member, memberProfile: MemberProfile.Manager, 'audit.updatedAt': now } },
          { session },
        )
        await usersOf(env).updateOne(
          { _id: target._id },
          { $set: { role: UserRole.Owner, 'audit.updatedAt': now }, $unset: { memberProfile: '' } },
          { session },
        )
      })
    } finally {
      await session.endSession()
    }
    await revokeSessions(env, [...owners.map((o) => String(o._id)), String(target._id)], 'owner_changed')
    await recordPlatformAudit(env, admin, 'ownerChange', id, {
      from: owners.map(nameOf).join(', '),
      to: nameOf(target),
    }, now)
    return this.detail(env, id, now)
  }
}

/** Texto do histórico de cada ação do painel sobre um restaurante (as únicas gravadas com restaurantId). */
const ACTION_TEXT: Record<string, (d: Record<string, any>) => string> = {
  ban: (d) => `Banido. Motivo: ${d.reason}`,
  unban: () => 'Banimento retirado',
  ownerChange: (d) => `Dono trocado: ${d.from} → ${d.to}`,
  renewalCancelled: () => 'Renovação automática cancelada pelo banimento',
  accountantEnter: () => 'O escritório de contabilidade entrou no restaurante (só leitura)',
}

function actionText (a: Record<string, any>): string {
  return ACTION_TEXT[a.action](a.details)
}
