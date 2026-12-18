import { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import { StatusCodes } from 'http-status-codes'
import { accountantLoginSchema, accountantSignupSchema, accountingExportSchema, accountingInviteSchema, accountingRequestSchema } from 'mintly-lib'
import { buildRequestContext } from '../../core/context/build-request-context'
import { ResponseBuilder } from '../../core/builders/response-builder/response-builder'
import { NotFoundError } from '../../core/errors/core/not-found-error'
import { requireOwner } from '../auth/require-owner'
import { requireTenant } from '../../core/context/require-tenant'
import { AccountingAuthUseCase, accountantOf, verifyAccountantJwt } from './accounting-auth'
import { AccountingLinks } from './accounting-links'
import { buildAccountingDashboard } from './accounting-dashboard'
import { enterRestaurant } from './accounting-access'
import { ACCOUNTING_EXPORTS, col } from './accounting-store'
import { AccountingOpening } from './accounting-opening'

const ok = (reply: FastifyReply, payload: unknown, status = StatusCodes.OK) =>
  new ResponseBuilder().status(status).payload(payload as any).send(reply)
const envOf = (request: FastifyRequest) => buildRequestContext(request.headers).env
const refreshTokenOf = (body: unknown): string => String((body as { refreshToken?: unknown } | undefined)?.refreshToken ?? '')
const idParam = (request: FastifyRequest) => (request.params as { id: string }).id

const auth = new AccountingAuthUseCase()
const links = new AccountingLinks()
const opening = new AccountingOpening()

/** /accounting/auth — cadastro e login do escritório (públicos; o bloqueio por tentativas protege o login). */
export async function accountingAuthRoutes (fastify: FastifyInstance) {
  fastify.post('/signup', async (request, reply) => {
    const body = accountantSignupSchema.parse(request.body)
    return ok(reply, await auth.signup(body, buildRequestContext(request.headers)), StatusCodes.CREATED)
  })
  fastify.post('/login', async (request, reply) => {
    const body = accountantLoginSchema.parse(request.body)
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

/** /accounting — painel do escritório: tudo exige o token do escritório (`verifyAccountantJwt`). */
export async function accountingRoutes (fastify: FastifyInstance) {
  fastify.addHook('preHandler', verifyAccountantJwt)

  fastify.get('/me', async (request, reply) => ok(reply, await auth.me(envOf(request), accountantOf(request))))
  fastify.get('/dashboard', async (request, reply) => ok(reply, await buildAccountingDashboard(envOf(request), accountantOf(request).firmId)))

  fastify.post('/requests', async (request, reply) => {
    const body = accountingRequestSchema.parse(request.body)
    const a = accountantOf(request)
    return ok(reply, await links.request(envOf(request), a.firmId, a.id, body.restaurantCode), StatusCodes.CREATED)
  })
  fastify.post('/links/:id/accept', async (request, reply) => {
    const a = accountantOf(request)
    await links.firmAccept(envOf(request), a.firmId, a.id, idParam(request))
    return ok(reply, null)
  })
  fastify.post('/links/:id/decline', async (request, reply) => {
    const a = accountantOf(request)
    await links.firmDecline(envOf(request), a.firmId, a.id, idParam(request))
    return ok(reply, null)
  })
  fastify.post('/links/:id/end', async (request, reply) => {
    const a = accountantOf(request)
    await links.firmEnd(envOf(request), a.firmId, a.id, idParam(request))
    return ok(reply, null)
  })

  fastify.post('/clients/:id/enter', async (request, reply) => ok(reply, await enterRestaurant(envOf(request), accountantOf(request), idParam(request))))

  // Abertura da empresa do cliente: o escritório vinculado lê e corrige (com motivo; fica no histórico).
  fastify.get('/clients/:id/opening', async (request, reply) => {
    const env = envOf(request)
    const a = accountantOf(request)
    const restaurantId = idParam(request)
    if (!(await links.activeLink(env, a.firmId, restaurantId))) throw new NotFoundError('accounting_client', restaurantId)
    return ok(reply, await opening.view(env, restaurantId))
  })
  fastify.put('/clients/:id/opening', async (request, reply) => ok(reply, await opening.save(envOf(request), accountantOf(request), idParam(request), request.body)))

  // Marca a exportação do mês feita pelo escritório (tira o aviso de "exportação pendente").
  fastify.post('/clients/:id/exports', async (request, reply) => {
    const body = accountingExportSchema.parse(request.body)
    const env = envOf(request)
    const a = accountantOf(request)
    const restaurantId = idParam(request)
    if (!(await links.activeLink(env, a.firmId, restaurantId))) throw new NotFoundError('accounting_client', restaurantId)
    await col(env, ACCOUNTING_EXPORTS).updateOne(
      { firmId: a.firmId, restaurantId, month: body.month },
      { $set: { at: new Date(), accountantId: a.id } },
      { upsert: true },
    )
    return ok(reply, null)
  })
}

/**
 * /restaurants/me/accounting — o lado do restaurante. Qualquer pessoa do restaurante vê o código (para passar ao
 * escritório); convidar, aceitar, recusar e encerrar são só do dono.
 */
export async function restaurantAccountingRoutes (fastify: FastifyInstance) {
  const tenant = (request: FastifyRequest) => {
    const ctx = buildRequestContext(request)
    return { env: ctx.env, ...requireTenant(ctx) }
  }
  const owner = async (request: FastifyRequest) => {
    const t = tenant(request)
    await requireOwner(buildRequestContext(request))
    return t
  }

  fastify.get('/', async (request, reply) => {
    const t = tenant(request)
    return ok(reply, await links.restaurantView(t.env, t.restaurantId))
  })
  // Abertura da empresa: só leitura para o restaurante (quem mantém é o escritório). Só o dono.
  fastify.get('/opening', async (request, reply) => {
    const t = await owner(request)
    return ok(reply, await opening.view(t.env, t.restaurantId))
  })
  fastify.post('/invites', async (request, reply) => {
    const body = accountingInviteSchema.parse(request.body)
    const t = await owner(request)
    return ok(reply, await links.invite(t.env, t.restaurantId, t.userId, body.target), StatusCodes.CREATED)
  })
  fastify.post('/:id/accept', async (request, reply) => {
    const t = await owner(request)
    return ok(reply, await links.ownerAccept(t.env, t.restaurantId, t.userId, idParam(request)))
  })
  fastify.post('/:id/decline', async (request, reply) => {
    const t = await owner(request)
    return ok(reply, await links.ownerDecline(t.env, t.restaurantId, t.userId, idParam(request)))
  })
  fastify.post('/:id/end', async (request, reply) => {
    const t = await owner(request)
    return ok(reply, await links.ownerEnd(t.env, t.restaurantId, t.userId, idParam(request)))
  })
}
