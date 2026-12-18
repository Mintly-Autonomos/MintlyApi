import { FastifyRequest } from 'fastify'
import { ObjectId } from 'mongodb'
import { ACCOUNTANT_ROLE } from 'mintly-lib'
import type { AccountantLoginResult, AccountantPublic, AccountantSignupRequest } from 'mintly-lib'
import { RequestContext } from '../../core/context/request-context'
import { ConflictError } from '../../core/errors/auth/conflict-error'
import { ValidationError } from '../../core/errors/core/validation-error'
import { hashPassword } from '../auth/password-hash'
import { normalizeEmail } from '../auth/normalize-email'
import { PanelAuth, panelUsers } from '../platform/panel-auth'
import type { PanelTokens, PanelUserDoc } from '../platform/panel-auth'
import { ACCOUNTING_FIRMS, ACCOUNTING_TENANT, col, insertWithCode } from './accounting-store'

/** Quem está logado no painel do escritório. */
export interface Accountant {
  id: string
  name: string
  email: string
  firmId: string
}

export const accountantPanel = new PanelAuth({
  tenant: ACCOUNTING_TENANT,
  role: ACCOUNTANT_ROLE,
  logName: 'contabilidade',
  disabledMessage: 'O acesso deste escritório foi desativado. Fale com o suporte do Mintly.',
  claims: (u) => ({ name: u.name, email: u.email, role: ACCOUNTANT_ROLE, firmId: String(u.firmId) }),
})

export async function firmOf (env: string, firmId: string): Promise<{ id: string, name: string, code: string }> {
  const firm = await col(env, ACCOUNTING_FIRMS).findOne({ _id: new ObjectId(firmId) })
  return { id: firmId, name: firm!.name, code: firm!.code }
}

async function toPublic (env: string, u: PanelUserDoc): Promise<AccountantPublic> {
  return { _id: String(u._id), name: u.name, email: u.email, role: ACCOUNTANT_ROLE, firm: await firmOf(env, String(u.firmId)) }
}

/**
 * Conta do escritório de contabilidade (fase 2, parte 7). O escritório se cadastra sozinho: a conta não vê nenhum
 * restaurante até um dono aceitar o vínculo.
 */
export class AccountingAuthUseCase {
  async signup (body: AccountantSignupRequest, ctx: RequestContext): Promise<AccountantLoginResult> {
    if (!body.termsAccepted) throw new ValidationError('Aceite os Termos de Uso para criar a conta.')
    const email = normalizeEmail(body.email)
    const now = new Date()
    const firmId = new ObjectId()
    await insertWithCode(col(ctx.env, ACCOUNTING_FIRMS), 'ESC', { _id: firmId, name: body.firmName.trim(), createdAt: now })
    const user = {
      _id: new ObjectId(),
      name: body.name.trim(),
      email,
      passwordHash: hashPassword(body.password),
      role: ACCOUNTANT_ROLE,
      status: 'active',
      firmId: String(firmId),
      termsAcceptedAt: now,
      createdAt: now,
    }
    try {
      await panelUsers(ctx.env).insertOne(user)
    } catch {
      // E-mail já usado (por outro escritório ou pelo administrador): o índice único de `platform_users` recusa.
      await col(ctx.env, ACCOUNTING_FIRMS).deleteOne({ _id: firmId })
      throw new ConflictError('Este e-mail já tem uma conta de escritório.')
    }
    return { ...(await accountantPanel.issue(ctx, user)), user: await toPublic(ctx.env, user) }
  }

  async login (email: string, password: string, ctx: RequestContext, ip: string): Promise<AccountantLoginResult> {
    const { user, tokens } = await accountantPanel.login(email, password, ctx, ip)
    return { ...tokens, user: await toPublic(ctx.env, user) }
  }

  refresh (refreshToken: string, ctx: RequestContext): Promise<PanelTokens> {
    return accountantPanel.refresh(refreshToken, ctx)
  }

  logout (refreshToken: string, ctx: RequestContext): Promise<void> {
    return accountantPanel.logout(refreshToken, ctx)
  }

  me (env: string, a: Accountant): Promise<AccountantPublic> {
    return toPublic(env, { _id: a.id, name: a.name, email: a.email, firmId: a.firmId })
  }
}

/** preHandler das rotas do escritório: token do painel do escritório e conta ativa no banco. */
export async function verifyAccountantJwt (request: FastifyRequest): Promise<void> {
  const user = await accountantPanel.verify(request)
  ;(request as any).accountant = { id: String(user._id), name: user.name, email: user.email, firmId: String(user.firmId) } satisfies Accountant
}

export function accountantOf (request: FastifyRequest): Accountant {
  return (request as any).accountant as Accountant
}
