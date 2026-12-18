import { FastifyRequest } from 'fastify'
import { ObjectId } from 'mongodb'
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
import { PLATFORM_USERS, platformDb } from './platform-store'

// Mesmo truque do login dos restaurantes: e-mail inexistente custa o mesmo scrypt da senha errada.
const DUMMY_PASSWORD_HASH = hashPassword('timing-equalizer-platform')
export const panelUsers = (env: string) => platformDb(env).collection(PLATFORM_USERS)

export type PanelUserDoc = Record<string, any>

/**
 * Um painel com login próprio em `platform_users`: o do administrador do sistema (parte 6) e o do escritório de
 * contabilidade (parte 7). Cada um tem o seu papel e o seu "tenant" de token: um não abre o outro, e nenhum abre
 * rota de restaurante.
 */
export interface PanelKind {
  tenant: string
  role: string
  /** Nome no log de login bloqueado ("admin" ou "contabilidade"). */
  logName: string
  disabledMessage: string
  claims: (user: PanelUserDoc) => Record<string, string>
}

export interface PanelTokens {
  accessToken: string
  refreshToken: string
}

export class PanelAuth {
  constructor (readonly kind: PanelKind) {}

  /** Confere e-mail e senha (com o bloqueio por tentativas) e devolve a conta e os tokens. */
  async login (email: string, password: string, ctx: RequestContext, ip: string): Promise<{ user: PanelUserDoc, tokens: PanelTokens }> {
    const normalized = normalizeEmail(email)
    const user = await panelUsers(ctx.env).findOne({ email: normalized, role: this.kind.role })
    if (!user) {
      verifyPassword(password, DUMMY_PASSWORD_HASH)
      throw new UnauthorizedError('Credenciais inválidas')
    }
    const now = new Date()
    const logBlocked = (message: string) =>
      recordPlatformLog(ctx.env, { kind: 'loginBlocked', message, details: { email: normalized, ip, panel: this.kind.logName } })
    if (user.blockedUntil && new Date(user.blockedUntil) > now) {
      await logBlocked(`Painel (${this.kind.logName}): tentativa de login com a conta bloqueada`)
      const minutesLeft = Math.ceil((new Date(user.blockedUntil).getTime() - now.getTime()) / 60_000)
      throw new TooManyRequestsError(`Conta temporariamente bloqueada. Tente novamente em ${minutesLeft} minuto(s).`)
    }
    if (!verifyPassword(password, user.passwordHash)) {
      const attempts = Number(user.failedAttempts ?? 0) + 1
      const blocked = attempts >= MAX_LOGIN_ATTEMPTS
      await panelUsers(ctx.env).updateOne(
        { _id: user._id },
        blocked
          ? { $set: { failedAttempts: 0, blockedUntil: new Date(now.getTime() + BLOCK_DURATION_MINUTES * 60_000) } }
          : { $set: { failedAttempts: attempts } },
      )
      if (blocked) await logBlocked(`Painel (${this.kind.logName}): conta bloqueada por tentativas erradas`)
      throw new UnauthorizedError('Credenciais inválidas')
    }
    if (user.status !== 'active') throw new ForbiddenError(this.kind.disabledMessage)

    await panelUsers(ctx.env).updateOne({ _id: user._id }, { $set: { failedAttempts: 0, lastLoginAt: now }, $unset: { blockedUntil: '' } })
    return { user, tokens: await this.issue(ctx, user) }
  }

  async issue (ctx: RequestContext, user: PanelUserDoc): Promise<PanelTokens> {
    const tokens = await getJwtService(ctx.env).generate({ tenantId: this.kind.tenant, subject: String(user._id), claims: this.kind.claims(user) })
    return { accessToken: tokens.accessToken, refreshToken: tokens.refreshToken as string }
  }

  /** Renova; conta desativada (ou token de outro painel) não renova e perde a renovação. */
  async refresh (refreshToken: string, ctx: RequestContext): Promise<PanelTokens> {
    const jwt = getJwtService(ctx.env)
    const result = await jwt.refresh(refreshToken)
    if (!result.succeeded) throw new UnauthorizedError('Sessão inválida. Faça login novamente.')
    const tokens = result.tokens as PanelTokens
    const validation = await jwt.validate(tokens.accessToken)
    const subject = validation.subject
    const ok = validation.tenantId === this.kind.tenant && typeof subject === 'string' && ObjectId.isValid(subject) &&
      !!(await panelUsers(ctx.env).findOne({ _id: new ObjectId(subject), role: this.kind.role, status: 'active' }, { projection: { _id: 1 } }))
    if (!ok) {
      await jwt.revokeRefreshToken(tokens.refreshToken).catch(() => null)
      throw new UnauthorizedError('Sessão inválida. Faça login novamente.')
    }
    return { accessToken: tokens.accessToken, refreshToken: tokens.refreshToken }
  }

  async logout (refreshToken: string, ctx: RequestContext): Promise<void> {
    await getJwtService(ctx.env).revokeRefreshToken(refreshToken).catch(() => null)
  }

  /** Token do painel no header e conta ativa com o papel certo no banco (a cada pedido). */
  async verify (request: FastifyRequest): Promise<PanelUserDoc> {
    const authorization = request.headers.authorization
    if (!authorization?.startsWith('Bearer ')) throw new UnauthorizedError('Token não fornecido')
    const ctx = buildRequestContext(request.headers)
    const result = await getJwtService(ctx.env).validate(authorization.slice(7))
    const subject = result.succeeded ? result.subject : undefined
    if (result.tenantId !== this.kind.tenant || typeof subject !== 'string' || !ObjectId.isValid(subject)) {
      throw new UnauthorizedError('Token inválido')
    }
    const user = await panelUsers(ctx.env).findOne({ _id: new ObjectId(subject), role: this.kind.role, status: 'active' })
    if (!user) throw new UnauthorizedError('Acesso ao painel encerrado.')
    return user
  }
}
