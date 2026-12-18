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
const freshEnv = () => `int_estoque_${++envCounter}`
const MEMBER_PASSWORD = 'Func12345'
const DAY = 86_400_000

describe('/stock (integração)', () => {
  let replset: MongoMemoryReplSet
  let app: FastifyInstance
  const invites = new Map<string, string>()

  beforeAll(async () => {
    replset = await MongoMemoryReplSet.create({ replSet: { count: 1 } })
    process.env.MONGODB_URI = replset.getUri()
    await mongoConnection.connect()
    setEmailService({ sendPasswordRecovery: async () => {}, sendMemberInvite: async (to, token) => { invites.set(to, token) } })
    app = await buildServer()
    await app.ready()
  })

  afterAll(async () => {
    await app.close()
    await mongoConnection.disconnect()
    await replset.stop()
  })

  const call = (method: 'GET' | 'PATCH' | 'POST', url: string, auth: Record<string, string>, payload?: unknown) =>
    app.inject({ method, url, headers: auth, payload: payload as any })

  async function setup () {
    const env = freshEnv()
    const res = await app.inject({
      method: 'POST',
      url: '/auth/signup',
      headers: { env },
      payload: { person: { name: 'Dona Estoque', phone: '11966666666' }, password: 'Senha123', restaurantName: 'Cantina', termsAccepted: true, email: `dona_${env}@teste.com` },
    })
    expect(res.statusCode).toBe(201)
    const { accessToken, user } = res.json().payload
    const owner = { env, authorization: `Bearer ${accessToken}` }
    const restaurantId: string = user.restaurantId
    await ensureAllIndexes(env)
    const db = mongoConnection.getDatabase(env)
    const account = await db.collection('financial_accounts').findOne({ restaurantId, isDefault: true })
    const cmv = await db.collection('financial_categories').findOne({ restaurantId, name: 'CMV/Insumos' })
    expect(account && cmv).toBeTruthy()
    return { env, db, owner, restaurantId, accountId: String(account!._id), categoryId: String(cmv!._id) }
  }

  const newItem = async (auth: Record<string, string>, name: string, unit = 'g', minQty?: number) => {
    const r = await call('POST', '/stock/items', auth, { name, unit, ...(minQty != null ? { minQty } : {}) })
    expect(r.statusCode, r.body).toBe(201)
    return r.json().payload._id as string
  }
  const item = async (auth: Record<string, string>, id: string) =>
    ((await call('GET', '/stock/items?size=200', auth)).json().payload as Array<Record<string, any>>).find((i) => i._id === id)!
  const balance = async (db: any, accountId: string) => {
    const acc = await db.collection('financial_accounts').findOne({ _id: new ObjectId(accountId) })
    return Number(acc.availableBalance?.toString() ?? 0)
  }
  const dayOffset = (days: number) => toLocalDay(new Date(Date.now() + days * DAY))

  it('cadastra insumo; nome repetido (sem acento/caixa) dá 409; edita e inativa', async () => {
    const s = await setup()
    const id = await newItem(s.owner, 'Tomate', 'g', 2000)
    expect((await call('POST', '/stock/items', s.owner, { name: 'tomate', unit: 'g' })).statusCode).toBe(409)
    const troca = await call('PATCH', `/stock/items/${id}`, s.owner, { unit: 'un' })
    expect(troca.statusCode).toBe(400)
    expect(troca.json().message).toMatch(/unidade do insumo não muda/)
    const up = await call('PATCH', `/stock/items/${id}`, s.owner, { group: 'Hortifrúti', minQty: 3000, unit: 'g' })
    expect(up.statusCode).toBe(200)
    expect(up.json().payload).toMatchObject({ group: 'Hortifrúti', minQty: 3000, unit: 'g' })
    expect((await call('PATCH', `/stock/items/${id}/inactivate`, s.owner)).statusCode).toBe(200)
    expect((await item(s.owner, id)).status).toBe('inactive')
  })

  it('compra: custo automático com frete rateado, lote por item, saída em Movimentações e saldo da conta', async () => {
    const s = await setup()
    const tomate = await newItem(s.owner, 'Tomate')
    const leite = await newItem(s.owner, 'Leite', 'ml')
    const antes = await balance(s.db, s.accountId)

    const r = await call('POST', '/stock/purchases', s.owner, {
      date: toLocalDay(new Date()),
      supplierName: 'Ceasa',
      items: [
        { stockItemId: tomate, qty: 10, purchaseUnit: 'kg', total: 1000, expiresAt: dayOffset(7) },
        { stockItemId: leite, qty: 12, purchaseUnit: 'l', total: 60 },
      ],
      freight: 50,
      transportCost: 3,
      accountId: s.accountId,
      categoryId: s.categoryId,
      paymentMethod: 'pix',
    })
    expect(r.statusCode, r.body).toBe(201)
    const { purchase, movementId } = r.json().payload
    expect(purchase.total).toBe(1113)
    expect(purchase.items[0]).toMatchObject({ qtyBase: 10000, unitCostNoFreight: 0.1 })
    // 53 de frete+transporte rateados pelo valor: 1000/1060 → 50,00; 60/1060 → 3,00.
    expect(purchase.items[0].extraCost + purchase.items[1].extraCost).toBeCloseTo(53, 10)
    expect(purchase.items[0].unitCost).toBe(0.105)

    const t = await item(s.owner, tomate)
    expect(t).toMatchObject({ qtyOnHand: 10000, avgUnitCost: 0.105, lastUnitCost: 0.105 })
    const lots = (await call('GET', `/stock/items/${tomate}/lots`, s.owner)).json().payload
    expect(lots).toHaveLength(1)

    const mov = await s.db.collection('financial_movements').findOne({ _id: new ObjectId(movementId) })
    expect(mov).toMatchObject({ direction: 'out', title: 'Compra de insumos: Ceasa', stockPurchaseId: String(purchase._id) })
    expect(Number(mov!.grossValue.toString())).toBe(1113)
    expect(await balance(s.db, s.accountId)).toBeCloseTo(antes - 1113, 2)
  })

  it('compra exige conta/categoria/pagamento ao lançar; estoque inicial entra sem Movimentações', async () => {
    const s = await setup()
    const arroz = await newItem(s.owner, 'Arroz')
    const sem = await call('POST', '/stock/purchases', s.owner, { date: toLocalDay(new Date()), items: [{ stockItemId: arroz, qty: 5, purchaseUnit: 'kg', total: 30 }], freight: 0, transportCost: 0 })
    expect(sem.statusCode).toBe(400)
    const unidadeErrada = await call('POST', '/stock/purchases', s.owner, { date: toLocalDay(new Date()), items: [{ stockItemId: arroz, qty: 5, purchaseUnit: 'l', total: 30 }], freight: 0, transportCost: 0, registerMovement: false })
    expect(unidadeErrada.statusCode).toBe(400)
    expect(unidadeErrada.json().message).toMatch(/peso/)

    const inicial = await call('POST', '/stock/purchases', s.owner, { date: toLocalDay(new Date()), items: [{ stockItemId: arroz, qty: 5, purchaseUnit: 'kg', total: 30 }], freight: 0, transportCost: 0, registerMovement: false })
    expect(inicial.statusCode, inicial.body).toBe(201)
    expect(inicial.json().payload.movementId).toBeUndefined()
    expect(await s.db.collection('financial_movements').countDocuments({ title: /Compra de insumos/ })).toBe(0)
  })

  it('FEFO: a perda sai do lote que vence primeiro; o lote novo segue valendo', async () => {
    const s = await setup()
    const tomate = await newItem(s.owner, 'Tomate')
    const compra = (qtyKg: number, total: number, vence: string) => call('POST', '/stock/purchases', s.owner, {
      date: toLocalDay(new Date()), items: [{ stockItemId: tomate, qty: qtyKg, purchaseUnit: 'kg', total, expiresAt: vence }], freight: 0, transportCost: 0, registerMovement: false,
    })
    expect((await compra(2, 20, dayOffset(10))).statusCode).toBe(201) // lote 2 (vence depois)
    expect((await compra(1, 8, dayOffset(2))).statusCode).toBe(201) // lote 1 (vence antes)

    const perda = await call('POST', '/stock/adjustments', s.owner, { stockItemId: tomate, kind: 'loss', qty: 1500, note: 'Caixa caiu' })
    expect(perda.statusCode, perda.body).toBe(201)
    const { move, item: depois } = perda.json().payload
    expect(move.qty).toBe(-1500)
    expect(move.lots.map((l: any) => l.qty)).toEqual([-1000, -500])
    expect(move.value).toBe(-13) // 1 kg × R$ 8 + 0,5 kg × R$ 10
    expect(depois.qtyOnHand).toBe(1500)

    // Não deixa perder mais do que há.
    const demais = await call('POST', '/stock/adjustments', s.owner, { stockItemId: tomate, kind: 'loss', qty: 5000 })
    expect(demais.statusCode).toBe(400)
    expect(demais.json().message).toMatch(/1,5 kg/)
  })

  it('contagem acerta o saldo para cima e para baixo; histórico guarda tudo', async () => {
    const s = await setup()
    const ovo = await newItem(s.owner, 'Ovo', 'un')
    await call('POST', '/stock/purchases', s.owner, { date: toLocalDay(new Date()), items: [{ stockItemId: ovo, qty: 30, purchaseUnit: 'un', total: 24 }], freight: 0, transportCost: 0, registerMovement: false })
    expect((await call('POST', '/stock/adjustments', s.owner, { stockItemId: ovo, kind: 'count', qty: 26 })).json().payload.item.qtyOnHand).toBe(26)
    const sobe = (await call('POST', '/stock/adjustments', s.owner, { stockItemId: ovo, kind: 'count', qty: 40 })).json().payload
    expect(sobe.item.qtyOnHand).toBe(40)
    expect(sobe.move.value).toBeCloseTo(14 * 0.8, 2)
    const moves = (await call('GET', `/stock/items/${ovo}/moves`, s.owner)).json().payload
    expect(moves.map((m: any) => m.kind).sort()).toEqual(['count', 'count', 'purchase'])
  })

  it('avisos: vencido, vencendo (até 3 dias) e abaixo do mínimo; lote longe do vencimento não avisa', async () => {
    const s = await setup()
    const tomate = await newItem(s.owner, 'Tomate', 'g', 5000)
    const queijo = await newItem(s.owner, 'Queijo')
    const buy = (id: string, vence: string) => call('POST', '/stock/purchases', s.owner, {
      date: toLocalDay(new Date()), items: [{ stockItemId: id, qty: 1, purchaseUnit: 'kg', total: 10, expiresAt: vence }], freight: 0, transportCost: 0, registerMovement: false,
    })
    await buy(tomate, dayOffset(-1))
    await buy(tomate, dayOffset(2))
    await buy(queijo, dayOffset(30))
    const { payload } = (await call('GET', '/stock/alerts', s.owner)).json()
    expect(payload.alertDays).toBe(3)
    expect(payload.expired.map((a: any) => a.daysLeft)).toEqual([-1])
    expect(payload.expiring.map((a: any) => [a.name, a.daysLeft])).toEqual([['Tomate', 2]])
    expect(payload.lowStock.map((a: any) => a.name)).toEqual(['Tomate'])

    // Descartar o lote vencido inteiro.
    const descarte = await call('POST', '/stock/adjustments', s.owner, { stockItemId: tomate, kind: 'expired', qty: 0, lotId: payload.expired[0].lotId })
    expect(descarte.statusCode, descarte.body).toBe(201)
    expect((await call('GET', '/stock/alerts', s.owner)).json().payload.expired).toHaveLength(0)
  })

  it('cancelar a compra devolve o saldo da conta; com lote já usado, recusa', async () => {
    const s = await setup()
    const farinha = await newItem(s.owner, 'Farinha')
    const antes = await balance(s.db, s.accountId)
    const body = { date: toLocalDay(new Date()), items: [{ stockItemId: farinha, qty: 5, purchaseUnit: 'kg', total: 25 }], freight: 0, transportCost: 0, accountId: s.accountId, categoryId: s.categoryId, paymentMethod: 'cash' }
    const p1 = (await call('POST', '/stock/purchases', s.owner, body)).json().payload
    const cancel = await call('PATCH', `/stock/purchases/${p1.purchase._id}/cancel`, s.owner)
    expect(cancel.statusCode, cancel.body).toBe(200)
    expect(await balance(s.db, s.accountId)).toBeCloseTo(antes, 2)
    expect((await item(s.owner, farinha)).qtyOnHand).toBe(0)
    expect((await s.db.collection('financial_movements').findOne({ _id: new ObjectId(p1.movementId) }))!.status).toBe('cancelled')

    const p2 = (await call('POST', '/stock/purchases', s.owner, body)).json().payload
    await call('POST', '/stock/adjustments', s.owner, { stockItemId: farinha, kind: 'consumption', qty: 100 })
    expect((await call('PATCH', `/stock/purchases/${p2.purchase._id}/cancel`, s.owner)).statusCode).toBe(409)
  })

  it('isola restaurantes: um não vê nem mexe no insumo do outro', async () => {
    const a = await setup()
    const b = await setup()
    const id = await newItem(a.owner, 'Tomate')
    // Cada teste usa um env (banco) próprio; aqui o B entra no banco do A com o próprio token.
    const bNoBancoDoA = { env: a.env, authorization: b.owner.authorization }
    expect((await call('PATCH', `/stock/items/${id}`, bNoBancoDoA, { minQty: 1 })).statusCode).not.toBe(200)
    expect((await call('GET', `/stock/items/${id}/lots`, bNoBancoDoA)).statusCode).not.toBe(200)
  })

  it('perfil Operação: lança compra e ajuste, mas não cadastra insumo', async () => {
    const s = await setup()
    const tomate = await newItem(s.owner, 'Tomate')
    const email = `func_${s.env}@teste.com`
    await call('POST', '/restaurants/me/members', s.owner, { name: 'Caio', email, profile: 'operations' })
    await app.inject({ method: 'POST', url: '/auth/invite/accept', headers: { env: s.env }, payload: { token: invites.get(email), newPassword: MEMBER_PASSWORD, confirmNewPassword: MEMBER_PASSWORD } })
    const login = await app.inject({ method: 'POST', url: '/auth/login', headers: { env: s.env }, payload: { email, password: MEMBER_PASSWORD } })
    const member = { env: s.env, authorization: `Bearer ${login.json().payload.accessToken}` }

    const cadastro = await call('POST', '/stock/items', member, { name: 'Cebola', unit: 'g' })
    expect(cadastro.statusCode).toBe(403)
    expect(cadastro.json().message).toMatch(/insumos/)
    const compra = await call('POST', '/stock/purchases', member, {
      date: toLocalDay(new Date()), items: [{ stockItemId: tomate, qty: 1, purchaseUnit: 'kg', total: 9 }], freight: 0, transportCost: 0, accountId: s.accountId, categoryId: s.categoryId, paymentMethod: 'cash',
    })
    expect(compra.statusCode, compra.body).toBe(201)
    expect((await call('POST', '/stock/adjustments', member, { stockItemId: tomate, kind: 'loss', qty: 100 })).statusCode).toBe(201)
    expect((await call('GET', '/stock/alerts', member)).statusCode).toBe(200)
    // Despensa tem gasto, CMV e desperdício: é relatório, a Operação não vê.
    expect((await call('GET', '/stock/pantry', member)).statusCode).toBe(403)
    // Compras inteligentes também (preços pagos e gasto).
    expect((await call('GET', '/stock/smart-purchases', member)).statusCode).toBe(403)
    expect((await call('GET', `/stock/prices/${tomate}`, member)).statusCode).toBe(403)
    expect((await call('GET', '/stock/suppliers/region', member)).statusCode).toBe(403)
  })

  it('sem JWT, 401', async () => {
    const s = await setup()
    expect((await app.inject({ method: 'GET', url: '/stock/items', headers: { env: s.env } })).statusCode).toBe(401)
  })
})
