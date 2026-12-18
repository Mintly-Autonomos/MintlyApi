import { Collection, Document } from 'mongodb'
import { PLATFORM_LOG_RETENTION_DAYS } from 'mintly-lib'

/**
 * Índices das coleções do painel do administrador (fase 2, parte 6). Todas são coleções novas: nada muda nas da v1.
 * Este módulo cuida de `platform_users`; os outros abaixo, de uma coleção cada.
 */
export const collection = 'platform_users'

export async function ensure (col: Collection<Document>): Promise<void> {
  await col.createIndex({ email: 1 }, { unique: true })
}

export const logs = {
  collection: 'platform_logs',
  async ensure (col: Collection<Document>): Promise<void> {
    await col.createIndex({ at: 1 }, { expireAfterSeconds: PLATFORM_LOG_RETENTION_DAYS * 86_400 })
    await col.createIndex({ kind: 1, at: -1 })
  },
}

export const routeStats = {
  collection: 'platform_route_stats',
  async ensure (col: Collection<Document>): Promise<void> {
    await col.createIndex({ day: 1, method: 1, route: 1 }, { unique: true })
    await col.createIndex({ expireAt: 1 }, { expireAfterSeconds: 0 })
  },
}

export const audit = {
  collection: 'platform_audit',
  async ensure (col: Collection<Document>): Promise<void> {
    await col.createIndex({ restaurantId: 1, at: -1 })
  },
}

export const notifications = {
  collection: 'notifications',
  async ensure (col: Collection<Document>): Promise<void> {
    await col.createIndex({ bell: 1, createdAt: -1 })
  },
}

export const notificationReads = {
  collection: 'notification_reads',
  async ensure (col: Collection<Document>): Promise<void> {
    await col.createIndex({ userId: 1, notificationId: 1 }, { unique: true })
  },
}
