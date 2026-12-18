import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { MongoMemoryReplSet } from 'mongodb-memory-server'
import { FastifyInstance } from 'fastify'
import { ObjectId } from 'mongodb'
import { mongoConnection } from '../../infrastructure/db/mongodb'
import { ensureAllIndexes } from '../../infrastructure/db/indices'
import { buildServer } from '../../infrastructure/server/build-server'
import { setEmailService } from '../../infrastructure/email/email-service'
import { setTextGeneratorForTests } from '../ai/text-generator'
import { toLocalDay } from '../reports/shared/period'

let envCounter = 0
const freshEnv = () => `int_despensa_${++envCounter}`
const DAY = 86_400_000

describe('Despensa (integração, fase 2 parte 4)', () => {
  let replset: MongoMemoryReplSet
  let app: FastifyInstance
  const generator = { generate: vi.fn() }

  beforeAll(async () => {
    replset = await MongoMemoryReplSet.create({ replSet: { count: 1 } })
    process.env.MONGODB_URI = replset.getUri()
    await mongoConnection.connect()
    setEmailService({ sendPasswordRecovery: async () => {}, sendMemberInvite: async () => {} })
    app = await buildServer()
    await app.ready()
  })

  afterEach(() => {
    generator.generate.mockReset()
    setTextGeneratorForTests(undefined)
  })

  afterAll(async () => {
    await app.close()
    await mongoConnection.disconnect()
    await replset.stop()
  })

  const call = (method: 'GET' | 'POST' | 'PUT' | 'PATCH', url: string, auth: Record<string, string>, payload?: unknown) =>
    app.inject({ method, url, headers: auth, payload: payload as any })
  const dayOffset = (days: number) => toLocalDay(new Date(Date.now() + days * DAY))

  async function setup (tier: 'pro' | 'basic' = 'pro') {
    const env = freshEnv()
    const res = await app.inject({
      method: 'POST',
      url: '/auth/signup',
      headers: { env },
      payload: { person: { name: 'Dona Pizza', phone: '11966666666' }, password: 'Senha123', restaurantName: 'Pizzaria', termsAccepted: true, email: `dona_${env}@teste.com` },
    })
    expect(res.statusCode).toBe(201)
    const { accessToken, user } = res.json().payload
    const owner = { env, authorization: `Bearer ${accessToken}` }
    await ensureAllIndexes(env)
    const db = mongoConnection.getDatabase(env)
    await db.collection('restaurants').updateOne({ _id: new ObjectId(user.restaurantId as string) }, { $set: { 'subscription.tier': tier } })
    const audit = { createdAt: new Date(), updatedAt: new Date() }
    const vendas = await db.collection('financial_categories').insertOne({
      restaurantId: user.restaurantId, behavior: 'variable', operationalNature: 'operational', status: 'active', isSystem: false, audit, name: 'Vendas', type: 'revenue',
    })
    const account = await db.collection('financial_accounts').findOne({ restaurantId: user.restaurantId, isDefault: true })
    return { env, db, owner, vendasId: String(vendas.insertedId), accountId: String(account!._id) }
  }

  /** Mussarela (mínimo 1,5 kg) com dois lotes: 1 kg a R$ 45 vencendo em 2 dias e 1 kg a R$ 50; 4 pizzas vendidas e 100 g perdidos. */
  async function cenario (s: Awaited<ReturnType<typeof setup>>) {
    const mus = (await call('POST', '/stock/items', s.owner, { name: 'Mussarela', unit: 'g', minQty: 1500 })).json().payload._id as string
    for (const [total, expiresAt] of [[45, dayOffset(2)], [50, dayOffset(30)]] as const) {
      const r = await call('POST', '/stock/purchases', s.owner, {
        date: toLocalDay(new Date()), supplierName: 'Laticínios Boa Vista', items: [{ stockItemId: mus, qty: 1, purchaseUnit: 'kg', total, expiresAt }], freight: 0, transportCost: 0, registerMovement: false,
      })
      expect(r.statusCode, r.body).toBe(201)
    }
    const pizza = (await call('POST', '/menu-items', s.owner, { name: 'Pizza', price: 40 })).json().payload._id as string
    expect((await call('PUT', `/menu-items/${pizza}/recipe`, s.owner, { recipe: [{ stockItemId: mus, qty: 150 }] })).statusCode).toBe(200)
    const venda = await call('POST', '/financial-movements', s.owner, {
      direction: 'in',
      title: 'Mesa 1',
      grossValue: 160,
      date: toLocalDay(new Date()),
      paymentMethod: 'pix',
      accountId: s.accountId,
      categoryId: s.vendasId,
      items: [{ menuItemId: pizza, qty: 4 }],
    })
    expect(venda.statusCode, venda.body).toBe(201)
    expect((await call('POST', '/stock/adjustments', s.owner, { stockItemId: mus, kind: 'loss', qty: 100 })).statusCode).toBe(201)
    return { mus }
  }

  it('sem insumo: vazia, com os 4 cards e tudo zerado', async () => {
    const s = await setup()
    const r = await call('GET', '/stock/pantry', s.owner)
    expect(r.statusCode).toBe(200)
    const p = r.json().payload
    expect(p.empty).toBe(true)
    expect(p.indicators).toMatchObject({ stockValue: 0, purchasesMonth: 0, cmvTheoretical: 0, cmvReal: 0, coverageDays: null })
    expect(p.cards.map((c: any) => c.kind)).toEqual(['buyThisWeek', 'useBeforeExpiry', 'priceUp', 'wasteMonth'])
  })

  it('indicadores e cards a partir das compras, da venda e da perda', async () => {
    const s = await setup()
    const { mus } = await cenario(s)
    const p = (await call('GET', '/stock/pantry', s.owner)).json().payload
    expect(p.empty).toBe(false)
    // Lote 1 (0,045/g): 600 g pela venda e 100 g de perda saem dele → ficam 300 g (13,50) + lote 2 (50,00).
    expect(p.indicators).toMatchObject({
      stockValue: 63.5,
      expiringCount: 1,
      expiringValue: 13.5,
      lowStockCount: 1,
      purchasesMonth: 95,
      cmvTheoretical: 27,
      cmvReal: 31.5,
      coverageDays: 60,
    })
    const [buy, use, price, waste] = p.cards
    // Uso 700 g em 30 dias; 7 dias + mínimo 1500 − 1300 em estoque.
    expect(buy.items).toHaveLength(1)
    expect(buy.items[0]).toMatchObject({ stockItemId: mus, qtyOnHand: 1300, suggestQty: 364, estimatedCost: 18.2 })
    expect(use.items[0]).toMatchObject({ stockItemId: mus, qtyRemaining: 300, daysLeft: 2, dishes: ['Pizza'] })
    expect(price.items[0]).toMatchObject({ stockItemId: mus, lastUnitCost: 0.05, previousUnitCost: 0.045, increase: 0.1111, lastSupplier: 'Laticínios Boa Vista' })
    expect(waste).toMatchObject({ value: 4.5, prevValue: 0, items: [{ stockItemId: mus, name: 'Mussarela', value: 4.5 }] })
  })

  it('mês anterior: os números mensais mudam, os avisos de hoje não; mês futuro é 400', async () => {
    const s = await setup()
    await cenario(s)
    const mes = toLocalDay(new Date()).slice(0, 7)
    const [y, m] = mes.split('-').map(Number)
    const anterior = new Date(Date.UTC(y, m - 2, 1)).toISOString().slice(0, 7)
    const p = (await call('GET', `/stock/pantry?month=${anterior}`, s.owner)).json().payload
    expect(p.month).toBe(anterior)
    expect(p.indicators).toMatchObject({ purchasesMonth: 0, purchasesPrevMonth: 0, cmvReal: 0, expiringCount: 1 })
    expect(p.cards[3]).toMatchObject({ value: 0 })
    const futuro = new Date(Date.UTC(y, m, 1)).toISOString().slice(0, 7)
    expect((await call('GET', `/stock/pantry?month=${futuro}`, s.owner)).statusCode).toBe(400)
  })

  it('IA reescreve os cards com os números já escritos, usa o cache e é só do Premium', async () => {
    setTextGeneratorForTests(generator)
    generator.generate.mockResolvedValue({
      texts: [
        { index: 0, title: 'Hora de repor a mussarela', description: 'Ela está abaixo do mínimo. Compra sugerida de 363 g, cerca de R$ 18,17.' },
        { index: 9, title: 'índice inválido', description: 'deve ser descartado.' },
      ],
    })
    const s = await setup()
    await cenario(s)
    const r = await call('POST', '/ai/pantry', s.owner, {})
    expect(r.statusCode, r.body).toBe(200)
    expect(r.json().payload.texts).toEqual([{ index: 0, kind: 'buyThisWeek', title: 'Hora de repor a mussarela', description: expect.stringContaining('mínimo') }])
    const user = generator.generate.mock.calls[0][0].user as string
    const dados = JSON.parse(user.slice(user.indexOf('<dados>') + 7, user.indexOf('</dados>')))
    expect(dados.restaurantName).toBe('Pizzaria')
    const preco = dados.cards[2].items[0]
    expect(preco).toMatchObject({ name: 'Mussarela', increasePct: '11,1%' })
    expect(preco.lastCost.replace(/\s/g, ' ')).toBe('R$ 50,00/kg')
    expect(preco.previousCost.replace(/\s/g, ' ')).toBe('R$ 45,00/kg')
    // Mesmos dados no mesmo dia: cache, sem nova chamada.
    const again = await call('POST', '/ai/pantry', s.owner, {})
    expect(again.json().payload.cached).toBe(true)
    expect(generator.generate).toHaveBeenCalledTimes(1)

    const basic = await setup('basic')
    expect((await call('POST', '/ai/pantry', basic.owner, {})).statusCode).toBe(403)
  })

  it('sem JWT, 401', async () => {
    const s = await setup()
    expect((await app.inject({ method: 'GET', url: '/stock/pantry', headers: { env: s.env } })).statusCode).toBe(401)
    expect((await app.inject({ method: 'POST', url: '/ai/pantry', headers: { env: s.env }, payload: {} })).statusCode).toBe(401)
  })
})
