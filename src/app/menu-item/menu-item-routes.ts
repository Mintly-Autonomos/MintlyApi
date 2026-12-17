import { FastifyInstance } from 'fastify'
import { MenuItemRepository } from './menu-item-repository'
import { MenuItemController } from './menu-item-controller'

export async function menuItemRoutes (fastify: FastifyInstance) {
  const controller = new MenuItemController(new MenuItemRepository())

  fastify.post('/', async (request, reply) => {
    const response = await controller.insert(request.body as any, request)
    return reply.status(201).send(response)
  })

  fastify.get('/', async (request, reply) => {
    const response = await controller.findAll(request.query as any, request)
    return reply.status(200).send(response)
  })

  // Estática antes de "/:id" por clareza (o router já resolve estático primeiro).
  fastify.get('/price-alerts', async (request, reply) => controller.priceAlerts(request, reply))
  // Perfil de venda por categoria (elasticidade padrão do simulador de preço). PUT troca a lista inteira.
  fastify.get('/category-profiles', async (request, reply) => controller.categoryProfiles(request, reply))
  fastify.put('/category-profiles', async (request, reply) => controller.saveCategoryProfiles(request, reply))

  fastify.patch('/:id', async (request: any, reply) => {
    const response = await controller.update(request.params.id, request.body as any, request)
    return reply.status(200).send(response)
  })

  fastify.patch('/:id/price', async (request: any, reply) => controller.updatePrice(request, reply))
  fastify.post('/:id/price-review', async (request: any, reply) => controller.keepPrice(request, reply))
  // Fase 2: ficha técnica (o custo vem dela) e foto do prato (coleção própria, fora do documento).
  fastify.put('/:id/recipe', async (request: any, reply) => controller.updateRecipe(request, reply))
  fastify.get('/:id/photo', async (request: any, reply) => controller.photo(request, reply))
  fastify.put('/:id/photo', async (request: any, reply) => controller.updatePhoto(request, reply))
  fastify.delete('/:id/photo', async (request: any, reply) => controller.removePhoto(request, reply))
  fastify.patch('/:id/inactivate', async (request: any, reply) => controller.inactivate(request, reply))
  fastify.patch('/:id/reactivate', async (request: any, reply) => controller.reactivate(request, reply))

  // NOTA: DELETE e GET /:id do prato não existem de propósito — só inativação, como categorias e contas.
}
