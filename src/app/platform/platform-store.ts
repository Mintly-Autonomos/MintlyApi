import type { Db } from 'mongodb'
import MongoDBConnection from '../../infrastructure/db/mongodb/mongodb-connection'

/**
 * Coleções do painel do administrador (fase 2, parte 6). Todas novas: a v1 não lê nenhuma delas.
 */
export const PLATFORM_USERS = 'platform_users'
export const PLATFORM_AUDIT = 'platform_audit'
export const PLATFORM_LOGS = 'platform_logs'
export const PLATFORM_ROUTE_STATS = 'platform_route_stats'
export const NOTIFICATIONS = 'notifications'
export const NOTIFICATION_READS = 'notification_reads'

/** "Tenant" dos tokens do painel: o `verifyJwt` dos restaurantes recusa, e o painel só aceita este. */
export const PLATFORM_TENANT = 'mintly-platform'
/** "Tenant" dos tokens dos restaurantes (o mesmo de sempre). */

export const BANNED_MESSAGE = 'O acesso deste restaurante foi suspenso pelo Mintly. Fale com o suporte.'

export const platformDb = (env: string): Db => MongoDBConnection.getInstance().getDatabase(env)

export interface PlatformAdmin {
  id: string
  name: string
  email: string
}

/** Registra uma ação do painel (aparece no histórico do restaurante quando tem `restaurantId`). */
export async function recordPlatformAudit (
  env: string,
  admin: PlatformAdmin,
  action: string,
  restaurantId: string | undefined,
  details: Record<string, unknown>,
  at: Date = new Date(),
): Promise<void> {
  await platformDb(env).collection(PLATFORM_AUDIT).insertOne({
    at,
    actorId: admin.id,
    actorName: admin.name,
    action,
    ...(restaurantId ? { restaurantId } : {}),
    details,
  })
}
