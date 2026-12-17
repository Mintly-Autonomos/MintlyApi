import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { MongoMemoryReplSet } from 'mongodb-memory-server'
import { FastifyInstance } from 'fastify'
import { mongoConnection } from '../../infrastructure/db/mongodb'
import { ensureAllIndexes } from '../../infrastructure/db/indices'
import { buildServer } from '../../infrastructure/server/build-server'
import { setEmailService } from '../../infrastructure/email/email-service'
import { toLocalDay } from '../reports/shared/period'

let envCounter = 0
const freshEnv = () => `int_ficha_${++envCounter}`
const MEMBER_PASSWORD = 'Func12345'
const FOTO = 'data:image/jpeg;base64,' + 'A'.repeat(4000)

describe('ficha técnica e foto do prato (integração, fase 2)', () => {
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

  const call = (method: 'GET' | 'PATCH' | 'POST' | 'PUT' | 'DELETE', url: string, auth: Record<string, string>, payload?: unknown) =>
    app.inject({ method, url, headers: auth, payload: payload as any })

  async function setup () {
    const env = freshEnv()
    const res = await app.inject({
      method: 'POST',
      url: '/auth/signup',
      headers: { env },
      payload: { person: { name: 'Dona Ficha', phone: '11966666666' }, password: 'Senha123', restaurantName: 'Pizzaria', termsAccepted: true, email: `dona_${env}@teste.com` },
    })
    expect(res.statusCode).toBe(201)
    await ensureAllIndexes(env)
    return { env, db: mongoConnection.getDatabase(env), owner: { env, authorization: `Bearer ${res.json().payload.accessToken}` } }
  }

  const newStock = async (auth: Record<string, string>, name: string, unit = 'g') => {
    const r = await call('POST', '/stock/items', auth, { name, unit })
    expect(r.statusCode, r.body).toBe(201)
    return r.json().payload._id as string
  }
  const newDish = async (auth: Record<string, string>, name: string, cost = 5) => {
    const r = await call('POST', '/menu-items', auth, { name, price: 40, cost })
    expect(r.statusCode, r.body).toBe(201)
    return r.json().payload._id as string
  }
  /** Compra só para o estoque (sem saída em Movimentações). */
  const buy = async (auth: Record<string, string>, stockItemId: string, qty: number, purchaseUnit: string, total: number) => {
    const r = await call('POST', '/stock/purchases', auth, {
      date: toLocalDay(new Date()), items: [{ stockItemId, qty, purchaseUnit, total }], freight: 0, transportCost: 0, registerMovement: false,
    })
    expect(r.statusCode, r.body).toBe(201)
  }
  const dish = async (auth: Record<string, string>, id: string) =>
    ((await call('GET', '/menu-items?size=100', auth)).json().payload as Array<Record<string, any>>).find((d) => d._id === id)!

  it('com ficha, o custo do prato é a soma dos insumos e não se digita', async () => {
    const s = await setup()
    const mus = await newStock(s.owner, 'Mussarela')
    const massa = await newStock(s.owner, 'Massa de pizza', 'un')
    await buy(s.owner, mus, 2, 'kg', 90) // R$ 0,045/g
    await buy(s.owner, massa, 10, 'un', 25) // R$ 2,50/un
    const pizza = await newDish(s.owner, 'Pizza de mussarela')

    const r = await call('PUT', `/menu-items/${pizza}/recipe`, s.owner, { recipe: [{ stockItemId: mus, qty: 150 }, { stockItemId: massa, qty: 1 }] })
    expect(r.statusCode, r.body).toBe(200)
    expect(r.json().payload).toMatchObject({ cost: 9.25, recipe: [{ stockItemId: mus, qty: 150 }, { stockItemId: massa, qty: 1 }] })

    const digitar = await call('PATCH', `/menu-items/${pizza}`, s.owner, { cost: 3 })
    expect(digitar.statusCode).toBe(400)
    expect(digitar.json().message).toMatch(/vem da ficha técnica/)
    // Editar o resto do prato continua livre.
    expect((await call('PATCH', `/menu-items/${pizza}`, s.owner, { category: 'Pizzas' })).statusCode).toBe(200)
  })

  it('o custo acompanha o estoque: compra nova, estoque zerado (usa a última compra) e remoção da ficha', async () => {
    const s = await setup()
    const mus = await newStock(s.owner, 'Mussarela')
    const massa = await newStock(s.owner, 'Massa de pizza', 'un')
    await buy(s.owner, mus, 2, 'kg', 90)
    await buy(s.owner, massa, 10, 'un', 25)
    const pizza = await newDish(s.owner, 'Pizza')
    const semFicha = await newDish(s.owner, 'Refrigerante', 3)
    await call('PUT', `/menu-items/${pizza}/recipe`, s.owner, { recipe: [{ stockItemId: mus, qty: 150 }, { stockItemId: massa, qty: 1 }] })

    await buy(s.owner, mus, 2, 'kg', 110) // médio vira R$ 0,05/g → 7,50 + 2,50
    expect((await dish(s.owner, pizza)).cost).toBe(10)
    expect((await dish(s.owner, semFicha)).cost).toBe(3) // prato sem ficha: nada muda (v1)

    const zera = await call('POST', '/stock/adjustments', s.owner, { stockItemId: mus, kind: 'count', qty: 0 })
    expect(zera.statusCode, zera.body).toBe(201)
    expect((await dish(s.owner, pizza)).cost).toBe(10.75) // sem estoque: R$ 0,055/g da última compra

    const tira = await call('PUT', `/menu-items/${pizza}/recipe`, s.owner, { recipe: [] })
    expect(tira.statusCode).toBe(200)
    expect(tira.json().payload.recipe).toBeUndefined()
    expect(tira.json().payload.cost).toBe(10.75)
    const digitado = await call('PATCH', `/menu-items/${pizza}`, s.owner, { cost: 4 })
    expect(digitado.statusCode).toBe(200)
    await buy(s.owner, mus, 1, 'kg', 80)
    expect((await dish(s.owner, pizza)).cost).toBe(4)
  })

  it('ficha recusa insumo repetido, de outro restaurante e quantidade zero', async () => {
    const s = await setup()
    const outro = await setup()
    const mus = await newStock(s.owner, 'Mussarela')
    const alheio = await newStock(outro.owner, 'Mussarela')
    const pizza = await newDish(s.owner, 'Pizza')
    const repetido = await call('PUT', `/menu-items/${pizza}/recipe`, s.owner, { recipe: [{ stockItemId: mus, qty: 100 }, { stockItemId: mus, qty: 50 }] })
    expect(repetido.statusCode).toBe(400)
    expect(repetido.json().message).toMatch(/uma vez só/)
    const deFora = await call('PUT', `/menu-items/${pizza}/recipe`, s.owner, { recipe: [{ stockItemId: alheio, qty: 100 }] })
    expect(deFora.statusCode).toBe(400)
    expect((await call('PUT', `/menu-items/${pizza}/recipe`, s.owner, { recipe: [{ stockItemId: mus, qty: 0 }] })).statusCode).toBe(400)
    expect((await call('PUT', `/menu-items/${pizza}/recipe`, outro.owner, { recipe: [] })).statusCode).toBe(404)
  })

  it('foto: guarda fora do prato, troca, remove e não vaza para outro restaurante', async () => {
    const s = await setup()
    const outro = await setup()
    const pizza = await newDish(s.owner, 'Pizza')
    expect((await call('GET', `/menu-items/${pizza}/photo`, s.owner)).json().payload).toEqual({ photo: null, photoUpdatedAt: null })

    const put = await call('PUT', `/menu-items/${pizza}/photo`, s.owner, { photo: FOTO })
    expect(put.statusCode, put.body).toBe(200)
    expect((await call('GET', `/menu-items/${pizza}/photo`, s.owner)).json().payload.photo).toBe(FOTO)
    const naLista = await dish(s.owner, pizza)
    expect(naLista.photoUpdatedAt).toBeTruthy()
    expect(naLista.photo).toBeUndefined()
    expect(await s.db.collection('menu_item_photos').countDocuments({ menuItemId: pizza })).toBe(1)

    expect((await call('PUT', `/menu-items/${pizza}/photo`, s.owner, { photo: 'data:image/gif;base64,AAAA' })).statusCode).toBe(400)
    expect((await call('GET', `/menu-items/${pizza}/photo`, outro.owner)).statusCode).toBe(404)
    expect((await call('PUT', `/menu-items/${pizza}/photo`, outro.owner, { photo: FOTO })).statusCode).toBe(404)

    const del = await call('DELETE', `/menu-items/${pizza}/photo`, s.owner)
    expect(del.statusCode).toBe(200)
    expect((await dish(s.owner, pizza)).photoUpdatedAt).toBeUndefined()
    expect(await s.db.collection('menu_item_photos').countDocuments({ menuItemId: pizza })).toBe(0)
  })

  it('perfil Operação vê a foto, mas não muda ficha nem foto', async () => {
    const s = await setup()
    const pizza = await newDish(s.owner, 'Pizza')
    await call('PUT', `/menu-items/${pizza}/photo`, s.owner, { photo: FOTO })
    const email = `func_${s.env}@teste.com`
    await call('POST', '/restaurants/me/members', s.owner, { name: 'Caio', email, profile: 'operations' })
    await app.inject({ method: 'POST', url: '/auth/invite/accept', headers: { env: s.env }, payload: { token: invites.get(email), newPassword: MEMBER_PASSWORD, confirmNewPassword: MEMBER_PASSWORD } })
    const login = await app.inject({ method: 'POST', url: '/auth/login', headers: { env: s.env }, payload: { email, password: MEMBER_PASSWORD } })
    const member = { env: s.env, authorization: `Bearer ${login.json().payload.accessToken}` }

    expect((await call('GET', `/menu-items/${pizza}/photo`, member)).statusCode).toBe(200)
    expect((await call('PUT', `/menu-items/${pizza}/photo`, member, { photo: FOTO })).statusCode).toBe(403)
    expect((await call('DELETE', `/menu-items/${pizza}/photo`, member)).statusCode).toBe(403)
    expect((await call('PUT', `/menu-items/${pizza}/recipe`, member, { recipe: [] })).statusCode).toBe(403)
  })

  it('sem JWT, 401', async () => {
    const s = await setup()
    const pizza = await newDish(s.owner, 'Pizza')
    expect((await app.inject({ method: 'GET', url: `/menu-items/${pizza}/photo`, headers: { env: s.env } })).statusCode).toBe(401)
  })
})
