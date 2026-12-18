import { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import { StatusCodes } from 'http-status-codes'
import {
  operationAccessCreateSchema,
  operationLoginSchema,
  operationSettingsSchema,
  orderCallSchema,
  orderCreateSchema,
  orderItemsUpdateSchema,
  orderPaySchema,
  orderStatusSchema,
} from 'mintly-lib'
import { buildRequestContext } from '../../core/context/build-request-context'
import { ResponseBuilder } from '../../core/builders/response-builder/response-builder'
import { requireOwner } from '../auth/require-owner'
import { requireTenant } from '../../core/context/require-tenant'
import { OperationAuth, deviceOf, deviceSession, verifyOperationJwt } from './operation-auth'
import { OrderService } from './operation-orders'
import { OperationOwner } from './operation-owner'

const ok = (reply: FastifyReply, payload: unknown, status = StatusCodes.OK) =>
  new ResponseBuilder().status(status).payload(payload as any).send(reply)
const envOf = (request: FastifyRequest) => buildRequestContext(request.headers).env
const refreshTokenOf = (body: unknown): string => String((body as { refreshToken?: unknown } | undefined)?.refreshToken ?? '')
const param = (request: FastifyRequest, name: string) => (request.params as Record<string, string>)[name]

const auth = new OperationAuth()
const orders = new OrderService()
const owner = new OperationOwner()

/** /operation/auth — entrada dos aparelhos (pública; o bloqueio por PIN errado protege). */
export async function operationAuthRoutes (fastify: FastifyInstance) {
  fastify.post('/login', async (request, reply) => {
    const body = operationLoginSchema.parse(request.body)
    return ok(reply, await auth.login(envOf(request), body.restaurantCode, body.pin, request.ip))
  })
  fastify.post('/refresh', async (request, reply) => ok(reply, await auth.refresh(envOf(request), refreshTokenOf(request.body))))
  fastify.post('/logout', async (request, reply) => {
    await auth.logout(envOf(request), refreshTokenOf(request.body))
    return ok(reply, null)
  })
}

/** /operation — mesa, garçom, cozinha e caixa: tudo exige o token do aparelho (`verifyOperationJwt`). */
export async function operationRoutes (fastify: FastifyInstance) {
  fastify.addHook('preHandler', verifyOperationJwt)

  fastify.get('/me', async (request, reply) => ok(reply, await deviceSession(deviceOf(request))))
  fastify.get('/menu', async (request, reply) => ok(reply, await orders.menu(deviceOf(request))))
  fastify.get('/menu/:id/photo', async (request, reply) => ok(reply, await orders.menuPhoto(deviceOf(request), param(request, 'id'))))

  fastify.get('/orders', async (request, reply) => ok(reply, await orders.list(deviceOf(request))))
  fastify.post('/orders', async (request, reply) => {
    const body = orderCreateSchema.parse(request.body)
    return ok(reply, await orders.create(deviceOf(request), body), StatusCodes.CREATED)
  })
  fastify.put('/orders/:id/items', async (request, reply) => {
    const body = orderItemsUpdateSchema.parse(request.body)
    return ok(reply, await orders.updateItems(deviceOf(request), param(request, 'id'), body.items))
  })
  fastify.patch('/orders/:id/status', async (request, reply) => {
    const body = orderStatusSchema.parse(request.body)
    return ok(reply, await orders.setStatus(deviceOf(request), param(request, 'id'), body.status))
  })
  fastify.post('/orders/:id/calls', async (request, reply) => {
    const body = orderCallSchema.parse(request.body)
    return ok(reply, await orders.call(deviceOf(request), param(request, 'id'), body.message), StatusCodes.CREATED)
  })
  fastify.post('/orders/:id/calls/:callId/read', async (request, reply) => {
    await orders.readCall(deviceOf(request), param(request, 'id'), param(request, 'callId'))
    return ok(reply, null)
  })
  fastify.post('/orders/:id/pay', async (request, reply) => {
    const body = orderPaySchema.parse(request.body)
    return ok(reply, await orders.pay(deviceOf(request), param(request, 'id'), body.method))
  })
  fastify.get('/calls', async (request, reply) => ok(reply, await orders.calls(deviceOf(request))))
}

/** /restaurants/me/operation — só o dono (conferido no banco). */
export async function restaurantOperationRoutes (fastify: FastifyInstance) {
  const ownerCtx = async (request: FastifyRequest) => {
    const ctx = buildRequestContext(request)
    const t = requireTenant(ctx)
    await requireOwner(ctx)
    return { env: ctx.env, restaurantId: t.restaurantId, ownerId: t.userId }
  }
  fastify.get('/', async (request, reply) => {
    const o = await ownerCtx(request)
    return ok(reply, await owner.view(o.env, o.restaurantId))
  })
  fastify.post('/accesses', async (request, reply) => {
    const body = operationAccessCreateSchema.parse(request.body)
    const o = await ownerCtx(request)
    return ok(reply, await owner.createAccess(o.env, o.restaurantId, o.ownerId, body), StatusCodes.CREATED)
  })
  fastify.post('/accesses/:id/pin', async (request, reply) => {
    const o = await ownerCtx(request)
    return ok(reply, await owner.newPin(o.env, o.restaurantId, param(request, 'id')))
  })
  fastify.post('/accesses/:id/revoke', async (request, reply) => {
    const o = await ownerCtx(request)
    return ok(reply, await owner.revoke(o.env, o.restaurantId, o.ownerId, param(request, 'id')))
  })
  fastify.put('/settings', async (request, reply) => {
    const body = operationSettingsSchema.parse(request.body)
    const o = await ownerCtx(request)
    return ok(reply, await owner.saveSettings(o.env, o.restaurantId, body))
  })
}
