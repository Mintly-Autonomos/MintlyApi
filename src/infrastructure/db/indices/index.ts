import MongoDBConnection from '../mongodb/mongodb-connection'
import * as financialAccounts from './financial-accounts'
import * as financialMovements from './financial-movements'
import * as financialCategories from './financial-categories'
import * as menuItems from './menu-items'
import * as movementImports from './movement-imports'
import * as payments from './payments'
import * as auditLogs from './audit-logs'
import * as aiUsage from './ai-usage'
import * as aiCache from './ai-cache'
import * as stockItems from './stock-items'
import * as stockLots from './stock-lots'
import * as stockPurchases from './stock-purchases'
import * as stockMoves from './stock-moves'
import * as menuItemPhotos from './menu-item-photos'
import * as platform from './platform'
import * as accounting from './accounting'
import * as operation from './operation'

/**
 * Registro de módulos de índice — um por collection.
 * Ao criar um módulo novo em `./<collection>.ts`, basta adicioná-lo aqui.
 *
 * Cada módulo expõe `collection` (nome) e `ensure(col)` (cria os índices,
 * idempotente). Não há tracking de "já rodou": como `createIndex` é no-op
 * quando o índice já existe, o runner roda tudo a cada deploy com segurança,
 * por ambiente (o env define o banco em `getDatabase(env)`).
 */
const modules = [
  financialAccounts, financialMovements, financialCategories, menuItems, movementImports, payments, auditLogs, aiUsage, aiCache,
  stockItems, stockLots, stockPurchases, stockMoves, menuItemPhotos,
  // Fase 2, parte 6: painel do administrador.
  platform, platform.logs, platform.routeStats, platform.audit, platform.notifications, platform.notificationReads,
  // Fase 2, parte 7: contabilidade.
  accounting, accounting.links, accounting.exportMarks, accounting.openingChanges, accounting.restaurantCodes,
  operation, operation.loginGuard, operation.orders, operation.counters, operation.settings,
  operation.mpConnections, operation.mpOauthStates, operation.orderPayments,
]

/**
 * Garante (idempotente) todos os índices registrados no banco do `env`.
 * Pressupõe conexão já aberta (`MongoDBConnection.connect()`).
 */
export async function ensureAllIndexes (env: string): Promise<void> {
  const db = MongoDBConnection.getInstance().getDatabase(env)

  for (const mod of modules) {
    await mod.ensure(db.collection(mod.collection))
  }
}
