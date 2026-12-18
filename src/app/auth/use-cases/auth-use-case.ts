import type { User, LoginResult, RefreshResult, AuthUser } from 'mintly-lib'
import { ACCOUNTANT_ROLE } from 'mintly-lib'
import { accountantSessionValid } from '../../accounting/accounting-access'
import { getJwtService } from '../../../infrastructure/jwt/jwt-service'
import { AuthRepository, UserRecord } from '../auth-repository'
import { hashPassword, verifyPassword } from '../password-hash'
import { UnauthorizedError } from '../../../core/errors/auth/unauthorized-error'
import { ForbiddenError } from '../../../core/errors/auth/forbidden-error'
import { TooManyRequestsError } from '../../../core/errors/auth/too-many-requests-error'
import { RequestContext } from '../../../core/context/request-context'
import { logAudit } from '../../audit/audit-service'
import { normalizeEmail } from '../normalize-email'
import type { MintlyClaims } from '../jwt-claims'
import { readSubscriptionState } from '../../subscription/subscription-reader'
import { BLOCK_DURATION_MINUTES, MAX_LOGIN_ATTEMPTS } from '../login-lockout-config'
import { recordPlatformLog } from '../../platform/platform-logs'
import { isRestaurantBanned } from '../../platform/platform-restaurants'
import { BANNED_MESSAGE } from '../../platform/platform-store'

const TENANT = 'mintly'

// Hash dummy (válido) usado para equalizar o tempo do login quando o e-mail não
// existe: rodamos o mesmo scrypt do caminho de senha errada, evitando o oráculo
// de timing que revelaria quais e-mails estão cadastrados.
const DUMMY_PASSWORD_HASH = hashPassword('timing-equalizer')

export interface LoginMeta {
  ip?: string
  userAgent?: string
}

export class AuthUseCase {
  private readonly repo = new AuthRepository()

  async login (email: string, password: string, ctx: RequestContext, meta: LoginMeta = {}): Promise<LoginResult> {
    const user = await this.repo.findByEmail(normalizeEmail(email), ctx)
    if (!user) {
      // Roda o scrypt mesmo sem usuário: o 401 de e-mail inexistente custa ~o
      // mesmo que o de senha errada (anti-enumeração por timing).
      verifyPassword(password, DUMMY_PASSWORD_HASH)
      throw new UnauthorizedError('Credenciais inválidas')
    }

    if (user.blockedUntil && new Date(user.blockedUntil) > new Date()) {
      const minutesLeft = Math.ceil((new Date(user.blockedUntil).getTime() - Date.now()) / 60_000)
      await this.logBlocked(ctx, user, 'Tentativa de login com a conta bloqueada por tentativas erradas', meta)
      throw new TooManyRequestsError(`Conta temporariamente bloqueada. Tente novamente em ${minutesLeft} minuto(s).`)
    }

    if (!verifyPassword(password, user.passwordHash)) {
      await this.handleFailedAttempt(user, ctx, meta)
      throw new UnauthorizedError('Credenciais inválidas')
    }

    // Status só é revelado a quem provou ter a credencial — antes disso a resposta
    // é o 401 genérico, para não permitir enumerar contas inativas/bloqueadas (RN9).
    if (user.status === 'inactive' || user.status === 'blocked') {
      await this.logBlocked(ctx, user, user.status === 'inactive' ? 'Login de conta inativa' : 'Login de conta bloqueada', meta)
    }
    if (user.status === 'inactive') {
      throw new ForbiddenError('Conta inativa. Entre em contato com o suporte.')
    }
    if (user.status === 'blocked') {
      throw new ForbiddenError('Conta bloqueada. Entre em contato com o suporte.')
    }
    if (user.status !== 'active') {
      throw new UnauthorizedError('Credenciais inválidas')
    }
    // Fase 2, parte 6: restaurante banido pelo administrador do sistema não entra (ninguém dele).
    if (await isRestaurantBanned(ctx.env, user.restaurantId)) {
      await this.logBlocked(ctx, user, 'Login de restaurante banido', meta)
      throw new ForbiddenError(BANNED_MESSAGE)
    }

    const userId = String(user._id)
    await this.repo.resetLoginAttempts(userId, ctx)
    await this.repo.updateLastAccess(userId, ctx).catch(() => null)

    const jwt = getJwtService(ctx.env)
    const claims: MintlyClaims = {
      name: user.person.name,
      email: user.email,
      restaurantId: user.restaurantId,
      role: user.role,
      status: user.status,
    }
    const tokens = await jwt.generate({ tenantId: TENANT, subject: userId, claims })

    await logAudit('login', userId, ctx.env, user.restaurantId, { ip: meta.ip ?? null, userAgent: meta.userAgent ?? null }).catch(() => null)

    // A foto é só um enfeite da UI: falha ao lê-la não pode derrubar um login válido.
    const avatar = await this.repo.findPersonAvatar(user.person._id, ctx).catch(() => null)

    return {
      accessToken: tokens.accessToken,
      refreshToken: tokens.refreshToken,
      user: this.toPublic(user, avatar),
      // Sem assinatura válida o front leva à tela de assinatura em vez do app.
      subscription: await readSubscriptionState(ctx.env, user.restaurantId),
    }
  }

  async refresh (refreshToken: string, ctx: RequestContext): Promise<RefreshResult> {
    const jwt = getJwtService(ctx.env)
    const result = await jwt.refresh(refreshToken)
    if (!result.succeeded || !result.tokens) {
      throw new UnauthorizedError(result.failureReason ?? 'Token inválido')
    }

    // Reconsulta o usuário: quem foi desativado/bloqueado/removido DEPOIS do login
    // não pode renovar o acesso — senão manteria tokens válidos por todo o refresh
    // lifetime (7 dias). O `subject` vem do access token recém-emitido.
    const validation = await jwt.validate(result.tokens.accessToken)
    const userId = validation.succeeded ? validation.subject : undefined
    // Fase 2, parte 7: a sessão do escritório dentro do restaurante renova enquanto o vínculo estiver ativo.
    const claims = validation.claims as Record<string, string | string[] | undefined> | undefined
    const accountant = [claims?.role].flat()[0] === ACCOUNTANT_ROLE
    const user = !accountant && typeof userId === 'string' ? await this.repo.findById(userId, ctx) : null
    const valid = accountant
      ? await accountantSessionValid(ctx.env, userId, claims) && !(await isRestaurantBanned(ctx.env, String([claims?.restaurantId].flat()[0])))
      : !!user && user.status === 'active' && !(await isRestaurantBanned(ctx.env, user.restaurantId))
    if (!valid) {
      if (result.tokens.refreshToken != null) {
        await jwt.revokeRefreshToken(result.tokens.refreshToken).catch(() => null)
      }
      throw new UnauthorizedError('Sessão inválida. Faça login novamente.')
    }

    return {
      accessToken: result.tokens.accessToken,
      refreshToken: result.tokens.refreshToken,
    }
  }

  async logout (refreshToken: string, ctx: RequestContext, userId?: string, restaurantId?: string): Promise<void> {
    const jwt = getJwtService(ctx.env)
    await jwt.revokeRefreshToken(refreshToken)
    if (userId) {
      await logAudit('logout', userId, ctx.env, restaurantId, {}).catch(() => null)
    }
  }

  private async handleFailedAttempt (user: UserRecord, ctx: RequestContext, meta: LoginMeta): Promise<void> {
    const userId = String(user._id)
    // Incremento + bloqueio (ao cruzar o teto) numa única operação atômica —
    // sem corrida entre contar e bloquear sob concorrência.
    const blockedUntil = new Date(Date.now() + BLOCK_DURATION_MINUTES * 60_000)
    const { attempts, blocked } = await this.repo.registerFailedAttempt(userId, MAX_LOGIN_ATTEMPTS, blockedUntil, ctx)
    await logAudit('login_failed', userId, ctx.env, user.restaurantId, { ip: meta.ip ?? null, userAgent: meta.userAgent ?? null, attempt: attempts }).catch(() => null)

    if (blocked) {
      await this.logBlocked(ctx, user, 'Conta bloqueada por tentativas erradas', meta)
      await logAudit('account_temporarily_blocked', userId, ctx.env, user.restaurantId, { blockedUntil: blockedUntil.toISOString(), attempts }).catch(() => null)
    }
  }

  /** Log "login bloqueado" do painel do administrador (fase 2, parte 6). */
  private async logBlocked (ctx: RequestContext, user: UserRecord, message: string, meta: LoginMeta): Promise<void> {
    await recordPlatformLog(ctx.env, { kind: 'loginBlocked', message, restaurantId: user.restaurantId, details: { email: user.email, ip: meta.ip ?? null } })
  }

  /** Remove o passwordHash antes de devolver o usuário ao cliente (e anexa a foto, se houver). */
  private toPublic (user: User, avatar: string | null): AuthUser {
    const copy: Partial<User> = { ...user }
    delete copy.passwordHash
    const publicUser = copy as Omit<User, 'passwordHash'>
    return { ...publicUser, person: { ...publicUser.person, ...(avatar ? { avatar } : {}) } }
  }
}
