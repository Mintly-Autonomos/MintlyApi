import { ObjectId } from 'mongodb'
import { ACCOUNTANT_ROLE } from 'mintly-lib'
import type { AccountingLinkOrigin, AccountingPendingLink, RestaurantAccountingView } from 'mintly-lib'
import { ConflictError } from '../../core/errors/auth/conflict-error'
import { NotFoundError } from '../../core/errors/core/not-found-error'
import { ValidationError } from '../../core/errors/core/validation-error'
import { normalizeEmail } from '../auth/normalize-email'
import { panelUsers } from '../platform/panel-auth'
import { fillOpeningFromLink } from './accounting-opening'
import { ACCOUNTING_FIRMS, ACCOUNTING_LINKS, RESTAURANT_CODES, col, insertWithCode, normalizeCode } from './accounting-store'

export type LinkDoc = Record<string, any>

const ALREADY_HAS_FIRM = 'O restaurante já tem um escritório de contabilidade. Encerre o vínculo atual antes de aceitar outro.'
const OPEN_ALREADY = 'Já existe um convite ou pedido aberto entre este escritório e o restaurante.'
const ALREADY_ACTIVE = 'Este escritório já atende o restaurante.'
const FIRM_NOT_FOUND = 'Não achamos um escritório com esse e-mail ou código. Peça para o escritório criar a conta no Mintly.'
const RESTAURANT_NOT_FOUND = 'Não achamos um restaurante com esse código. Confira com alguém do restaurante.'

const links = (env: string) => col(env, ACCOUNTING_LINKS)

/** Código do restaurante (cria na primeira vez). Coleção própria: `restaurants` não ganha campo novo. */
export async function restaurantCode (env: string, restaurantId: string): Promise<string> {
  const existing = await col(env, RESTAURANT_CODES).findOne({ restaurantId })
  if (existing) return String(existing.code)
  return insertWithCode(col(env, RESTAURANT_CODES), 'RST', { restaurantId, createdAt: new Date() })
}

/** Escritório (nome, código e o e-mail da conta) de cada id. */
async function firmsById (env: string, firmIds: string[]): Promise<Map<string, { id: string, name: string, code: string, email: string }>> {
  const unique = [...new Set(firmIds)]
  const [firms, users] = await Promise.all([
    col(env, ACCOUNTING_FIRMS).find({ _id: { $in: unique.map((id) => new ObjectId(id)) } }).toArray(),
    // Do mais novo ao mais antigo: no Map, fica o e-mail da primeira conta do escritório.
    panelUsers(env).find({ firmId: { $in: unique }, role: ACCOUNTANT_ROLE }, { projection: { firmId: 1, email: 1 } }).sort({ createdAt: -1 }).toArray(),
  ])
  const emailOf = new Map<string, string>(users.map((u) => [u.firmId, u.email]))
  return new Map(firms.map((f) => [String(f._id), { id: String(f._id), name: f.name, code: f.code, email: emailOf.get(String(f._id))! }]))
}

/** Pendências no formato da tela (com o escritório e o restaurante). */
export async function toPendingList (env: string, docs: LinkDoc[]): Promise<AccountingPendingLink[]> {
  const firms = await firmsById(env, docs.map((d) => d.firmId))
  const ids = [...new Set(docs.map((d) => d.restaurantId as string))]
  const restaurants = await col(env, 'restaurants').find({ _id: { $in: ids.map((id) => new ObjectId(id)) } }, { projection: { name: 1 } }).toArray()
  const nameOf = new Map(restaurants.map((r) => [String(r._id), String(r.name)]))
  return docs.map((d) => ({
    linkId: String(d._id),
    origin: d.origin as AccountingLinkOrigin,
    createdAt: d.createdAt,
    firm: firms.get(d.firmId)!,
    restaurant: { id: d.restaurantId, name: nameOf.get(d.restaurantId)! },
  }))
}

/**
 * Vínculo entre um escritório e um restaurante (fase 2, parte 7). Nasce `pending` (convite do dono ou pedido do
 * escritório) e só vira `active` com o aceite do outro lado. Um restaurante tem no máximo um escritório ativo.
 */
export class AccountingLinks {
  /** Vínculo ativo (o que libera "Entrar no restaurante"). */
  async activeLink (env: string, firmId: string, restaurantId: string): Promise<LinkDoc | null> {
    return links(env).findOne({ firmId, restaurantId, status: 'active' })
  }

  private async create (env: string, firmId: string, restaurantId: string, origin: AccountingLinkOrigin, createdBy: string): Promise<LinkDoc> {
    if (await this.activeLink(env, firmId, restaurantId)) throw new ConflictError(ALREADY_ACTIVE)
    const doc = { _id: new ObjectId(), firmId, restaurantId, origin, status: 'pending', createdBy, createdAt: new Date() }
    try {
      await links(env).insertOne(doc)
    } catch {
      // Índice único: um convite ou pedido aberto por escritório e restaurante.
      throw new ConflictError(OPEN_ALREADY)
    }
    return doc
  }

  private async pendingOf (env: string, filter: Record<string, unknown>, linkId: string): Promise<LinkDoc> {
    const doc = ObjectId.isValid(linkId) ? await links(env).findOne({ _id: new ObjectId(linkId), ...filter }) : null
    if (!doc) throw new NotFoundError('accounting_link', linkId)
    return doc
  }

  private async activate (env: string, link: LinkDoc, by: string): Promise<void> {
    const now = new Date()
    // Índice único: um escritório ativo por restaurante.
    let activated: boolean
    try {
      const res = await links(env).updateOne({ _id: link._id, status: 'pending' }, { $set: { status: 'active', acceptedAt: now, respondedAt: now, respondedBy: by } })
      activated = res.modifiedCount === 1
    } catch {
      throw new ConflictError(ALREADY_HAS_FIRM)
    }
    // Restaurante sem abertura da empresa: o mês do vínculo vira o mês de abertura (o escritório corrige depois).
    if (activated) await fillOpeningFromLink(env, String(link.restaurantId), String(link.firmId), now)
  }

  private async close (env: string, link: LinkDoc, status: 'declined' | 'ended', by: string): Promise<void> {
    const now = new Date()
    await links(env).updateOne(
      { _id: link._id },
      { $set: status === 'ended' ? { status, endedAt: now, endedBy: by } : { status, respondedAt: now, respondedBy: by } },
    )
  }

  // ── Lado do restaurante ────────────────────────────────────────────────────

  async restaurantView (env: string, restaurantId: string): Promise<RestaurantAccountingView> {
    const [code, docs] = await Promise.all([
      restaurantCode(env, restaurantId),
      links(env).find({ restaurantId, status: { $in: ['pending', 'active'] } }).sort({ createdAt: -1 }).toArray(),
    ])
    const active = docs.find((d) => d.status === 'active')
    const [firms, pending] = await Promise.all([
      firmsById(env, active ? [active.firmId] : []),
      toPendingList(env, docs.filter((d) => d.status === 'pending')),
    ])
    return {
      code,
      active: active ? { linkId: String(active._id), since: active.acceptedAt, firm: firms.get(active.firmId)! } : null,
      pending,
    }
  }

  /** O dono convida um escritório pelo e-mail da conta ou pelo código do escritório. */
  async invite (env: string, restaurantId: string, ownerId: string, target: string): Promise<RestaurantAccountingView> {
    const raw = target.trim()
    let firmId: string | undefined
    if (raw.includes('@')) {
      const u = await panelUsers(env).findOne({ email: normalizeEmail(raw), role: ACCOUNTANT_ROLE, status: 'active' }, { projection: { firmId: 1 } })
      firmId = u?.firmId
    } else {
      const f = await col(env, ACCOUNTING_FIRMS).findOne({ code: normalizeCode(raw) }, { projection: { _id: 1 } })
      firmId = f ? String(f._id) : undefined
    }
    if (!firmId) throw new ValidationError(FIRM_NOT_FOUND)
    await this.create(env, firmId, restaurantId, 'ownerInvite', `user:${ownerId}`)
    return this.restaurantView(env, restaurantId)
  }

  async ownerAccept (env: string, restaurantId: string, ownerId: string, linkId: string): Promise<RestaurantAccountingView> {
    const link = await this.pendingOf(env, { restaurantId, status: 'pending', origin: 'firmRequest' }, linkId)
    await this.activate(env, link, `user:${ownerId}`)
    return this.restaurantView(env, restaurantId)
  }

  /** Recusa o pedido de um escritório ou cancela o próprio convite. */
  async ownerDecline (env: string, restaurantId: string, ownerId: string, linkId: string): Promise<RestaurantAccountingView> {
    const link = await this.pendingOf(env, { restaurantId, status: 'pending' }, linkId)
    await this.close(env, link, 'declined', `user:${ownerId}`)
    return this.restaurantView(env, restaurantId)
  }

  async ownerEnd (env: string, restaurantId: string, ownerId: string, linkId: string): Promise<RestaurantAccountingView> {
    const link = await this.pendingOf(env, { restaurantId, status: 'active' }, linkId)
    await this.close(env, link, 'ended', `user:${ownerId}`)
    return this.restaurantView(env, restaurantId)
  }

  // ── Lado do escritório ─────────────────────────────────────────────────────

  /** O escritório pede acesso com o código do restaurante; o dono aceita ou recusa. */
  async request (env: string, firmId: string, accountantId: string, code: string): Promise<AccountingPendingLink> {
    const found = await col(env, RESTAURANT_CODES).findOne({ code: normalizeCode(code) })
    if (!found) throw new ValidationError(RESTAURANT_NOT_FOUND)
    const doc = await this.create(env, firmId, String(found.restaurantId), 'firmRequest', `accountant:${accountantId}`)
    const [pending] = await toPendingList(env, [doc])
    return pending
  }

  async firmAccept (env: string, firmId: string, accountantId: string, linkId: string): Promise<void> {
    const link = await this.pendingOf(env, { firmId, status: 'pending', origin: 'ownerInvite' }, linkId)
    await this.activate(env, link, `accountant:${accountantId}`)
  }

  /** Recusa o convite de um dono ou desiste do próprio pedido. */
  async firmDecline (env: string, firmId: string, accountantId: string, linkId: string): Promise<void> {
    const link = await this.pendingOf(env, { firmId, status: 'pending' }, linkId)
    await this.close(env, link, 'declined', `accountant:${accountantId}`)
  }

  async firmEnd (env: string, firmId: string, accountantId: string, linkId: string): Promise<void> {
    const link = await this.pendingOf(env, { firmId, status: 'active' }, linkId)
    await this.close(env, link, 'ended', `accountant:${accountantId}`)
  }
}
