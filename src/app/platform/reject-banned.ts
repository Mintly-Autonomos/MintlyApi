import { FastifyRequest } from 'fastify'
import { buildRequestContext } from '../../core/context/build-request-context'
import { ForbiddenError } from '../../core/errors/auth/forbidden-error'
import { isRestaurantBanned } from './platform-restaurants'
import { BANNED_MESSAGE } from './platform-store'

/**
 * preHandler (depois do verifyJwt) das rotas logadas que ficam fora do portão de assinatura: restaurante banido não
 * passa. As rotas com o portão já recusam no `requireActiveSubscription`.
 */
export async function rejectBannedRestaurant (request: FastifyRequest): Promise<void> {
  const ctx = buildRequestContext(request as any)
  if (await isRestaurantBanned(ctx.env, ctx.restaurantId)) throw new ForbiddenError(BANNED_MESSAGE)
}
