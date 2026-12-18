import { FastifyRequest } from 'fastify'
import { PLATFORM_ADMIN_ROLE } from 'mintly-lib'
import type { PlatformLoginResult, PlatformUserPublic } from 'mintly-lib'
import { RequestContext } from '../../core/context/request-context'
import { PanelAuth } from './panel-auth'
import type { PanelTokens, PanelUserDoc } from './panel-auth'
import { PLATFORM_TENANT } from './platform-store'
import type { PlatformAdmin } from './platform-store'

const toPublic = (u: PanelUserDoc): PlatformUserPublic => ({
  _id: String(u._id),
  name: u.name,
  email: u.email,
  role: PLATFORM_ADMIN_ROLE,
})

const panel = new PanelAuth({
  tenant: PLATFORM_TENANT,
  role: PLATFORM_ADMIN_ROLE,
  logName: 'admin',
  disabledMessage: 'Seu acesso ao painel foi desativado.',
  claims: (u) => ({ name: u.name, email: u.email, role: PLATFORM_ADMIN_ROLE }),
})

/**
 * Login do painel do administrador (fase 2, parte 6). Conta em `platform_users` (criada pelo script
 * `npm run db:create-platform-admin`, não há cadastro). O token sai com outro "tenant": não abre rota de restaurante.
 */
export class PlatformAuthUseCase {
  async login (email: string, password: string, ctx: RequestContext, ip: string): Promise<PlatformLoginResult> {
    const { user, tokens } = await panel.login(email, password, ctx, ip)
    return { ...tokens, user: toPublic(user) }
  }

  refresh (refreshToken: string, ctx: RequestContext): Promise<PanelTokens> {
    return panel.refresh(refreshToken, ctx)
  }

  logout (refreshToken: string, ctx: RequestContext): Promise<void> {
    return panel.logout(refreshToken, ctx)
  }

  /** Quem está logado (o `verifyPlatformJwt` já leu a conta ativa no banco). */
  me (admin: PlatformAdmin): PlatformUserPublic {
    return toPublic({ _id: admin.id, name: admin.name, email: admin.email })
  }
}

/** preHandler das rotas do painel: token do painel (tenant próprio) e conta de administrador ativa. */
export async function verifyPlatformJwt (request: FastifyRequest): Promise<void> {
  const user = await panel.verify(request)
  ;(request as any).platformAdmin = { id: String(user._id), name: user.name, email: user.email } satisfies PlatformAdmin
}

export function platformAdminOf (request: FastifyRequest): PlatformAdmin {
  return (request as any).platformAdmin as PlatformAdmin
}
