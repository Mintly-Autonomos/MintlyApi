import { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import { StatusCodes } from 'http-status-codes'
import { platformLoginSchema } from 'mintly-lib'
import type { PlatformLogFilter, PlatformRestaurantFilter } from 'mintly-lib'
import { buildRequestContext } from '../../core/context/build-request-context'
import { ResponseBuilder } from '../../core/builders/response-builder/response-builder'
import { PlatformAuthUseCase, platformAdminOf } from './platform-auth'
import { PlatformRestaurantsService } from './platform-restaurants'
import { AnnouncementService } from './announcements'
import { PartnerSuppliersAdmin } from './partner-suppliers-admin'
import { buildPerformance, listPlatformLogs } from './platform-logs'

const ok = (reply: FastifyReply, payload: unknown, status = StatusCodes.OK) =>
  new ResponseBuilder().status(status).payload(payload as any).send(reply)
const envOf = (request: FastifyRequest) => buildRequestContext(request.headers).env

const auth = new PlatformAuthUseCase()
export const platformRestaurants = new PlatformRestaurantsService()
export const announcements = new AnnouncementService()
const partners = new PartnerSuppliersAdmin()

/** Refresh token do corpo (sem corpo ou sem o campo: vazio, e a validação do token recusa). */
const refreshTokenOf = (body: unknown): string => String((body as { refreshToken?: unknown } | undefined)?.refreshToken ?? '')

/** /platform/auth — login do painel (público; o bloqueio por tentativas protege). */
export async function platformAuthRoutes (fastify: FastifyInstance) {
  fastify.post('/login', async (request, reply) => {
    const body = platformLoginSchema.parse(request.body)
    return ok(reply, await auth.login(body.email, body.password, buildRequestContext(request.headers), request.ip))
  })
  fastify.post('/refresh', async (request, reply) => {
    return ok(reply, await auth.refresh(refreshTokenOf(request.body), buildRequestContext(request.headers)))
  })
  fastify.post('/logout', async (request, reply) => {
    await auth.logout(refreshTokenOf(request.body), buildRequestContext(request.headers))
    return ok(reply, null)
  })
}

/** /platform — tudo exige o token do painel (`verifyPlatformJwt`). */
export async function platformRoutes (fastify: FastifyInstance) {
  fastify.get('/me', async (request, reply) => ok(reply, auth.me(platformAdminOf(request))))

  // Restaurantes
  fastify.get('/restaurants', async (request, reply) =>
    ok(reply, await platformRestaurants.list(envOf(request), request.query as PlatformRestaurantFilter)))
  fastify.get('/restaurants/:id', async (request, reply) =>
    ok(reply, await platformRestaurants.detail(envOf(request), (request.params as { id: string }).id)))
  fastify.post('/restaurants/:id/ban', async (request, reply) =>
    ok(reply, await platformRestaurants.ban(envOf(request), platformAdminOf(request), (request.params as { id: string }).id, request.body)))
  fastify.post('/restaurants/:id/unban', async (request, reply) =>
    ok(reply, await platformRestaurants.unban(envOf(request), platformAdminOf(request), (request.params as { id: string }).id)))
  fastify.post('/restaurants/:id/owner', async (request, reply) =>
    ok(reply, await platformRestaurants.changeOwner(envOf(request), platformAdminOf(request), (request.params as { id: string }).id, request.body)))

  // Comunicados
  fastify.get('/announcements', async (request, reply) => ok(reply, await announcements.list(envOf(request))))
  fastify.post('/announcements', async (request, reply) =>
    ok(reply, await announcements.create(envOf(request), platformAdminOf(request), request.body), StatusCodes.CREATED))

  // Logs e tempo das chamadas
  fastify.get('/logs', async (request, reply) => ok(reply, await listPlatformLogs(envOf(request), request.query as PlatformLogFilter)))
  fastify.get('/performance', async (request, reply) =>
    ok(reply, await buildPerformance(envOf(request), (request.query as { day?: string }).day)))

  // Fornecedores parceiros
  fastify.get('/partner-suppliers', async (request, reply) => ok(reply, await partners.list(envOf(request))))
  fastify.post('/partner-suppliers', async (request, reply) =>
    ok(reply, await partners.create(envOf(request), platformAdminOf(request), request.body), StatusCodes.CREATED))
  fastify.patch('/partner-suppliers/:id', async (request, reply) =>
    ok(reply, await partners.update(envOf(request), platformAdminOf(request), (request.params as { id: string }).id, request.body)))
}

/** /notifications — comunicados no sininho de quem está logado no restaurante. */
export async function notificationRoutes (fastify: FastifyInstance) {
  fastify.get('/', async (request, reply) => {
    const ctx = buildRequestContext(request as any)
    return ok(reply, await announcements.forUser(ctx.env, String(ctx.userId)))
  })
  fastify.post('/:id/read', async (request, reply) => {
    const ctx = buildRequestContext(request as any)
    await announcements.markRead(ctx.env, String(ctx.userId), (request.params as { id: string }).id)
    return ok(reply, null)
  })
}
