import { FastifyRequest } from 'fastify'
import { ObjectId } from 'mongodb'
import { ACCOUNTANT_ACCESS, ACCOUNTANT_ROLE, DEFAULT_SUBSCRIPTION_TIER } from 'mintly-lib'
import type { AccountingEnterResult } from 'mintly-lib'
import { getJwtService } from '../../infrastructure/jwt/jwt-service'
import { ConflictError } from '../../core/errors/auth/conflict-error'
import { ForbiddenError } from '../../core/errors/auth/forbidden-error'
import { UnauthorizedError } from '../../core/errors/auth/unauthorized-error'
import { NotFoundError } from '../../core/errors/core/not-found-error'
import { panelUsers } from '../platform/panel-auth'
import { isRestaurantBanned } from '../platform/platform-restaurants'
import { recordPlatformAudit } from '../platform/platform-store'
import type { Accountant } from './accounting-auth'
import { AccountingLinks } from './accounting-links'
import { col } from './accounting-store'

/** Mesmo "tenant" dos restaurantes: a sessão abre as rotas de leitura do restaurante. */
const RESTAURANT_TENANT = 'mintly'

export const ACCOUNTANT_READ_ONLY = 'O escritório de contabilidade só consulta: relatórios, lançamentos e a exportação.'
export const ACCOUNTANT_ACCESS_ENDED = 'O acesso do escritório a este restaurante foi encerrado.'

/** O que o escritório lê dentro do restaurante. Todo o resto (equipe, estoque, IA, cadastros, assinatura) fica fechado. */
const ALLOWED_PREFIXES = ['/reports', '/dashboard', '/financial-movements', '/financial-accounts', '/financial-categories', '/menu-items']
const ALLOWED_EXACT = ['/restaurants/me']

const links = new AccountingLinks()

/** Motivo da recusa para a sessão do escritório, ou `null` quando passa. Pura (testada sem servidor). */
export function accountantDenial (method: string, url: string): string | null {
  if (method.toUpperCase() !== 'GET' && method.toUpperCase() !== 'HEAD') return ACCOUNTANT_READ_ONLY
  const path = url.split('?')[0].replace(/\/+$/, '')
  const ok = ALLOWED_EXACT.includes(path) || ALLOWED_PREFIXES.some((p) => path === p || path.startsWith(`${p}/`))
  return ok ? null : ACCOUNTANT_READ_ONLY
}

const first = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v)

/** A sessão do escritório ainda vale? Conta ativa, mesmo escritório do token e vínculo ativo com o restaurante. */
export async function accountantSessionValid (env: string, subject: string | null | undefined, claims: Record<string, string | string[] | undefined> | undefined): Promise<boolean> {
  const firmId = first(claims?.firmId)
  const restaurantId = first(claims?.restaurantId)
  if (!subject || !ObjectId.isValid(subject) || !firmId || !restaurantId) return false
  const user = await panelUsers(env).findOne({ _id: new ObjectId(subject), role: ACCOUNTANT_ROLE, status: 'active', firmId }, { projection: { _id: 1 } })
  return !!user && !!(await links.activeLink(env, firmId, restaurantId))
}

/** Parte do `enforceAccessLevel` para a sessão do escritório (papel `accountant` no token). */
export async function enforceAccountantAccess (request: FastifyRequest, env: string, jwt: { subject?: string, claims?: Record<string, string | string[] | undefined> }): Promise<void> {
  if (!(await accountantSessionValid(env, jwt.subject, jwt.claims))) throw new UnauthorizedError(ACCOUNTANT_ACCESS_ENDED)
  ;(request as any).accessLevel = ACCOUNTANT_ACCESS
  const denial = accountantDenial(request.method, request.url)
  if (denial) throw new ForbiddenError(denial)
}

/** É a sessão do escritório dentro de um restaurante? (papel no token) */
export function isAccountantSession (request: FastifyRequest): boolean {
  const claims = (request as any).jwtClaims?.claims as Record<string, string | string[] | undefined> | undefined
  return first(claims?.role) === ACCOUNTANT_ROLE
}

/** preHandler das rotas de conta (assinatura, usuário, exclusão, sininho): fechadas para o escritório. */
export async function rejectAccountantSession (request: FastifyRequest): Promise<void> {
  if (isAccountantSession(request)) throw new ForbiddenError(ACCOUNTANT_READ_ONLY)
}

/**
 * "Entrar no restaurante": token do restaurante com o papel do escritório. Só com vínculo ativo, restaurante não
 * banido e assinatura em dia. Cada entrada fica no histórico do restaurante (painel do administrador).
 */
export async function enterRestaurant (env: string, a: Accountant, restaurantId: string): Promise<AccountingEnterResult> {
  const link = ObjectId.isValid(restaurantId) ? await links.activeLink(env, a.firmId, restaurantId) : null
  if (!link) throw new NotFoundError('accounting_client', restaurantId)
  if (await isRestaurantBanned(env, restaurantId)) throw new ForbiddenError('O acesso deste restaurante foi suspenso pelo Mintly.')
  const r = await col(env, 'restaurants').findOne({ _id: new ObjectId(restaurantId) }, { projection: { name: 1, subscription: 1 } })
  const endsAt = r?.subscription?.endsAt ? new Date(r.subscription.endsAt) : null
  if (!endsAt || endsAt <= new Date()) throw new ConflictError('A assinatura deste cliente está vencida: os dados voltam quando ele renovar.')
  const tokens = await getJwtService(env).generate({
    tenantId: RESTAURANT_TENANT,
    subject: a.id,
    claims: { name: a.name, email: a.email, restaurantId, role: ACCOUNTANT_ROLE, firmId: a.firmId, status: 'active' },
  })
  await recordPlatformAudit(env, { id: a.id, name: a.name, email: a.email }, 'accountantEnter', restaurantId, { firmId: a.firmId })
  return {
    accessToken: tokens.accessToken,
    refreshToken: tokens.refreshToken as string,
    restaurant: { id: restaurantId, name: String(r!.name) },
    subscription: { endsAt, tier: r?.subscription?.tier ?? DEFAULT_SUBSCRIPTION_TIER },
  }
}
