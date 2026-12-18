import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { MongoMemoryReplSet } from 'mongodb-memory-server'
import { FastifyInstance } from 'fastify'
import { ObjectId } from 'mongodb'
import { mongoConnection } from '../../infrastructure/db/mongodb'
import { ensureAllIndexes } from '../../infrastructure/db/indices'
import { buildServer } from '../../infrastructure/server/build-server'
import { setEmailService } from '../../infrastructure/email/email-service'
import { toLocalDay } from '../reports/shared/period'
import { pinKey, toOrder } from './operation-store'

let envCounter = 0
const freshEnv = () => `int_pedidos_${++envCounter}`
const DAY = 86_400_000

type H = Record<string, string>

describe('Pedidos (integração, fase 2 parte 8a)', () => {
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

  const db = (env: string) => mongoConnection.getDatabase(env)
  const call = (method: 'GET' | 'POST' | 'PATCH' | 'PUT', url: string, headers: H, payload?: unknown) =>
    app.inject({ method, url, headers, payload: payload as any })

  async function setup () {
    const env = freshEnv()
    await ensureAllIndexes(env)
    const res = await call('POST', '/auth/signup', { env }, { person: { name: 'Dona Cantina', phone: '11966666666' }, password: 'Senha123', restaurantName: 'Cantina', termsAccepted: true, email: `dona_${env}@teste.com` })
    expect(res.statusCode, res.body).toBe(201)
    const { accessToken, user } = res.json().payload
    const owner = { env, authorization: `Bearer ${accessToken}` }
    const restaurantId: string = user.restaurantId
    await db(env).collection('restaurants').updateOne({ _id: new ObjectId(restaurantId) }, { $set: { 'subscription.endsAt': new Date(Date.now() + 30 * DAY) } })
    const audit = { createdAt: new Date(), updatedAt: new Date() }
    const vendas = await db(env).collection('financial_categories').insertOne({
      restaurantId, behavior: 'variable', operationalNature: 'operational', status: 'active', isSystem: false, audit, name: 'Vendas', type: 'revenue',
    })
    const account = await db(env).collection('financial_accounts').findOne({ restaurantId, isDefault: true })
    const cmv = await db(env).collection('financial_categories').findOne({ restaurantId, name: 'CMV/Insumos' })

    const farinha = (await call('POST', '/stock/items', owner, { name: 'Farinha', unit: 'g' })).json().payload._id as string
    const buy = await call('POST', '/stock/purchases', owner, {
      date: toLocalDay(new Date()), items: [{ stockItemId: farinha, qty: 10, purchaseUnit: 'kg', total: 50 }], freight: 0, transportCost: 0, registerMovement: false,
    })
    expect(buy.statusCode, buy.body).toBe(201)
    const dish = async (name: string, price: number, recipe?: Array<{ stockItemId: string, qty: number }>) => {
      const r = await call('POST', '/menu-items', owner, { name, price, category: 'Massas' })
      expect(r.statusCode, r.body).toBe(201)
      const id = r.json().payload._id as string
      if (recipe) expect((await call('PUT', `/menu-items/${id}/recipe`, owner, { recipe })).statusCode).toBe(200)
      return id
    }
    const pizza = await dish('Pizza', 45.5, [{ stockItemId: farinha, qty: 300 }])
    const suco = await dish('Suco', 9.9)
    const onHand = async () =>
      ((await call('GET', '/stock/items?size=200', owner)).json().payload as Array<Record<string, any>>).find((i) => i._id === farinha)!.qtyOnHand as number

    const view = async () => (await call('GET', '/restaurants/me/operation', owner)).json().payload
    const device = async (role: string, name: string, table?: string) => {
      const r = await call('POST', '/restaurants/me/operation/accesses', owner, { role, name, ...(table ? { table } : {}) })
      expect(r.statusCode, r.body).toBe(201)
      const { access, pin } = r.json().payload
      const code = (await view()).code as string
      const login = await call('POST', '/operation/auth/login', { env }, { restaurantCode: code.toLowerCase().replace('-', ' '), pin })
      expect(login.statusCode, login.body).toBe(200)
      const p = login.json().payload
      return { id: access.id as string, pin: pin as string, auth: { env, authorization: `Bearer ${p.accessToken}` }, refreshToken: p.refreshToken as string, session: p.access }
    }
    return { env, owner, restaurantId, account: String(account!._id), vendas: String(vendas.insertedId), cmv: String(cmv!._id), pizza, suco, onHand, view, device }
  }

  it('aparelhos: o dono cria, o aparelho entra com código e PIN, e tokens não se misturam', async () => {
    const s = await setup()
    // Mesa sem mesa: recusado.
    expect((await call('POST', '/restaurants/me/operation/accesses', s.owner, { role: 'table', name: 'Tablet' })).statusCode).toBe(400)
    const mesa = await s.device('table', 'Tablet 4', ' 4 ')
    expect(mesa.pin).toMatch(/^\d{6}$/)
    expect(mesa.session).toMatchObject({ role: 'table', name: 'Tablet 4', table: '4', restaurant: { id: s.restaurantId, name: 'Cantina' } })
    const garcom = await s.device('waiter', 'Ana', 'ignorada')
    expect(garcom.session.table).toBeNull()

    const view = await s.view()
    expect(view.code).toMatch(/^RST-/)
    expect(view.accesses.map((a: any) => a.name)).toEqual(['Tablet 4', 'Ana'])
    expect(view.settings).toBeNull()
    // O PIN nunca é guardado em claro.
    const stored = await db(s.env).collection('operation_accesses').findOne({ _id: new ObjectId(mesa.id) })
    expect(stored?.pinKey).toBe(pinKey(s.restaurantId, mesa.pin))
    expect(JSON.stringify(stored)).not.toContain(mesa.pin)

    const me = await call('GET', '/operation/me', mesa.auth)
    expect(me.json().payload).toMatchObject({ id: mesa.id, role: 'table' })
    // Tokens separados: o do aparelho não abre o restaurante nem a tela do dono; o do restaurante não abre o aparelho.
    expect((await call('GET', '/financial-movements', mesa.auth)).statusCode).toBe(401)
    expect((await call('GET', '/restaurants/me/operation', mesa.auth)).statusCode).toBe(401)
    expect((await call('GET', '/operation/me', s.owner)).statusCode).toBe(401)
    expect((await call('GET', '/operation/me', { env: s.env })).statusCode).toBe(401)

    // Renovar, e PIN novo: o antigo não entra mais, quem está logado continua.
    const refreshed = await call('POST', '/operation/auth/refresh', { env: s.env }, { refreshToken: mesa.refreshToken })
    expect(refreshed.statusCode).toBe(200)
    const novo = await call('POST', `/restaurants/me/operation/accesses/${mesa.id}/pin`, s.owner)
    expect(novo.statusCode).toBe(200)
    const code = view.code as string
    expect((await call('POST', '/operation/auth/login', { env: s.env }, { restaurantCode: code, pin: mesa.pin })).statusCode).toBe(401)
    expect((await call('POST', '/operation/auth/login', { env: s.env }, { restaurantCode: code, pin: novo.json().payload.pin })).statusCode).toBe(200)
    expect((await call('GET', '/operation/me', mesa.auth)).statusCode).toBe(200)

    // Revogar derruba na próxima chamada e na renovação.
    const revoked = await call('POST', `/restaurants/me/operation/accesses/${mesa.id}/revoke`, s.owner)
    expect(revoked.json().payload.accesses.map((a: any) => a.name)).toEqual(['Ana'])
    expect((await call('GET', '/operation/me', mesa.auth)).statusCode).toBe(401)
    expect((await call('POST', '/operation/auth/refresh', { env: s.env }, { refreshToken: refreshed.json().payload.refreshToken })).statusCode).toBe(401)
    expect((await call('POST', `/restaurants/me/operation/accesses/${mesa.id}/revoke`, s.owner)).statusCode).toBe(404)
    expect((await call('POST', '/operation/auth/refresh', { env: s.env }, {})).statusCode).toBe(401)
    expect((await call('POST', '/operation/auth/logout', { env: s.env }, { refreshToken: garcom.refreshToken })).statusCode).toBe(200)
    expect((await call('POST', '/operation/auth/login', { env: s.env }, { restaurantCode: 'RST-NAOEXI', pin: '123456' })).statusCode).toBe(401)
  })

  it('dez PINs errados bloqueiam o login dos aparelhos do restaurante por 15 minutos', async () => {
    const s = await setup()
    const caixa = await s.device('cashier', 'Caixa')
    const code = (await s.view()).code as string
    const wrong = caixa.pin === '000000' ? '111111' : '000000'
    for (let i = 0; i < 10; i++) {
      expect((await call('POST', '/operation/auth/login', { env: s.env }, { restaurantCode: code, pin: wrong })).statusCode).toBe(401)
    }
    const blocked = await call('POST', '/operation/auth/login', { env: s.env }, { restaurantCode: code, pin: caixa.pin })
    expect(blocked.statusCode).toBe(429)
    expect(blocked.json().message).toContain('15 minuto')
    // Quem já estava logado continua.
    expect((await call('GET', '/operation/me', caixa.auth)).statusCode).toBe(200)
  })

  it('restaurante com assinatura vencida ou banido: o aparelho não entra nem continua', async () => {
    const s = await setup()
    const cozinha = await s.device('kitchen', 'Cozinha')
    const code = (await s.view()).code as string
    await db(s.env).collection('restaurants').updateOne({ _id: new ObjectId(s.restaurantId) }, { $set: { 'subscription.endsAt': new Date(Date.now() - DAY) } })
    expect((await call('GET', '/operation/orders', cozinha.auth)).statusCode).toBe(402)
    expect((await call('POST', '/operation/auth/login', { env: s.env }, { restaurantCode: code, pin: cozinha.pin })).statusCode).toBe(402)
    await db(s.env).collection('restaurants').updateOne({ _id: new ObjectId(s.restaurantId) }, { $set: { 'subscription.endsAt': new Date(Date.now() + DAY), ban: { at: new Date() } } })
    expect((await call('GET', '/operation/orders', cozinha.auth)).statusCode).toBe(403)
  })

  it('pedido: mesa e garçom pedem, a cozinha prepara (baixa o estoque), chama e o caixa recebe (gera a venda)', async () => {
    const s = await setup()
    const mesa = await s.device('table', 'Tablet 4', '4')
    const garcom = await s.device('waiter', 'Ana')
    const cozinha = await s.device('kitchen', 'Cozinha')
    const caixa = await s.device('cashier', 'Caixa')

    // Cardápio com foto.
    await db(s.env).collection('menu_items').updateOne({ _id: new ObjectId(s.pizza) }, { $set: { photoUpdatedAt: new Date() } })
    await db(s.env).collection('menu_item_photos').insertOne({ restaurantId: s.restaurantId, menuItemId: s.pizza, photo: 'data:image/png;base64,AAA' })
    const menu = (await call('GET', '/operation/menu', mesa.auth)).json().payload
    expect(menu).toEqual([
      { id: s.pizza, name: 'Pizza', price: 45.5, category: 'Massas', hasPhoto: true },
      { id: s.suco, name: 'Suco', price: 9.9, category: 'Massas', hasPhoto: false },
    ])
    expect((await call('GET', `/operation/menu/${s.pizza}/photo`, mesa.auth)).json().payload.photo).toBe('data:image/png;base64,AAA')
    expect((await call('GET', `/operation/menu/${s.suco}/photo`, mesa.auth)).json().payload.photo).toBeNull()

    // A mesa pede para a própria mesa (o que mandar em "table" não vale).
    const p1 = await call('POST', '/operation/orders', mesa.auth, { table: '9', items: [{ menuItemId: s.pizza, qty: 2, note: ' sem cebola ' }, { menuItemId: s.suco, qty: 1 }], note: 'rápido' })
    expect(p1.statusCode, p1.body).toBe(201)
    const o1 = p1.json().payload
    expect(o1).toMatchObject({ number: 1, table: '4', status: 'received', total: 100.9, note: 'rápido', createdBy: { accessId: mesa.id, role: 'table', name: 'Tablet 4' }, paid: null })
    expect(o1.items[0]).toEqual({ menuItemId: s.pizza, name: 'Pizza', unitPrice: 45.5, qty: 2, note: 'sem cebola' })
    expect(o1.items[1].note).toBeNull()
    const p2 = await call('POST', '/operation/orders', garcom.auth, { table: ' 7 ', items: [{ menuItemId: s.suco, qty: 3 }] })
    expect(p2.json().payload).toMatchObject({ number: 2, table: '7', total: 29.7 })
    const balcao = await call('POST', '/operation/orders', caixa.auth, { items: [{ menuItemId: s.suco, qty: 1 }] })
    expect(balcao.json().payload.table).toBeNull()
    // Cozinha não faz pedido; prato inválido ou fora do cardápio é recusado.
    expect((await call('POST', '/operation/orders', cozinha.auth, { items: [{ menuItemId: s.suco, qty: 1 }] })).statusCode).toBe(403)
    expect((await call('POST', '/operation/orders', garcom.auth, { items: [{ menuItemId: 'x', qty: 1 }] })).statusCode).toBe(400)
    expect((await call('POST', '/operation/orders', garcom.auth, { items: [{ menuItemId: new ObjectId().toHexString(), qty: 1 }] })).statusCode).toBe(400)

    // A mesa vê só os seus; a cozinha vê todos.
    expect((await call('GET', '/operation/orders', mesa.auth)).json().payload.map((o: any) => o.number)).toEqual([1])
    expect((await call('GET', '/operation/orders', cozinha.auth)).json().payload.map((o: any) => o.number)).toEqual([1, 2, 3])

    // Enquanto "recebido", a mesa edita o próprio pedido; o do garçom ela não mexe.
    const ed = await call('PUT', `/operation/orders/${o1.id}/items`, mesa.auth, { items: [{ menuItemId: s.pizza, qty: 1, note: 'sem cebola' }] })
    expect(ed.json().payload.total).toBe(45.5)
    const o2 = p2.json().payload
    expect((await call('PUT', `/operation/orders/${o2.id}/items`, mesa.auth, { items: [{ menuItemId: s.suco, qty: 1 }] })).statusCode).toBe(403)
    expect((await call('PATCH', `/operation/orders/${o1.id}/status`, mesa.auth, { status: 'preparing' })).statusCode).toBe(403)

    // "Em preparo" baixa o estoque (300 g de farinha por pizza), e a mesa não edita mais.
    expect(await s.onHand()).toBe(10_000)
    const prep = await call('PATCH', `/operation/orders/${o1.id}/status`, cozinha.auth, { status: 'preparing' })
    expect(prep.json().payload.status).toBe('preparing')
    expect(await s.onHand()).toBe(9_700)
    expect((await call('PUT', `/operation/orders/${o1.id}/items`, mesa.auth, { items: [{ menuItemId: s.pizza, qty: 3 }] })).statusCode).toBe(409)
    // A cozinha edita: devolve e baixa de novo.
    await call('PUT', `/operation/orders/${o1.id}/items`, cozinha.auth, { items: [{ menuItemId: s.pizza, qty: 2 }] })
    expect(await s.onHand()).toBe(9_400)
    // Status fora de ordem: recusado.
    expect((await call('PATCH', `/operation/orders/${o1.id}/status`, cozinha.auth, { status: 'preparing' })).statusCode).toBe(409)
    expect((await call('PATCH', `/operation/orders/${o1.id}/status`, cozinha.auth, { status: 'ready' })).json().payload.status).toBe('ready')
    expect(await s.onHand()).toBe(9_400)

    // A cozinha chama o aparelho que fez o pedido.
    expect((await call('POST', `/operation/orders/${o1.id}/calls`, mesa.auth, { message: 'oi' })).statusCode).toBe(403)
    const chamada = await call('POST', `/operation/orders/${o1.id}/calls`, cozinha.auth, { message: ' Pizza saindo! ' })
    expect(chamada.statusCode).toBe(201)
    const sino = (await call('GET', '/operation/calls', mesa.auth)).json().payload
    expect(sino).toHaveLength(1)
    expect(sino[0]).toMatchObject({ message: 'Pizza saindo!', byName: 'Cozinha', orderNumber: 1, table: '4', orderId: o1.id, readAt: null })
    expect((await call('GET', '/operation/calls', garcom.auth)).json().payload).toEqual([])
    // Outro aparelho não consegue marcar a chamada da mesa como lida.
    await call('POST', `/operation/orders/${o1.id}/calls/${sino[0].id}/read`, garcom.auth)
    expect((await call('GET', '/operation/calls', mesa.auth)).json().payload).toHaveLength(1)
    await call('POST', `/operation/orders/${o1.id}/calls/${sino[0].id}/read`, mesa.auth)
    expect((await call('GET', '/operation/calls', mesa.auth)).json().payload).toEqual([])
    expect((await call('POST', '/operation/orders/x/calls/y/read', mesa.auth)).statusCode).toBe(404)

    // Pagar: a mesa nunca, o garçom não; o caixa só depois que o dono configura a conta e a categoria.
    expect((await call('POST', `/operation/orders/${o1.id}/pay`, mesa.auth, { method: 'pix' })).statusCode).toBe(403)
    expect((await call('POST', `/operation/orders/${o1.id}/pay`, garcom.auth, { method: 'pix' })).statusCode).toBe(403)
    const semConfig = await call('POST', `/operation/orders/${o1.id}/pay`, caixa.auth, { method: 'pix' })
    expect(semConfig.statusCode).toBe(409)
    expect(semConfig.json().message).toContain('Minha conta')
    expect((await call('PUT', '/restaurants/me/operation/settings', s.owner, { accountId: s.account, categoryId: s.cmv })).statusCode).toBe(400)
    expect((await call('PUT', '/restaurants/me/operation/settings', s.owner, { accountId: 'x', categoryId: s.vendas })).statusCode).toBe(400)
    const cfg = await call('PUT', '/restaurants/me/operation/settings', s.owner, { accountId: s.account, categoryId: s.vendas })
    expect(cfg.json().payload.settings).toEqual({ accountId: s.account, categoryId: s.vendas })

    const pago = await call('POST', `/operation/orders/${o1.id}/pay`, caixa.auth, { method: 'pix' })
    expect(pago.statusCode, pago.body).toBe(200)
    const paid = pago.json().payload.paid
    expect(paid).toMatchObject({ method: 'pix', byName: 'Caixa' })
    // A venda: entrada com os pratos, o valor do pedido e o `orderId`; o estoque não baixa de novo.
    const mov = await db(s.env).collection('financial_movements').findOne({ _id: new ObjectId(paid.movementId) })
    expect(mov).toMatchObject({ direction: 'in', title: 'Pedido 1 · Mesa 4', paymentMethod: 'pix', orderId: o1.id, origin: 'manual' })
    expect(Number(mov!.grossValue)).toBe(91)
    expect(mov!.items).toEqual([{ menuItemId: s.pizza, name: 'Pizza', qty: 2, unitPrice: 45.5 }])
    expect(await s.onHand()).toBe(9_400)
    // Dois cliques no pago: o segundo é recusado. Pedido pago não é cancelado nem editado.
    expect((await call('POST', `/operation/orders/${o1.id}/pay`, caixa.auth, { method: 'pix' })).statusCode).toBe(409)
    expect((await call('PATCH', `/operation/orders/${o1.id}/status`, caixa.auth, { status: 'cancelled' })).statusCode).toBe(409)
    // Editar a venda em Movimentações mantém o vínculo com o pedido e não mexe no estoque.
    const edit = await call('PATCH', `/financial-movements/${paid.movementId}`, s.owner, { title: 'Pedido 1 (mesa 4)' })
    expect(edit.statusCode, edit.body).toBe(200)
    expect((await db(s.env).collection('financial_movements').findOne({ _id: new ObjectId(paid.movementId) }))?.orderId).toBe(o1.id)
    expect(await s.onHand()).toBe(9_400)
    // Cancelar a venda em Movimentações não devolve o estoque do pedido.
    const cancelMov = await call('PATCH', `/financial-movements/${paid.movementId}/status`, s.owner, { status: 'cancelled' })
    expect(cancelMov.statusCode, cancelMov.body).toBe(200)
    expect(await s.onHand()).toBe(9_400)

    // O garçom cancela o próprio pedido enquanto "recebido"; cancelado não volta.
    expect((await call('PATCH', `/operation/orders/${o2.id}/status`, garcom.auth, { status: 'cancelled' })).json().payload.status).toBe('cancelled')
    expect((await call('PATCH', `/operation/orders/${o2.id}/status`, caixa.auth, { status: 'preparing' })).statusCode).toBe(409)
    expect((await call('PUT', `/operation/orders/${o2.id}/items`, caixa.auth, { items: [{ menuItemId: s.suco, qty: 1 }] })).statusCode).toBe(409)

    // Pedido em preparo cancelado devolve o estoque; voltar para "recebido" também.
    const p4 = (await call('POST', '/operation/orders', garcom.auth, { table: '2', items: [{ menuItemId: s.pizza, qty: 1 }] })).json().payload
    await call('PATCH', `/operation/orders/${p4.id}/status`, cozinha.auth, { status: 'preparing' })
    expect(await s.onHand()).toBe(9_100)
    await call('PATCH', `/operation/orders/${p4.id}/status`, cozinha.auth, { status: 'received' })
    expect(await s.onHand()).toBe(9_400)
    await call('PATCH', `/operation/orders/${p4.id}/status`, cozinha.auth, { status: 'preparing' })
    await call('PATCH', `/operation/orders/${p4.id}/status`, caixa.auth, { status: 'cancelled' })
    expect(await s.onHand()).toBe(9_400)
    expect((await call('PATCH', `/operation/orders/${new ObjectId().toHexString()}/status`, caixa.auth, { status: 'cancelled' })).statusCode).toBe(404)
    expect((await call('PATCH', '/operation/orders/x/status', caixa.auth, { status: 'cancelled' })).statusCode).toBe(404)

    // Balcão (sem mesa) pago em dinheiro.
    const b = balcao.json().payload
    const pb = await call('POST', `/operation/orders/${b.id}/pay`, caixa.auth, { method: 'cash' })
    const movB = await db(s.env).collection('financial_movements').findOne({ _id: new ObjectId(pb.json().payload.paid.movementId) })
    expect(movB).toMatchObject({ title: 'Pedido 3', paymentMethod: 'cash' })
  })

  it('número do pedido recomeça a cada dia e a lista traz os abertos de ontem', async () => {
    const s = await setup()
    const garcom = await s.device('waiter', 'Ana')
    const ontem = new Date(Date.now() - 20 * 60 * 60 * 1000)
    const base = { restaurantId: s.restaurantId, table: '1', items: [], total: 0, note: null, createdBy: { accessId: garcom.id, role: 'waiter', name: 'Ana' }, calls: [], createdAt: ontem, updatedAt: ontem }
    await db(s.env).collection('orders').insertMany([
      { ...base, day: '2000-01-01', number: 7, status: 'received', paid: null },
      { ...base, day: '2000-01-01', number: 8, status: 'cancelled', paid: null },
    ])
    const novo = await call('POST', '/operation/orders', garcom.auth, { items: [{ menuItemId: s.suco, qty: 1 }] })
    expect(novo.json().payload.number).toBe(1)
    expect((await call('GET', '/operation/orders', garcom.auth)).json().payload.map((o: any) => o.number)).toEqual([7, 1])
  })

  it('limites e conversão', async () => {
    const s = await setup()
    await db(s.env).collection('operation_accesses').insertMany(
      Array.from({ length: 60 }, (_, i) => ({ restaurantId: s.restaurantId, role: 'waiter', name: `G${i}`, table: null, active: true, createdAt: new Date(), pinKey: `k${i}` })),
    )
    expect((await call('POST', '/restaurants/me/operation/accesses', s.owner, { role: 'waiter', name: 'Mais um' })).statusCode).toBe(409)
    expect((await call('POST', '/restaurants/me/operation/accesses/x/pin', s.owner)).statusCode).toBe(404)
    expect(toOrder({ _id: 'a', number: 1, day: 'd', status: 'received', total: 0, createdBy: {}, createdAt: 1, updatedAt: 1 })).toMatchObject({ table: null, items: [], note: null, paid: null, calls: [] })
  })
})
