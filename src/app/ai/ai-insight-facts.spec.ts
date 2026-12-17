import { describe, expect, it } from 'vitest'
import { insightFacts } from './ai-insights-use-case'

describe('insightFacts: o que cada número quer dizer (reteste 02/12, item 3)', () => {
  it('caixa apertado vai como PROJEÇÃO, com data e saldo projetados', () => {
    const f = insightFacts({ kind: 'cashTight', severity: 'warning', date: '2026-12-29', balance: 14_769.98 }, 0)
    expect(f).toMatchObject({ index: 0, kind: 'cashTight', projectedDate: '2026-12-29', projectedBalance: 14_769.98 })
    expect(f).not.toHaveProperty('balance')
    expect(f).not.toHaveProperty('date')
    expect(f.meaning).toMatch(/Projeção, não o caixa de hoje/)
  })

  it('custo primário diz que é ingredientes + mão de obra, não o custo total', () => {
    const f = insightFacts({ kind: 'primeCostAboveTarget', severity: 'warning', pct: 0.7254, targetMax: 0.65, basisMonth: '2026-11' }, 1)
    expect(f).toMatchObject({ pct: 0.7254, targetMax: 0.65, basisMonth: '2026-11' })
    expect(f.meaning).toMatch(/ingredientes \+ mão de obra/)
    expect(f.meaning).toMatch(/Não é o custo total/)
  })

  it('todo tipo de insight tem o significado', () => {
    const kinds = [
      { kind: 'cmvAboveTarget', severity: 'warning', pct: 0.4, targetMax: 0.35, impact: 100, basisMonth: '2026-11' },
      { kind: 'expenseAnomaly', severity: 'warning', name: 'Gás', categoryName: 'Gás', excess: 200, pctAbove: 0.5 },
      { kind: 'breakEvenReached', severity: 'positive', day: 19 },
      { kind: 'taxRegimeNotConfigured', severity: 'info' },
    ] as const
    for (const k of kinds) expect(typeof insightFacts(k, 0).meaning).toBe('string')
  })
})
