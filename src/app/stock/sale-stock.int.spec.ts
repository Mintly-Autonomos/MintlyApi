import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { MongoMemoryReplSet } from 'mongodb-memory-server'
import { FastifyInstance } from 'fastify'
import { ObjectId } from 'mongodb'
import { mongoConnection } from '../../infrastructure/db/mongodb'
import { ensureAllIndexes } from '../../infrastructure/db/indices'
import { buildServer } from '../../infrastructure/server/build-server'
import { setEmailService } from '../../infrastructure/email/email-service'
import { toLocalDay } from '../reports/shared/period'

let envCounter = 0
const freshEnv = () => `int_baixa_${++envCounter}`
const DAY = 86_400_000

describe('estoque acompanha as vendas e a saída da compra (integração, fase 2 parte 3)', () => {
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

  const call = (method: 'GET' | 'PATCH' | 'POST' | 'PUT', url: string, auth: Record<string, string>, payload?: unknown) =>
    app.inject({ method, url, headers: auth, payload: payload as any })
  const dayOffset = (days: number) => toLocalDay(new Date(Date.now() + days * DAY))

  async function setup () {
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
    const restaurantId: string = user.restaurantId
    await ensureAllIndexes(env)
    const db = mongoConnection.getDatabase(env)
    const audit = { createdAt: new Date(), updatedAt: new Date() }
    const vendas = await db.collection('financial_categories').insertOne({
      restaurantId, behavior: 'variable', operationalNature: 'operational', status: 'active', isSystem: false, audit, name: 'Vendas', type: 'revenue',
    })
    const account = await db.collection('financial_accounts').findOne({ restaurantId, isDefault: true })
    const cmv = await db.collection('financial_categories').findOne({ restaurantId, name: 'CMV/Insumos' })

    const stock = async (name: string, unit = 'g', minQty?: number) => {
      const r = await call('POST', '/stock/items', owner, { name, unit, ...(minQty ? { minQty } : {}) })
      expect(r.statusCode, r.body).toBe(201)
      return r.json().payload._id as string
    }
    const buy = async (stockItemId: string, qty: number, purchaseUnit: string, total: number, expiresAt?: string, registerMovement = false) => {
      const r = await call('POST', '/stock/purchases', owner, {
        date: toLocalDay(new Date()),
        items: [{ stockItemId, qty, purchaseUnit, total, ...(expiresAt ? { expiresAt } : {}) }],
        freight: 0,
        transportCost: 0,
        registerMovement,
        ...(registerMovement ? { accountId: String(account!._id), categoryId: String(cmv!._id), paymentMethod: 'pix' } : {}),
      })
      expect(r.statusCode, r.body).toBe(201)
      return r.json().payload as { purchase: Record<string, any>; movementId?: string }
    }
    const dish = async (name: string, recipe?: Array<{ stockItemId: string; qty: number }>) => {
      const r = await call('POST', '/menu-items', owner, { name, price: 40 })
      expect(r.statusCode, r.body).toBe(201)
      const id = r.json().payload._id as string
      if (recipe) expect((await call('PUT', `/menu-items/${id}/recipe`, owner, { recipe })).statusCode).toBe(200)
      return id
    }
    const sell = async (items: Array<{ menuItemId: string; qty: number }>) => {
      const r = await call('POST', '/financial-movements', owner, {
        direction: 'in',
        title: 'Mesa 4',
        grossValue: 80,
        date: toLocalDay(new Date()),
        paymentMethod: 'pix',
        accountId: String(account!._id),
        categoryId: String(vendas.insertedId),
        items,
        confirmDuplicate: true,
      })
      expect(r.statusCode, r.body).toBe(201)
      return r.json().payload._id as string
    }
    const onHand = async (id: string) =>
      ((await call('GET', '/stock/items?size=200', owner)).json().payload as Array<Record<string, any>>).find((i) => i._id === id)!.qtyOnHand as number
    const lots = async (id: string) =>
      (await call('GET', `/stock/items/${id}/lots?all=true`, owner)).json().payload as Array<Record<string, any>>
    return { env, db, owner, stock, buy, dish, sell, onHand, lots }
  }

  it('venda baixa os insumos pela ficha em FEFO; prato sem ficha não mexe no estoque', async () => {
    const s = await setup()
    const mus = await s.stock('Mussarela')
    await s.buy(mus, 1, 'kg', 45, dayOffset(10))
    await s.buy(mus, 1, 'kg', 50, dayOffset(2)) // vence antes: sai primeiro
    const pizza = await s.dish('Pizza', [{ stockItemId: mus, qty: 150 }])
    const refri = await s.dish('Refrigerante')

    const venda = await s.sell([{ menuItemId: pizza, qty: 2 }, { menuItemId: refri, qty: 3 }])
    expect(await s.onHand(mus)).toBe(1700)
    const [primeiro, segundo] = (await s.lots(mus)).sort((a, b) => String(a.expiresAt).localeCompare(String(b.expiresAt)))
    expect(primeiro.qtyRemaining).toBe(700)
    expect(segundo.qtyRemaining).toBe(1000)
    const move = await s.db.collection('stock_moves').findOne({ refId: venda, kind: 'sale' })
    expect(move).toMatchObject({ stockItemId: mus, qty: -300 })
  })

  it('cancelar a venda devolve aos mesmos lotes; reativar baixa de novo; cancelar duas vezes não devolve em dobro', async () => {
    const s = await setup()
    const mus = await s.stock('Mussarela')
    await s.buy(mus, 1, 'kg', 45)
    const pizza = await s.dish('Pizza', [{ stockItemId: mus, qty: 150 }])
    const venda = await s.sell([{ menuItemId: pizza, qty: 2 }])
    expect(await s.onHand(mus)).toBe(700)

    expect((await call('PATCH', `/financial-movements/${venda}/status`, s.owner, { status: 'cancelled' })).statusCode).toBe(200)
    expect(await s.onHand(mus)).toBe(1000)
    expect((await call('PATCH', `/financial-movements/${venda}/status`, s.owner, { status: 'cancelled' })).statusCode).toBe(200)
    expect(await s.onHand(mus)).toBe(1000)

    expect((await call('PATCH', `/financial-movements/${venda}/status`, s.owner, { status: 'settled' })).statusCode).toBe(200)
    expect(await s.onHand(mus)).toBe(700)
    expect(await s.db.collection('stock_moves').countDocuments({ refId: venda })).toBe(3) // venda, devolução, venda
  })

  it('editar os pratos da venda acerta o estoque; editar outro campo não mexe', async () => {
    const s = await setup()
    const mus = await s.stock('Mussarela')
    await s.buy(mus, 1, 'kg', 45)
    const pizza = await s.dish('Pizza', [{ stockItemId: mus, qty: 150 }])
    const venda = await s.sell([{ menuItemId: pizza, qty: 3 }])
    expect(await s.onHand(mus)).toBe(550)
    const r = await call('PATCH', `/financial-movements/${venda}`, s.owner, { items: [{ menuItemId: pizza, qty: 1 }] })
    expect(r.statusCode, r.body).toBe(200)
    expect(await s.onHand(mus)).toBe(850)
    expect((await call('PATCH', `/financial-movements/${venda}`, s.owner, { description: 'mesa do canto' })).statusCode).toBe(200)
    expect(await s.onHand(mus)).toBe(850)
    expect((await call('PATCH', `/financial-movements/${venda}`, s.owner, { status: 'cancelled' })).statusCode).toBe(200)
    expect(await s.onHand(mus)).toBe(1000)
  })

  it('estoque insuficiente não barra a venda: zera, guarda o que faltou e avisa que é hora de comprar', async () => {
    const s = await setup()
    const mus = await s.stock('Mussarela', 'g', 500)
    await s.buy(mus, 1, 'kg', 45)
    const pizza = await s.dish('Pizza', [{ stockItemId: mus, qty: 150 }])
    const venda = await s.sell([{ menuItemId: pizza, qty: 8 }]) // 1200 g
    expect(await s.onHand(mus)).toBe(0)
    const move = await s.db.collection('stock_moves').findOne({ refId: venda, kind: 'sale' })
    expect(move).toMatchObject({ qty: -1000, missingQty: 200 })
    const alerts = (await call('GET', '/stock/alerts', s.owner)).json().payload
    expect(alerts.lowStock.map((a: any) => a.stockItemId ?? a._id ?? a.id)).toContain(mus)
    // Cancelar devolve só o que saiu de fato.
    await call('PATCH', `/financial-movements/${venda}/status`, s.owner, { status: 'cancelled' })
    expect(await s.onHand(mus)).toBe(1000)
  })

  it('saída de compra cancelada em Movimentações cancela a compra; reativar é recusado', async () => {
    const s = await setup()
    const mus = await s.stock('Mussarela')
    const { purchase, movementId } = await s.buy(mus, 2, 'kg', 90, undefined, true)
    expect(await s.onHand(mus)).toBe(2000)

    const cancela = await call('PATCH', `/financial-movements/${movementId}/status`, s.owner, { status: 'cancelled' })
    expect(cancela.statusCode, cancela.body).toBe(200)
    expect(await s.onHand(mus)).toBe(0)
    const p = await s.db.collection('stock_purchases').findOne({ _id: new ObjectId(String(purchase._id)) })
    expect(p!.status).toBe('cancelled')

    const volta = await call('PATCH', `/financial-movements/${movementId}/status`, s.owner, { status: 'settled' })
    expect(volta.statusCode).toBe(409)
    expect(volta.json().message).toMatch(/registre a compra de novo/)
  })

  it('saída de compra já usada não cancela (nada muda); valor não se edita; outros campos sim, sem perder o vínculo', async () => {
    const s = await setup()
    const mus = await s.stock('Mussarela')
    const { movementId } = await s.buy(mus, 1, 'kg', 45, undefined, true)
    const pizza = await s.dish('Pizza', [{ stockItemId: mus, qty: 150 }])
    await s.sell([{ menuItemId: pizza, qty: 1 }])

    const cancela = await call('PATCH', `/financial-movements/${movementId}/status`, s.owner, { status: 'cancelled' })
    expect(cancela.statusCode).toBe(409)
    expect(cancela.json().message).toMatch(/já saiu do estoque/)
    const mov = await s.db.collection('financial_movements').findOne({ _id: new ObjectId(movementId!) })
    expect(mov!.status).not.toBe('cancelled')
    expect(await s.onHand(mus)).toBe(850)

    const valor = await call('PATCH', `/financial-movements/${movementId}`, s.owner, { grossValue: 50 })
    expect(valor.statusCode).toBe(409)
    expect((await call('PATCH', `/financial-movements/${movementId}`, s.owner, { description: 'nota 123' })).statusCode).toBe(200)
    const depois = await s.db.collection('financial_movements').findOne({ _id: new ObjectId(movementId!) })
    expect(depois!.stockPurchaseId).toBeTruthy()
  })

  it('cancelar pela tela do Estoque continua cancelando a saída e os lotes juntos', async () => {
    const s = await setup()
    const mus = await s.stock('Mussarela')
    const { purchase, movementId } = await s.buy(mus, 1, 'kg', 45, undefined, true)
    const r = await call('PATCH', `/stock/purchases/${purchase._id}/cancel`, s.owner)
    expect(r.statusCode, r.body).toBe(200)
    expect(await s.onHand(mus)).toBe(0)
    const mov = await s.db.collection('financial_movements').findOne({ _id: new ObjectId(movementId!) })
    expect(mov!.status).toBe('cancelled')
    expect(await s.db.collection('stock_moves').countDocuments({ refId: String(purchase._id), kind: 'purchaseCancel' })).toBe(1)
  })
})
