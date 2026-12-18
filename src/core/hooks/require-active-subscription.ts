import { FastifyRequest } from 'fastify'
import { buildRequestContext } from '../context/build-request-context'
import { SubscriptionRequiredError } from '../errors/auth/subscription-required-error'
import { computeSubscriptionState } from 'mintly-lib'
import { readSubscriptionRecord } from '../../app/subscription/subscription-reader'
import { ForbiddenError } from '../errors/auth/forbidden-error'
import { BANNED_MESSAGE } from '../../app/platform/platform-store'

/**
 * preHandler que só deixa passar quem tem assinatura válida (agora < data limite). Roda DEPOIS do
 * verifyJwt, que preenche o `restaurantId` do contexto. Sem assinatura (nunca assinou ou vencida), responde
 * 402 e o front leva a pessoa à tela de assinatura. As rotas de /subscription ficam fora deste portão.
 */
export async function requireActiveSubscription (request: FastifyRequest): Promise<void> {
  const ctx = buildRequestContext(request)
  const { endsAt, tier, banned } = await readSubscriptionRecord(ctx.env, ctx.restaurantId)
  // Fase 2, parte 6: restaurante banido não usa nada (a mesma leitura, sem consulta a mais).
  if (banned) throw new ForbiddenError(BANNED_MESSAGE)
  const state = computeSubscriptionState(endsAt, new Date(), tier)
  if (state.status !== 'active') throw new SubscriptionRequiredError()
}
