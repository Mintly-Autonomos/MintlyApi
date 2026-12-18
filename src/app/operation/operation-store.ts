import { createHmac, randomInt } from 'crypto'
import type { Collection, Document } from 'mongodb'
import type { OperationAccessPublic, OperationRole, Order, OrderStatus } from 'mintly-lib'
import { platformDb } from '../platform/platform-store'

/**
 * Pedidos (fase 2, parte 8a). Tudo em coleções novas: a v1 não lê nenhuma delas. Os aparelhos (mesa, garçom, cozinha e
 * caixa) não são usuários da v1: ficam em `operation_accesses`, com outro "tenant" de token.
 */
export const OPERATION_ACCESSES = 'operation_accesses'
/** Tentativas erradas de PIN por restaurante (bloqueio do login dos aparelhos). */
export const OPERATION_LOGIN_GUARD = 'operation_login_guard'
export const ORDERS = 'orders'
/** Número do pedido do dia, por restaurante. */
export const ORDER_COUNTERS = 'order_counters'
/** Conta que recebe e categoria das vendas dos pedidos (escolhidas pelo dono). */
export const OPERATION_SETTINGS = 'operation_settings'

/** "Tenant" dos tokens dos aparelhos: não abre rota de restaurante nem os painéis. */
export const OPERATION_TENANT = 'mintly-operation'

export const MAX_PIN_ATTEMPTS = 10
export const PIN_BLOCK_MINUTES = 15

export const col = (env: string, name: string): Collection<Document> => platformDb(env).collection(name)

export function randomPin (): string {
  return String(randomInt(0, 1_000_000)).padStart(6, '0')
}

/**
 * O PIN não é guardado: só o HMAC dele com o restaurante. Determinístico, para achar o aparelho no login e garantir
 * (índice único entre os ativos) que dois aparelhos do restaurante não tenham o mesmo PIN.
 */
export function pinKey (restaurantId: string, pin: string): string {
  const secret = process.env.OPERATION_PIN_SECRET ?? process.env.JWT_ISSUER ?? 'mintly-operation-pin'
  return createHmac('sha256', secret).update(`${restaurantId}:${pin}`).digest('hex')
}

export function toAccessPublic (d: Document): OperationAccessPublic {
  return {
    id: String(d._id),
    role: d.role as OperationRole,
    name: String(d.name),
    table: d.table ?? null,
    active: d.active === true,
    createdAt: d.createdAt,
    lastSeenAt: d.lastSeenAt ?? null,
  }
}

export function toOrder (d: Document): Order {
  return {
    id: String(d._id),
    number: Number(d.number),
    day: String(d.day),
    table: d.table ?? null,
    status: d.status as OrderStatus,
    items: (d.items ?? []).map((i: Document) => ({
      menuItemId: String(i.menuItemId),
      name: String(i.name),
      unitPrice: Number(i.unitPrice),
      qty: Number(i.qty),
      note: i.note ?? null,
    })),
    total: Number(d.total),
    note: d.note ?? null,
    createdBy: d.createdBy,
    createdAt: d.createdAt,
    updatedAt: d.updatedAt,
    paid: d.paid ?? null,
    calls: (d.calls ?? []).map((c: Document) => ({
      id: String(c.id),
      message: String(c.message),
      at: c.at,
      byName: String(c.byName),
      readAt: c.readAt ?? null,
    })),
  }
}
