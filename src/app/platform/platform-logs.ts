import { PLATFORM_PAGE_SIZE, ROUTE_STATS_SAMPLE_MAX, percentile, PLATFORM_LOG_KINDS } from 'mintly-lib'
import type { PlatformLogEntry, PlatformLogFilter, PlatformLogKind, PlatformPage, PlatformPerformanceReport } from 'mintly-lib'
import { ValidationError } from '../../core/errors/core/validation-error'
import { toLocalDay } from '../reports/shared/period'
import { PLATFORM_LOGS, PLATFORM_ROUTE_STATS, platformDb } from './platform-store'

const DAY_MS = 86_400_000

interface RouteStatDoc {
  day: string
  method: string
  route: string
  count: number
  max: number
  samples: number[]
  expireAt: Date
}

export interface PlatformLogInput {
  kind: PlatformLogKind
  message: string
  restaurantId?: string
  details: Record<string, string | number | boolean | null>
}

/**
 * Grava um log importante para o painel. Nunca derruba quem chamou: log que falha é perdido, e só.
 * Apagado sozinho depois de 30 dias (índice TTL em `at`).
 */
export async function recordPlatformLog (env: string, entry: PlatformLogInput, at: Date = new Date()): Promise<void> {
  try {
    await platformDb(env).collection(PLATFORM_LOGS).insertOne({
      at,
      kind: entry.kind,
      message: entry.message.slice(0, 300),
      ...(entry.restaurantId ? { restaurantId: entry.restaurantId } : {}),
      details: entry.details,
    })
  } catch {
    // best-effort
  }
}

export async function listPlatformLogs (env: string, filter: PlatformLogFilter): Promise<PlatformPage<PlatformLogEntry>> {
  const kind = filter.kind && (PLATFORM_LOG_KINDS as readonly string[]).includes(filter.kind) ? filter.kind : undefined
  const page = Math.max(1, Math.floor(Number(filter.page) || 1))
  const size = PLATFORM_PAGE_SIZE * 2
  const col = platformDb(env).collection(PLATFORM_LOGS)
  const q = kind ? { kind } : {}
  const [docs, total] = await Promise.all([
    col.find(q).sort({ at: -1 }).skip((page - 1) * size).limit(size).toArray(),
    col.countDocuments(q),
  ])
  return {
    items: docs.map((d) => ({
      id: String(d._id),
      at: d.at,
      kind: d.kind,
      message: d.message,
      ...(d.restaurantId ? { restaurantId: d.restaurantId } : {}),
      details: d.details,
    })),
    total,
    page,
    size,
  }
}

/**
 * Guarda uma amostra do tempo de uma chamada: um documento por dia + método + rota (com os parâmetros, nunca os
 * ids), com as últimas `ROUTE_STATS_SAMPLE_MAX` amostras. Apagado sozinho depois de 35 dias.
 */
export async function recordRouteSample (env: string, method: string, route: string, ms: number, now: Date = new Date()): Promise<void> {
  try {
    const value = Math.max(0, Math.round(ms))
    await platformDb(env).collection<RouteStatDoc>(PLATFORM_ROUTE_STATS).updateOne(
      { day: toLocalDay(now), method, route },
      {
        $inc: { count: 1 },
        $max: { max: value },
        $push: { samples: { $each: [value], $slice: -ROUTE_STATS_SAMPLE_MAX } },
        $setOnInsert: { expireAt: new Date(now.getTime() + 35 * DAY_MS) },
      },
      { upsert: true },
    )
  } catch {
    // best-effort
  }
}

/** GET /platform/performance — p50/p95 por rota no dia (padrão: hoje), da mais lenta para a mais rápida. */
export async function buildPerformance (env: string, dayParam: string | undefined, now: Date = new Date()): Promise<PlatformPerformanceReport> {
  const day = dayParam?.trim() || toLocalDay(now)
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) throw new ValidationError('O dia deve estar no formato AAAA-MM-DD.')
  const docs = await platformDb(env).collection(PLATFORM_ROUTE_STATS).find({ day }).toArray()
  const rows = docs.map((d) => {
    const samples = d.samples as number[]
    return { method: d.method, route: d.route, count: d.count, p50: percentile(samples, 50), p95: percentile(samples, 95), max: d.max }
  })
  rows.sort((a, b) => b.p95 - a.p95 || b.count - a.count)
  return { day, rows }
}
