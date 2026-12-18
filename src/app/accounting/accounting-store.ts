import { randomInt } from 'crypto'
import type { Collection, Document } from 'mongodb'
import { platformDb } from '../platform/platform-store'

/**
 * Contabilidade (fase 2, parte 7). Tudo em coleções novas: a v1 não lê nenhuma delas e nada muda em `restaurants`
 * nem em `users`. A conta do escritório fica em `platform_users` (papel `accountant`).
 */
export const ACCOUNTING_FIRMS = 'accounting_firms'
export const ACCOUNTING_LINKS = 'accounting_links'
export const ACCOUNTING_EXPORTS = 'accounting_exports'
/** Código de cada restaurante para o escritório pedir acesso (criado na primeira vez que alguém do restaurante abre a tela). */
export const RESTAURANT_CODES = 'restaurant_codes'
/** Histórico da abertura da empresa (quem mudou, quando, antes, depois e motivo). Só cresce. */
export const ACTIVITY_START_CHANGES = 'activity_start_changes'

/** "Tenant" dos tokens do painel do escritório: não abre rota de restaurante nem o painel do administrador. */
export const ACCOUNTING_TENANT = 'mintly-accounting'

export const col = (env: string, name: string): Collection<Document> => platformDb(env).collection(name)

// Sem 0/O, 1/I/L: o código é ditado por telefone e digitado à mão.
const CODE_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789'
export function randomCode (prefix: string): string {
  let s = ''
  for (let i = 0; i < 6; i++) s += CODE_ALPHABET[randomInt(CODE_ALPHABET.length)]
  return `${prefix}-${s}`
}

/** Normaliza o que a pessoa digitou ("rst 4m8t2x", "RST-4M8T2X ") para o formato gravado. */
export function normalizeCode (raw: string): string {
  const compact = raw.toUpperCase().replace(/[^A-Z0-9]/g, '')
  return compact.length > 3 ? `${compact.slice(0, 3)}-${compact.slice(3)}` : compact
}

/** Grava com um código novo; tenta de novo se o código já existir (índice único). */
export async function insertWithCode (c: Collection<Document>, prefix: string, doc: Document): Promise<string> {
  for (let attempt = 0; ; attempt++) {
    const code = randomCode(prefix)
    try {
      await c.insertOne({ ...doc, code })
      return code
    } catch (err: any) {
      if (err?.code !== 11000 || attempt >= 4) throw err
    }
  }
}
