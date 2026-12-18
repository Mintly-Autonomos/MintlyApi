import { Collection, Document } from 'mongodb'

/**
 * Índices dos pedidos (fase 2, parte 8a). Todas são coleções novas: nada muda nas da v1. Este módulo cuida de
 * `operation_accesses`; os outros abaixo, de uma coleção cada.
 */
export const collection = 'operation_accesses'

export async function ensure (col: Collection<Document>): Promise<void> {
  await col.createIndex({ restaurantId: 1, active: 1, createdAt: 1 })
  // O PIN identifica o aparelho no login: dois aparelhos ativos do mesmo restaurante não podem ter o mesmo.
  await col.createIndex({ restaurantId: 1, pinKey: 1 }, { unique: true, partialFilterExpression: { active: true }, name: 'one_pin_per_active_access' })
}

export const loginGuard = {
  collection: 'operation_login_guard',
  async ensure (col: Collection<Document>): Promise<void> {
    await col.createIndex({ restaurantId: 1 }, { unique: true })
  },
}

export const orders = {
  collection: 'orders',
  async ensure (col: Collection<Document>): Promise<void> {
    await col.createIndex({ restaurantId: 1, createdAt: 1 })
    await col.createIndex({ restaurantId: 1, day: 1, number: 1 })
  },
}

export const counters = {
  collection: 'order_counters',
  async ensure (col: Collection<Document>): Promise<void> {
    await col.createIndex({ restaurantId: 1, day: 1 }, { unique: true })
  },
}

export const settings = {
  collection: 'operation_settings',
  async ensure (col: Collection<Document>): Promise<void> {
    await col.createIndex({ restaurantId: 1 }, { unique: true })
  },
}

/** Parte 8b: conta do Mercado Pago de cada restaurante (uma por restaurante). */
export const mpConnections = {
  collection: 'mp_connections',
  async ensure (col: Collection<Document>): Promise<void> {
    await col.createIndex({ restaurantId: 1 }, { unique: true })
  },
}

/** Pedido de conexão em andamento: o Mongo apaga sozinho quando vence. */
export const mpOauthStates = {
  collection: 'mp_oauth_states',
  async ensure (col: Collection<Document>): Promise<void> {
    await col.createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0 })
  },
}

/** Links de pagamento dos pedidos. */
export const orderPayments = {
  collection: 'order_payments',
  async ensure (col: Collection<Document>): Promise<void> {
    await col.createIndex({ restaurantId: 1, orderId: 1, createdAt: -1 })
  },
}
