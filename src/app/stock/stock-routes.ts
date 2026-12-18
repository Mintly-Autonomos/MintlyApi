import { FastifyInstance } from 'fastify'
import { StockController } from './stock-controller'

/**
 * Estoque (fase 2). Registrada no escopo protegido: JWT, assinatura válida e perfil (a escrita em `/stock/items`
 * é cadastro, então o perfil Operação não faz; compra, ajuste e avisos ele faz).
 */
export async function stockRoutes (fastify: FastifyInstance) {
  const controller = new StockController()

  fastify.get('/items', async (request, reply) => controller.listItems(request, reply))
  fastify.post('/items', async (request, reply) => controller.insertItem(request, reply))
  fastify.patch('/items/:id', async (request, reply) => controller.updateItem(request, reply))
  fastify.patch('/items/:id/inactivate', async (request, reply) => controller.inactivateItem(request, reply))
  fastify.patch('/items/:id/reactivate', async (request, reply) => controller.reactivateItem(request, reply))
  fastify.get('/items/:id/lots', async (request, reply) => controller.itemLots(request, reply))
  fastify.get('/items/:id/moves', async (request, reply) => controller.itemMoves(request, reply))

  fastify.get('/purchases', async (request, reply) => controller.listPurchases(request, reply))
  fastify.post('/purchases', async (request, reply) => controller.insertPurchase(request, reply))
  fastify.patch('/purchases/:id/cancel', async (request, reply) => controller.cancelPurchase(request, reply))

  fastify.post('/adjustments', async (request, reply) => controller.adjust(request, reply))
  fastify.get('/alerts', async (request, reply) => controller.alerts(request, reply))
  fastify.get('/pantry', async (request, reply) => controller.pantry(request, reply))
  fastify.get('/smart-purchases', async (request, reply) => controller.smartPurchases(request, reply))
  fastify.get('/prices/:id', async (request, reply) => controller.itemPrices(request, reply))
  fastify.get('/suppliers/region', async (request, reply) => controller.regionSuppliers(request, reply))

  // Sem DELETE de propósito: insumo é inativado, compra é cancelada, e o histórico fica.
}
