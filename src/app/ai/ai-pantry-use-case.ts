import { ObjectId } from 'mongodb'
import { aiPantryRequestSchema, AI_INSIGHT_MAX_WORDS, formatIncrease, formatStockQty, formatUnitCost } from 'mintly-lib'
import type { AiInsightText, AiPantryResponse, PantryCard, PantryReport } from 'mintly-lib'
import MongoDBConnection from '../../infrastructure/db/mongodb/mongodb-connection'
import { RequestContext } from '../../core/context/request-context'
import { buildPantryReport } from '../stock/pantry-query'
import { AiUnavailableError } from './ai-errors'
import { AI_INSIGHT_TITLE_MAX_WORDS, AI_PROMPT_VERSION, AI_SYSTEM_PROMPT, INSIGHTS_SCHEMA, buildPantryPrompt } from './ai-prompts'
import { AiRepository } from './ai-repository'
import { cleanAiText, countWords, roundMoney, sanitizeFact, stableHash } from './ai-text-rules'
import { TextGenerator, getTextGenerator } from './text-generator'

/** O que cada card quer dizer (a IA segue isto à risca, como nos insights da Visão Geral). */
const CARD_MEANING: Record<PantryCard['kind'], string> = {
  buyThisWeek: 'Insumos que precisam ser comprados esta semana: pelo uso médio dos últimos 30 dias, acabam em daysLeft dias ou estão abaixo do mínimo. suggest é a compra sugerida e estimatedCost o custo dela. Lista vazia = nada urgente.',
  useBeforeExpiry: 'Lotes que vencem em daysLeft dias (0 = hoje). dishes são pratos do cardápio que usam o insumo: sugira puxar a venda deles. Lista vazia = nada vencendo.',
  priceUp: 'Insumos cuja última compra saiu increasePct mais cara que a média das compras anteriores (sem frete). Lista vazia = preços estáveis. Sugira cotar com outro fornecedor, sem citar fornecedor que não esteja nos dados.',
  wasteMonth: 'Desperdício do mês (perdas, quebras, vencidos descartados e contagens que acharam menos): value no mês, prevValue no mês anterior, items os maiores. value 0 = sem desperdício.',
}

function cardFacts (card: PantryCard, index: number): Record<string, unknown> {
  const base = { index, kind: card.kind, meaning: CARD_MEANING[card.kind] }
  switch (card.kind) {
    case 'buyThisWeek':
      return { ...base, items: card.items.map((i) => ({ name: sanitizeFact(i.name), onHand: formatStockQty(i.qtyOnHand, i.unit), daysLeft: i.daysLeft, suggest: formatStockQty(i.suggestQty, i.unit), estimatedCost: roundMoney(i.estimatedCost) })) }
    case 'useBeforeExpiry':
      return { ...base, items: card.items.map((i) => ({ name: sanitizeFact(i.name), qty: formatStockQty(i.qtyRemaining, i.unit), daysLeft: i.daysLeft, value: roundMoney(i.value), dishes: i.dishes.slice(0, 3).map((d) => sanitizeFact(d)) })) }
    case 'priceUp':
      return { ...base, items: card.items.map((i) => ({ name: sanitizeFact(i.name), lastCost: formatUnitCost(i.lastUnitCost, i.unit), previousCost: formatUnitCost(i.previousUnitCost, i.unit), increasePct: formatIncrease(i.increase) })) }
    case 'wasteMonth':
      return { ...base, value: roundMoney(card.value), prevValue: roundMoney(card.prevValue), items: card.items.slice(0, 3).map((i) => ({ name: sanitizeFact(i.name), value: roundMoney(i.value) })) }
  }
}

function factStrings (value: unknown, out: string[] = []): string[] {
  if (typeof value === 'string') { if (value.length > 2) out.push(value) } else if (Array.isArray(value)) value.forEach((v) => factStrings(v, out))
  else if (value && typeof value === 'object') Object.values(value).forEach((v) => factStrings(v, out))
  return out
}

/**
 * POST /ai/pantry — reescreve o título e a descrição dos 4 cards da Despensa para este restaurante (plano Premium).
 * Os números vêm do próprio relatório, montado aqui pelo token; o corpo só diz o mês. Mesmos dados no mesmo dia vêm do
 * cache sem gastar chamada; falha da IA devolve a chamada ao limite.
 */
export class AiPantryUseCase {
  constructor (
    private readonly repo: AiRepository = new AiRepository(),
    private readonly generator: () => TextGenerator | null = getTextGenerator,
    private readonly clock: () => Date = () => new Date(),
    private readonly report: (ctx: RequestContext, month: string | undefined, now: Date) => Promise<PantryReport> =
    (ctx, month, now) => buildPantryReport(MongoDBConnection.getInstance().getDatabase(ctx.env), ctx, month, now),
  ) {}

  async execute (ctx: RequestContext, rawBody: unknown): Promise<AiPantryResponse> {
    const { month } = aiPantryRequestSchema.parse(rawBody ?? {})
    const generator = this.generator()
    if (!generator) throw new AiUnavailableError('A IA ainda não está configurada neste ambiente.')

    const now = this.clock()
    const report = await this.report(ctx, month, now)
    if (report.empty) return { texts: [], cached: false, ...(await this.repo.usage(ctx, now)) }

    const facts = {
      restaurantName: await this.restaurantName(ctx),
      month: report.month,
      stockValue: report.indicators.stockValue,
      cards: report.cards.map((card, index) => cardFacts(card, index)),
    }
    const hash = stableHash({ v: AI_PROMPT_VERSION, facts })

    const cached = await this.repo.cacheGet<AiInsightText[]>(ctx, 'pantry', hash, now)
    if (cached) return { texts: cached, cached: true, ...(await this.repo.usage(ctx, now)) }

    const usage = await this.repo.reserve(ctx, now)
    let raw: unknown
    try {
      raw = await generator.generate({ system: AI_SYSTEM_PROMPT, user: buildPantryPrompt(facts), schema: INSIGHTS_SCHEMA })
    } catch (error) {
      await this.repo.release(ctx, now)
      throw error
    }

    const texts = this.validate(raw, report.cards, factStrings(facts))
    if (texts.length === 0) {
      await this.repo.release(ctx, now)
      return { texts: [], cached: false, ...(await this.repo.usage(ctx, now)) }
    }
    await this.repo.cacheSet(ctx, 'pantry', hash, texts, now)
    return { texts, cached: false, ...usage }
  }

  private async restaurantName (ctx: RequestContext): Promise<string> {
    const id = ctx.restaurantId
    if (!id || !ObjectId.isValid(id)) return ''
    const r = await MongoDBConnection.getInstance().getDatabase(ctx.env).collection('restaurants').findOne({ _id: new ObjectId(id) }, { projection: { name: 1 } })
    return sanitizeFact(r?.name)
  }

  /** Confere cada texto: índice válido e único, só texto simples, título e card dentro do limite de palavras. */
  private validate (raw: unknown, cards: PantryCard[], names: string[]): AiInsightText[] {
    const texts = (raw as { texts?: unknown } | null)?.texts
    if (!Array.isArray(texts)) return []
    const seen = new Set<number>()
    const valid: AiInsightText[] = []
    for (const item of texts as Array<Record<string, unknown> | null>) {
      const index = item?.index
      if (typeof index !== 'number' || !Number.isInteger(index) || index < 0 || index >= cards.length || seen.has(index)) continue
      const title = cleanAiText(item?.title, names)
      const description = cleanAiText(item?.description, names)
      if (!title || !description) continue
      const titleWords = countWords(title)
      if (titleWords > AI_INSIGHT_TITLE_MAX_WORDS || titleWords + countWords(description) > AI_INSIGHT_MAX_WORDS) continue
      seen.add(index)
      valid.push({ index, kind: cards[index].kind, title, description })
    }
    return valid.sort((a, b) => a.index - b.index)
  }
}
