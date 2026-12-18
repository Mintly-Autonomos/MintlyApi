import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { MongoMemoryReplSet } from 'mongodb-memory-server'
import { FastifyInstance } from 'fastify'
import { mongoConnection } from '../../infrastructure/db/mongodb'
import { ensureAllIndexes } from '../../infrastructure/db/indices'
import { buildServer } from '../../infrastructure/server/build-server'
import { setEmailService } from '../../infrastructure/email/email-service'
import { toLocalDay } from '../reports/shared/period'

let envCounter = 0
const freshEnv = () => `int_compras_${++envCounter}`

describe('Compras inteligentes (integração, fase 2 parte 5)', () => {
  let replset: MongoMemoryReplSet
  let app: FastifyInstance

  beforeAll(async () => {
    replset = await MongoMemoryReplSet.create({ replSet: { count: 1 } })
    process.env.MONGODB_URI = replset.getUri()
    await mongoConnection.connect()
    setEmailService({ sendPasswordRecovery: async () => {}, sendMemberInvite: async () => {} })
    app = await buildServer()
    await app.ready()
  })

  afterAll(async () => {
    await app.close()
    await mongoConnection.disconnect()
    await replset.stop()
  })

  const call = (method: 'GET' | 'POST' | 'PATCH', url: string, auth: Record<string, string>, payload?: unknown) =>
    app.inject({ method, url, headers: auth, payload: payload as any })

  /** Um restaurante no banco `env`, com a cidade (opcional) e um insumo. */
  async function restaurante (env: string, nome: string, region?: { uf: string; city: string }, insumo = 'Mussarela') {
    await ensureAllIndexes(env)
    const res = await app.inject({
      method: 'POST',
      url: '/auth/signup',
      headers: { env },
      payload: { person: { name: `Dono ${nome}`, phone: '11966666666' }, password: 'Senha123', restaurantName: nome, termsAccepted: true, email: `${nome.toLowerCase().replace(/\W/g, '')}_${env}@teste.com` },
    })
    expect(res.statusCode).toBe(201)
    const { accessToken, user } = res.json().payload
    const auth = { env, authorization: `Bearer ${accessToken}` }
    if (region) expect((await call('PATCH', '/restaurants/me', auth, { region })).statusCode).toBe(200)
    const item = (await call('POST', '/stock/items', auth, { name: insumo, unit: 'g' })).json().payload._id as string
    const comprar = async (supplierName: string | undefined, total: number, kg = 1, freight = 0, stockItemId = item) => {
      const r = await call('POST', '/stock/purchases', auth, {
        date: toLocalDay(new Date()), ...(supplierName ? { supplierName } : {}), items: [{ stockItemId, qty: kg, purchaseUnit: 'kg', total }], freight, transportCost: 0, registerMovement: false,
      })
      expect(r.statusCode, r.body).toBe(201)
      return r.json().payload.purchase._id as string
    }
    return { auth, item, comprar, restaurantId: user.restaurantId as string, nome }
  }

  const campinas = { uf: 'SP', city: 'Campinas' }

  /** A paga R$ 50/kg; B, C e D pagam R$ 40/kg no mesmo fornecedor (escrito de jeitos diferentes); E é de outra cidade. */
  async function cidade () {
    const env = freshEnv()
    const a = await restaurante(env, 'Cantina A', campinas)
    const b = await restaurante(env, 'Cantina B', { uf: 'SP', city: 'campinas ' }, 'mussarela')
    const c = await restaurante(env, 'Cantina C', campinas, 'MUSSARELA')
    const d = await restaurante(env, 'Cantina D', campinas)
    const e = await restaurante(env, 'Cantina E', { uf: 'SP', city: 'Santos' })
    await a.comprar('Laticínios Boa Vista', 50)
    await b.comprar('LATICINIOS BOA VISTA', 40)
    await c.comprar('Laticínios Boa Vista', 40)
    await d.comprar('Laticínios Boa Vista', 40)
    await e.comprar('Laticínios Boa Vista', 30)
    // Só 2 restaurantes: não aparece.
    await b.comprar('Queijaria Secreta', 35)
    await c.comprar('Queijaria Secreta', 35)
    return { env, a, b, c, d, e }
  }

  it('região no PATCH do restaurante: grava sem espaços sobrando, null apaga, UF inválida é 400', async () => {
    const env = freshEnv()
    const a = await restaurante(env, 'Cantina Z')
    const r = await call('PATCH', '/restaurants/me', a.auth, { region: { uf: 'SP', city: '  São   José dos Campos ' } })
    expect(r.json().payload.region).toEqual({ uf: 'SP', city: 'São José dos Campos' })
    expect((await call('PATCH', '/restaurants/me', a.auth, { region: { uf: 'XX', city: 'Campinas' } })).statusCode).toBe(400)
    const apaga = await call('PATCH', '/restaurants/me', a.auth, { region: null })
    expect(apaga.statusCode).toBe(200)
    expect(apaga.json().payload.region).toBeUndefined()
  })

  it('lista por insumo: gasto de 30 dias, média e o melhor preço da cidade (anônimo, 3+ restaurantes)', async () => {
    const { a } = await cidade()
    const r = await call('GET', '/stock/smart-purchases', a.auth)
    expect(r.statusCode).toBe(200)
    const p = r.json().payload
    expect(p.region).toEqual(campinas)
    const mus = p.items.find((i: any) => i.stockItemId === a.item)
    expect(mus).toMatchObject({ spent30: 50, qty30: 1000, purchases30: 1, avgUnitCost: 0.05, lastSupplier: 'Laticínios Boa Vista' })
    // Boa Vista em Campinas: A, B, C e D (Santos fica de fora); média ponderada 42,50/kg.
    expect(mus.regionBest).toMatchObject({ supplierName: 'Laticínios Boa Vista', restaurants: 4, purchases: 4, avgUnitCost: 0.0425, recommended: false })
    expect(mus.potentialSavings30).toBe(7.5)
    expect(p.totalPotentialSavings30).toBe(7.5)
  })

  it('preço do insumo: histórico, por fornecedor e a região sem o fornecedor de 2 restaurantes', async () => {
    const { b } = await cidade()
    const p = (await call('GET', `/stock/prices/${b.item}`, b.auth)).json().payload
    expect(p.lines).toHaveLength(2)
    expect(p.bySupplier.map((s: any) => [s.supplierName, s.avgUnitCost])).toEqual([['Queijaria Secreta', 0.035], ['LATICINIOS BOA VISTA', 0.04]])
    expect(p.regionPrices.map((r: any) => r.supplierName)).toEqual(['Laticínios Boa Vista'])
    expect(p.minUnitCost).toBe(0.035)
    expect(p.maxUnitCost).toBe(0.04)
    // Insumo de outro restaurante: 404.
    const { a } = await cidade()
    expect((await call('GET', `/stock/prices/${a.item}`, b.auth)).statusCode).toBe(404)
  })

  it('fornecedores da cidade: só com 3+ restaurantes, parceiro em destaque, nada que identifique um restaurante', async () => {
    const { env, a, b } = await cidade()
    await mongoConnection.getDatabase(env).collection('partner_suppliers').insertOne({
      name: 'Laticinios Boa Vista', uf: 'SP', active: true, audit: { createdAt: new Date(), updatedAt: new Date() },
    })
    const r = await call('GET', '/stock/suppliers/region', a.auth)
    const p = r.json().payload
    expect(p.suppliers).toHaveLength(1)
    expect(p.suppliers[0]).toMatchObject({ supplierName: 'Laticínios Boa Vista', restaurants: 4, purchases: 4, avgFreight: 0, recommended: true })
    expect(p.suppliers[0].items).toEqual([{ name: 'Mussarela', unit: 'g', avgUnitCost: 0.0425, avgUnitCostNoFreight: 0.0425, purchases: 4 }])
    const json = r.body
    for (const outro of [b.restaurantId, 'Cantina B', 'Queijaria']) expect(json).not.toContain(outro)
    // O parceiro também aparece como recomendado no melhor preço do insumo.
    const smart = (await call('GET', '/stock/smart-purchases', a.auth)).json().payload
    expect(smart.items[0].regionBest.recommended).toBe(true)
  })

  it('compra cancelada não entra; sem cidade não há comparação', async () => {
    const env = freshEnv()
    const semCidade = await restaurante(env, 'Cantina Y')
    const compra = await semCidade.comprar('Atacado Central', 45)
    await semCidade.comprar('Atacado Central', 55)
    expect((await call('PATCH', `/stock/purchases/${compra}/cancel`, semCidade.auth)).statusCode).toBe(200)
    const p = (await call('GET', '/stock/smart-purchases', semCidade.auth)).json().payload
    expect(p.region).toBeNull()
    expect(p.items[0]).toMatchObject({ spent30: 55, purchases30: 1, potentialSavings30: 0 })
    expect(p.items[0].regionBest).toBeUndefined()
    expect((await call('GET', '/stock/suppliers/region', semCidade.auth)).json().payload).toEqual({ region: null, minRestaurants: 3, suppliers: [] })
  })

  it('casos de borda: compra sem fornecedor, insumo sem compra, dois fornecedores e id inválido', async () => {
    const env = freshEnv()
    const a = await restaurante(env, 'Bistro A', campinas)
    const b = await restaurante(env, 'Bistro B', campinas)
    const c = await restaurante(env, 'Bistro C', campinas)
    const novo = async (r: { auth: Record<string, string> }, name: string) =>
      (await call('POST', '/stock/items', r.auth, { name, unit: 'g' })).json().payload._id as string
    for (const r of [a, b, c]) {
      await r.comprar('Atacado Norte', 48)
      await r.comprar('Atacado Sul', 44)
      await r.comprar('Atacado Sul', 9, 1, 0, await novo(r, 'Tomate'))
    }
    await a.comprar(undefined, 60)
    const alho = await novo(a, 'Alho')
    await novo(a, 'Azeitona')

    const smart = (await call('GET', '/stock/smart-purchases', a.auth)).json().payload
    expect(smart.items.map((i: any) => i.name)).toEqual(['Mussarela', 'Tomate', 'Alho', 'Azeitona'])
    expect(smart.items[0]).toMatchObject({ spent30: 152, purchases30: 3 })
    expect(smart.items[0].regionBest).toMatchObject({ supplierName: 'Atacado Sul', avgUnitCost: 0.044 })
    const semCompra = smart.items.find((i: any) => i.name === 'Alho')
    expect(semCompra).toMatchObject({ spent30: 0, avgUnitCost: 0, potentialSavings30: 0 })
    expect(semCompra.lastUnitCost).toBeUndefined()
    expect(semCompra.lastSupplier).toBeUndefined()

    const mus = (await call('GET', `/stock/prices/${a.item}`, a.auth)).json().payload
    expect(mus.bySupplier.map((s: any) => s.supplierName)).toEqual(['Atacado Sul', 'Atacado Norte', 'Sem fornecedor informado'])
    expect(mus.lines.filter((l: any) => !l.supplierName)).toHaveLength(1)
    expect(mus.regionPrices.map((r: any) => r.supplierName)).toEqual(['Atacado Sul', 'Atacado Norte'])
    const vazio = (await call('GET', `/stock/prices/${alho}`, a.auth)).json().payload
    expect(vazio).toMatchObject({ lines: [], bySupplier: [], minUnitCost: 0, maxUnitCost: 0, regionPrices: [] })
    expect((await call('GET', '/stock/prices/abc', a.auth)).statusCode).toBe(404)

    const reg = (await call('GET', '/stock/suppliers/region', a.auth)).json().payload
    expect(reg.suppliers.map((s: any) => [s.supplierName, s.purchases])).toEqual([['Atacado Sul', 6], ['Atacado Norte', 3]])
    expect(reg.suppliers[0].items.map((i: any) => i.name)).toEqual(['Mussarela', 'Tomate'])
  })

  it('sem JWT, 401', async () => {
    const env = freshEnv()
    for (const url of ['/stock/smart-purchases', '/stock/prices/abc', '/stock/suppliers/region']) {
      expect((await app.inject({ method: 'GET', url, headers: { env } })).statusCode).toBe(401)
    }
  })
})
