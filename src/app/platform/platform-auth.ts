import { FastifyRequest } from 'fastify'
import { ObjectId } from 'mongodb'
import { PLATFORM_ADMIN_ROLE } from 'mintly-lib'
import type { PlatformLoginResult, PlatformUserPublic } from 'mintly-lib'
import { getJwtService } from '../../infrastructure/jwt/jwt-service'
import { buildRequestContext } from '../../core/context/build-request-context'
import { RequestContext } from '../../core/context/request-context'
import { UnauthorizedError } from '../../core/errors/auth/unauthorized-error'
import { ForbiddenError } from '../../core/errors/auth/forbidden-error'
import { TooManyRequestsError } from '../../core/errors/auth/too-many-requests-error'
import { hashPassword, verifyPassword } from '../auth/password-hash'
import { normalizeEmail } from '../auth/normalize-email'
import { BLOCK_DURATION_MINUTES, MAX_LOGIN_ATTEMPTS } from '../auth/login-lockout-config'
import { recordPlatformLog } from './platform-logs'
import { PLATFORM_TENANT, PLATFORM_USERS, platformDb } from './platform-store'
import type { PlatformAdmin } from './platform-store'

// Mesmo truque do login dos restaurantes: e-mail inexistente custa o mesmo scrypt da senha errada.
const DUMMY_PASSWORD_HASH = hashPassword('timing-equalizer-platform')
const users = (env: string) => platformDb(env).collection(PLATFORM_USERS)

const toPublic = (u: Record<string, any>): PlatformUserPublic => ({
  _id: String(u._id),
  name: u.name,
  email: u.email,
  role: PLATFORM_ADMIN_ROLE,
})

/**
 * Login do painel do administrador (fase 2, parte 6). Conta em `platform_users` (criada pelo script
 * `npm run db:create-platform-admin`, não há cadastro). O token sai com outro "tenant": não abre rota de restaurante.
 */
export class PlatformAuthUseCase {
  async login (email: string, password: string, ctx: RequestContext, ip: string): Promise<PlatformLoginResult> {
    const normalized = normalizeEmail(email)
    const user = await users(ctx.env).findOne({ email: normalized })
    if (!user) {
      verifyPassword(password, DUMMY_PASSWORD_HASH)
      throw new UnauthorizedError('Credenciais inválidas')
    }
    const now = new Date()
    if (user.blockedUntil && new Date(user.blockedUntil) > now) {
      await recordPlatformLog(ctx.env, { kind: 'loginBlocked', message: 'Painel: tentativa de login com a conta bloqueada', details: { email: normalized, ip, panel: true } })
      const minutesLeft = Math.ceil((new Date(user.blockedUntil).getTime() - now.getTime()) / 60_000)
      throw new TooManyRequestsError(`Conta temporariamente bloqueada. Tente novamente em ${minutesLeft} minuto(s).`)
    }
    if (!verifyPassword(password, user.passwordHash)) {
      const attempts = Number(user.failedAttempts ?? 0) + 1
      const blocked = attempts >= MAX_LOGIN_ATTEMPTS
      await users(ctx.env).updateOne(
        { _id: user._id },
        blocked
          ? { $set: { failedAttempts: 0, blockedUntil: new Date(now.getTime() + BLOCK_DURATION_MINUTES * 60_000) } }
          : { $set: { failedAttempts: attempts } },
      )
      if (blocked) {
        await recordPlatformLog(ctx.env, { kind: 'loginBlocked', message: 'Painel: conta bloqueada por tentativas erradas', details: { email: normalized, ip, panel: true } })
      }
      throw new UnauthorizedError('Credenciais inválidas')
    }
    if (user.status !== 'active') throw new ForbiddenError('Seu acesso ao painel foi desativado.')

    await users(ctx.env).updateOne({ _id: user._id }, { $set: { failedAttempts: 0, lastLoginAt: now }, $unset: { blockedUntil: '' } })
    const tokens = await getJwtService(ctx.env).generate({
      tenantId: PLATFORM_TENANT,
      subject: String(user._id),
      claims: { name: user.name, email: user.email, role: PLATFORM_ADMIN_ROLE },
    })
    return { accessToken: tokens.accessToken, refreshToken: tokens.refreshToken as string, user: toPublic(user) }
  }

  async refresh (refreshToken: string, ctx: RequestContext): Promise<{ accessToken: string, refreshToken: string }> {
    const jwt = getJwtService(ctx.env)
    const result = await jwt.refresh(refreshToken)
    if (!result.succeeded) throw new UnauthorizedError('Sessão inválida. Faça login novamente.')
    const tokens = result.tokens as { accessToken: string, refreshToken: string }
    const validation = await jwt.validate(tokens.accessToken)
    const subject = validation.subject
    const ok = validation.tenantId === PLATFORM_TENANT && typeof subject === 'string' && ObjectId.isValid(subject) &&
      !!(await users(ctx.env).findOne({ _id: new ObjectId(subject), status: 'active' }, { projection: { _id: 1 } }))
    if (!ok) {
      await jwt.revokeRefreshToken(tokens.refreshToken).catch(() => null)
      throw new UnauthorizedError('Sessão inválida. Faça login novamente.')
    }
    return { accessToken: tokens.accessToken, refreshToken: tokens.refreshToken }
  }

  async logout (refreshToken: string, ctx: RequestContext): Promise<void> {
    await getJwtService(ctx.env).revokeRefreshToken(refreshToken).catch(() => null)
  }

  /** Quem está logado (o `verifyPlatformJwt` já leu a conta ativa no banco). */
  me (admin: PlatformAdmin): PlatformUserPublic {
    return toPublic({ _id: admin.id, name: admin.name, email: admin.email })
  }
}

/** preHandler das rotas do painel: token do painel (tenant próprio) e conta ativa em `platform_users`. */
export async function verifyPlatformJwt (request: FastifyRequest): Promise<void> {
  const authorization = request.headers.authorization
  if (!authorization?.startsWith('Bearer ')) throw new UnauthorizedError('Token não fornecido')
  const ctx = buildRequestContext(request.headers)
  const result = await getJwtService(ctx.env).validate(authorization.slice(7))
  const subject = result.succeeded ? result.subject : undefined
  if (result.tenantId !== PLATFORM_TENANT || typeof subject !== 'string' || !ObjectId.isValid(subject)) {
    throw new UnauthorizedError('Token inválido')
  }
  const user = await users(ctx.env).findOne({ _id: new ObjectId(subject), status: 'active' }, { projection: { name: 1, email: 1 } })
  if (!user) throw new UnauthorizedError('Acesso ao painel encerrado.')
  ;(request as any).platformAdmin = { id: subject, name: user.name, email: user.email } satisfies PlatformAdmin
}

export function platformAdminOf (request: FastifyRequest): PlatformAdmin {
  return (request as any).platformAdmin as PlatformAdmin
}
