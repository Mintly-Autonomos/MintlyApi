import { FastifyRequest } from 'fastify'
import { ObjectId } from 'mongodb'
import type { OperationLoginResult, OperationRole, OperationSession } from 'mintly-lib'
import { computeSubscriptionState } from 'mintly-lib'
import { getJwtService } from '../../infrastructure/jwt/jwt-service'
import { buildRequestContext } from '../../core/context/build-request-context'
import { UnauthorizedError } from '../../core/errors/auth/unauthorized-error'
import { ForbiddenError } from '../../core/errors/auth/forbidden-error'
import { TooManyRequestsError } from '../../core/errors/auth/too-many-requests-error'
import { SubscriptionRequiredError } from '../../core/errors/auth/subscription-required-error'
import { readSubscriptionRecord } from '../subscription/subscription-reader'
import { BANNED_MESSAGE, platformDb } from '../platform/platform-store'
import { recordPlatformLog } from '../platform/platform-logs'
import { normalizeCode, RESTAURANT_CODES } from '../accounting/accounting-store'
import {
  col,
  MAX_PIN_ATTEMPTS,
  OPERATION_ACCESSES,
  OPERATION_LOGIN_GUARD,
  OPERATION_TENANT,
  PIN_BLOCK_MINUTES,
  pinKey,
} from './operation-store'

/** O aparelho logado, como as rotas de pedidos usam. */
export interface OperationDevice {
  env: string
  accessId: string
  restaurantId: string
  role: OperationRole
  name: string
  table: string | null
}

const INVALID = 'Código do restaurante ou PIN incorretos.'
const ENDED = 'Este aparelho foi desconectado pelo dono. Peça um PIN novo.'
// Grava o "visto por último" no máximo a cada 5 minutos (o aparelho consulta a cada 5 segundos).
const SEEN_EVERY_MS = 5 * 60_000

async function restaurantName (env: string, restaurantId: string): Promise<string> {
  const doc = await platformDb(env).collection('restaurants').findOne({ _id: new ObjectId(restaurantId) }, { projection: { name: 1 } })
  return String(doc?.name ?? '')
}

/** Restaurante sem banimento e com assinatura ativa: senão o aparelho não entra nem continua. */
async function assertRestaurantOpen (env: string, restaurantId: string): Promise<void> {
  const { endsAt, tier, banned } = await readSubscriptionRecord(env, restaurantId)
  if (banned) throw new ForbiddenError(BANNED_MESSAGE)
  if (computeSubscriptionState(endsAt, new Date(), tier).status !== 'active') throw new SubscriptionRequiredError()
}

async function tokensFor (env: string, access: Record<string, any>): Promise<{ accessToken: string, refreshToken: string }> {
  const tokens = await getJwtService(env).generate({
    tenantId: OPERATION_TENANT,
    subject: String(access._id),
    claims: { restaurantId: String(access.restaurantId), role: String(access.role) },
  })
  return { accessToken: tokens.accessToken, refreshToken: tokens.refreshToken as string }
}

export function sessionOf (access: Record<string, any>, name: string): OperationSession {
  return {
    id: String(access._id),
    role: access.role,
    name: String(access.name),
    table: access.table ?? null,
    restaurant: { id: String(access.restaurantId), name },
  }
}

export class OperationAuth {
  /**
   * Código do restaurante + PIN. Dez PINs errados no mesmo restaurante bloqueiam o login dos aparelhos por 15 minutos
   * (quem já está logado continua).
   */
  async login (env: string, restaurantCode: string, pin: string, ip: string): Promise<OperationLoginResult> {
    const code = await col(env, RESTAURANT_CODES).findOne({ code: normalizeCode(restaurantCode) })
    if (!code) throw new UnauthorizedError(INVALID)
    const restaurantId = String(code.restaurantId)
    const now = new Date()
    const guard = await col(env, OPERATION_LOGIN_GUARD).findOne({ restaurantId })
    if (guard?.blockedUntil && new Date(guard.blockedUntil) > now) {
      const minutes = Math.ceil((new Date(guard.blockedUntil).getTime() - now.getTime()) / 60_000)
      throw new TooManyRequestsError(`Muitos PINs errados. Tente de novo em ${minutes} minuto(s).`)
    }
    const access = await col(env, OPERATION_ACCESSES).findOne({ restaurantId, pinKey: pinKey(restaurantId, pin), active: true })
    if (!access) {
      const attempts = Number(guard?.failedAttempts ?? 0) + 1
      const blocked = attempts >= MAX_PIN_ATTEMPTS
      await col(env, OPERATION_LOGIN_GUARD).updateOne(
        { restaurantId },
        blocked
          ? { $set: { failedAttempts: 0, blockedUntil: new Date(now.getTime() + PIN_BLOCK_MINUTES * 60_000) } }
          : { $set: { failedAttempts: attempts } },
        { upsert: true },
      )
      if (blocked) {
        await recordPlatformLog(env, { kind: 'loginBlocked', message: 'Pedidos: login dos aparelhos bloqueado por PINs errados', details: { restaurantId, ip } })
      }
      throw new UnauthorizedError(INVALID)
    }
    await assertRestaurantOpen(env, restaurantId)
    await col(env, OPERATION_LOGIN_GUARD).deleteOne({ restaurantId })
    await col(env, OPERATION_ACCESSES).updateOne({ _id: access._id }, { $set: { lastSeenAt: now } })
    return { ...(await tokensFor(env, access)), access: sessionOf(access, await restaurantName(env, restaurantId)) }
  }

  /** Renova (a sessão do aparelho "não vence" enquanto ele é usado). Acesso revogado não renova. */
  async refresh (env: string, refreshToken: string): Promise<{ accessToken: string, refreshToken: string }> {
    const jwt = getJwtService(env)
    const result = await jwt.refresh(refreshToken)
    if (!result.succeeded) throw new UnauthorizedError('Sessão inválida. Entre de novo com o PIN.')
    const tokens = result.tokens as { accessToken: string, refreshToken: string }
    const validation = await jwt.validate(tokens.accessToken)
    const access = validation.tenantId === OPERATION_TENANT ? await activeAccess(env, validation.subject) : null
    if (!access) {
      await jwt.revokeRefreshToken(tokens.refreshToken).catch(() => null)
      throw new UnauthorizedError(ENDED)
    }
    return { accessToken: tokens.accessToken, refreshToken: tokens.refreshToken }
  }

  async logout (env: string, refreshToken: string): Promise<void> {
    await getJwtService(env).revokeRefreshToken(refreshToken).catch(() => null)
  }
}

async function activeAccess (env: string, subject: unknown): Promise<Record<string, any> | null> {
  if (typeof subject !== 'string' || !ObjectId.isValid(subject)) return null
  return col(env, OPERATION_ACCESSES).findOne({ _id: new ObjectId(subject), active: true })
}

/** preHandler das rotas dos aparelhos: token de aparelho, acesso ativo, restaurante aberto (a cada pedido). */
export async function verifyOperationJwt (request: FastifyRequest): Promise<void> {
  const authorization = request.headers.authorization
  if (!authorization?.startsWith('Bearer ')) throw new UnauthorizedError('Token não fornecido')
  const env = buildRequestContext(request.headers).env
  const result = await getJwtService(env).validate(authorization.slice(7))
  if (!result.succeeded || result.tenantId !== OPERATION_TENANT) throw new UnauthorizedError('Token inválido')
  const access = await activeAccess(env, result.subject)
  if (!access) throw new UnauthorizedError(ENDED)
  const restaurantId = String(access.restaurantId)
  await assertRestaurantOpen(env, restaurantId)
  const now = new Date()
  if (!access.lastSeenAt || now.getTime() - new Date(access.lastSeenAt).getTime() > SEEN_EVERY_MS) {
    await col(env, OPERATION_ACCESSES).updateOne({ _id: access._id }, { $set: { lastSeenAt: now } })
  }
  ;(request as any).operationDevice = {
    env,
    accessId: String(access._id),
    restaurantId,
    role: access.role,
    name: String(access.name),
    table: access.table ?? null,
  } satisfies OperationDevice
}

export function deviceOf (request: FastifyRequest): OperationDevice {
  return (request as any).operationDevice as OperationDevice
}

export async function deviceSession (device: OperationDevice): Promise<OperationSession> {
  const access = await col(device.env, OPERATION_ACCESSES).findOne({ _id: new ObjectId(device.accessId) })
  return sessionOf(access!, await restaurantName(device.env, device.restaurantId))
}
