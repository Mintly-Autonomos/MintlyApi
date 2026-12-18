import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { createHmac } from 'crypto'
import { MongoMemoryReplSet } from 'mongodb-memory-server'
import { FastifyInstance } from 'fastify'
import { ObjectId } from 'mongodb'
import { mongoConnection } from '../../infrastructure/db/mongodb'
import { ensureAllIndexes } from '../../infrastructure/db/indices'
import { buildServer } from '../../infrastructure/server/build-server'
import { setEmailService } from '../../infrastructure/email/email-service'
import { decryptToken } from './operation-mercadopago'

let envCounter = 0
const freshEnv = () => `int_mp_mesa_${++envCounter}`
const DAY = 86_400_000
const TOKEN_KEY = Buffer.alloc(32, 7).toString('base64')
const MP_ENV = {
  MP_OAUTH_CLIENT_ID: '123456',
  MP_OAUTH_CLIENT_SECRET: 'segredo-do-app',
  MP_OAUTH_REDIRECT_URI: 'http://localhost:4200/mercado-pago/retorno',
  MP_TOKEN_KEY: TOKEN_KEY,
  API_URL: 'https://api.mintly.test',
  FRONTEND_URL: 'https://app.mintly.test',
  // A credencial da assinatura do Mintly: nunca pode aparecer num pagamento de pedido.
  MP_ACCESS_TOKEN: 'MINTLY-ASSINATURA',
}

type H = Record<string, string>
interface FetchCall { url: string, method: string, headers: Record<string, string>, body: any }

describe('Pagamento na mesa pelo Mercado Pago do restaurante (integração, fase 2 parte 8b)', () => {
  let replset: MongoMemoryReplSet
  let app: FastifyInstance
  const calls: FetchCall[] = []
  const payments: Record<string, Record<string, unknown>> = {}

  const reply = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
  const fakeFetch = async (input: unknown, init: any = {}) => {
    const url = String(input)
    const body = init.body ? JSON.parse(String(init.body)) : null
    calls.push({ url, method: init.method ?? 'GET', headers: init.headers ?? {}, body })
    if (url.endsWith('/oauth/token')) {
      if (body.code === 'RECUSADO') return reply(400, { error: 'invalid_grant' })
      const refreshed = body.grant_type === 'refresh_token'
      return reply(200, { access_token: refreshed ? 'APP_USR-RESTAURANTE-2' : 'APP_USR-RESTAURANTE', refresh_token: 'TG-REFRESH', expires_in: 15_552_000, user_id: 777, live_mode: false })
    }
    if (url.endsWith('/checkout/preferences')) return reply(201, { id: `pref-${calls.length}`, init_point: 'https://mp.test/live', sandbox_init_point: 'https://mp.test/sandbox' })
    const m = url.match(/\/v1\/payments\/(.+)$/)
    if (m) return payments[m[1]] ? reply(200, payments[m[1]]) : reply(404, {})
    return reply(500, {})
  }

  beforeAll(async () => {
    replset = await MongoMemoryReplSet.create({ replSet: { count: 1 } })
    process.env.MONGODB_URI = replset.getUri()
    await mongoConnection.connect()
    setEmailService({ sendPasswordRecovery: async () => {}, sendMemberInvite: async () => {} })
    app = await buildServer()
    await app.ready()
    vi.stubGlobal('fetch', fakeFetch)
  })

  afterEach(() => {
    for (const k of [...Object.keys(MP_ENV), 'MP_ORDERS_WEBHOOK_SECRET']) delete process.env[k]
  })

  afterAll(async () => {
    vi.unstubAllGlobals()
    await app.close()
    await mongoConnection.disconnect()
    await replset.stop()
  })

  const db = (env: string) => mongoConnection.getDatabase(env)
  const call = (method: 'GET' | 'POST' | 'PATCH' | 'PUT', url: string, headers: H, payload?: unknown) =>
    app.inject({ method, url, headers, payload: payload as any })
  const withMp = () => Object.assign(process.env, MP_ENV)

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
    const pizza = (await call('POST', '/menu-items', owner, { name: 'Pizza', price: 45.5, category: 'Massas' })).json().payload._id as string
    const suco = (await call('POST', '/menu-items', owner, { name: 'Suco', price: 9.9, category: 'Bebidas' })).json().payload._id as string
    const view = async () => (await call('GET', '/restaurants/me/operation', owner)).json().payload
    const device = async (role: string, name: string, table?: string) => {
      const r = await call('POST', '/restaurants/me/operation/accesses', owner, { role, name, ...(table ? { table } : {}) })
      expect(r.statusCode, r.body).toBe(201)
      const { access, pin } = r.json().payload
      const login = await call('POST', '/operation/auth/login', { env }, { restaurantCode: (await view()).code, pin })
      expect(login.statusCode, login.body).toBe(200)
      return { id: access.id as string, auth: { env, authorization: `Bearer ${login.json().payload.accessToken}` } }
    }
    const settings = () => call('PUT', '/restaurants/me/operation/settings', owner, { accountId: String(account!._id), categoryId: String(vendas.insertedId) })
    const order = async (auth: H, items: Array<{ menuItemId: string, qty: number }>) => {
      const r = await call('POST', '/operation/orders', auth, { items })
      expect(r.statusCode, r.body).toBe(201)
      return r.json().payload as { id: string, number: number, total: number }
    }
    const mp = async () => (await call('GET', '/restaurants/me/operation/mercadopago', owner)).json().payload
    const connect = async () => {
      const url = new URL((await call('POST', '/restaurants/me/operation/mercadopago/connect-url', owner)).json().payload.url)
      const state = url.searchParams.get('state')!
      const r = await call('POST', '/restaurants/me/operation/mercadopago/connect', owner, { code: 'TG-CODE', state })
      expect(r.statusCode, r.body).toBe(200)
      return { url, state }
    }
    return { env, owner, restaurantId, pizza, suco, device, settings, order, mp, connect }
  }

  const webhook = (env: string, restaurantId: string, id: string, headers: H = {}, type = 'payment') =>
    call('POST', `/webhooks/mercadopago/orders?env=${env}&r=${restaurantId}&data.id=${id}&type=${type}`, headers, { type, data: { id } })

  it('o dono conecta a conta do Mercado Pago (OAuth) e o token fica criptografado na API', async () => {
    const s = await setup()
    // Sem as credenciais do aplicativo: indisponível, nada quebra.
    expect(await s.mp()).toEqual({ available: false, connected: false, mpUserId: null, connectedAt: null, liveMode: null })
    expect((await call('POST', '/restaurants/me/operation/mercadopago/connect-url', s.owner)).statusCode).toBe(409)

    withMp()
    expect(await s.mp()).toMatchObject({ available: true, connected: false })
    // Só o dono, com JWT: sem token 401; o aparelho não abre a tela do dono.
    expect((await call('GET', '/restaurants/me/operation/mercadopago', { env: s.env })).statusCode).toBe(401)
    const caixa = await s.device('cashier', 'Caixa')
    expect((await call('POST', '/restaurants/me/operation/mercadopago/connect-url', caixa.auth)).statusCode).toBe(401)

    const { url, state } = await s.connect()
    expect(url.origin + url.pathname).toBe('https://auth.mercadopago.com/authorization')
    expect(Object.fromEntries(url.searchParams)).toMatchObject({ client_id: '123456', response_type: 'code', platform_id: 'mp', redirect_uri: MP_ENV.MP_OAUTH_REDIRECT_URI })
    const exchange = calls.filter((c) => c.url.endsWith('/oauth/token')).at(-1)!
    expect(exchange.body).toEqual({ client_id: '123456', client_secret: 'segredo-do-app', grant_type: 'authorization_code', code: 'TG-CODE', redirect_uri: MP_ENV.MP_OAUTH_REDIRECT_URI })

    const view = await s.mp()
    expect(view).toMatchObject({ available: true, connected: true, mpUserId: '777', liveMode: false })
    expect(JSON.stringify(view)).not.toContain('APP_USR')
    const stored = await db(s.env).collection('mp_connections').findOne({ restaurantId: s.restaurantId })
    expect(JSON.stringify(stored)).not.toContain('APP_USR-RESTAURANTE')
    expect(decryptToken(Buffer.from(TOKEN_KEY, 'base64'), stored!.accessTokenEnc)).toBe('APP_USR-RESTAURANTE')

    // O mesmo pedido de conexão não vale duas vezes; código ou pedido inventado, nem uma.
    expect((await call('POST', '/restaurants/me/operation/mercadopago/connect', s.owner, { code: 'TG-CODE', state })).statusCode).toBe(400)
    expect((await call('POST', '/restaurants/me/operation/mercadopago/connect', s.owner, { code: 'TG-CODE', state: 'inventado' })).statusCode).toBe(400)
    expect((await call('POST', '/restaurants/me/operation/mercadopago/connect', s.owner, { code: '', state: 'x' })).statusCode).toBe(400)
    const novo = new URL((await call('POST', '/restaurants/me/operation/mercadopago/connect-url', s.owner)).json().payload.url).searchParams.get('state')
    expect((await call('POST', '/restaurants/me/operation/mercadopago/connect', s.owner, { code: 'RECUSADO', state: novo })).statusCode).toBe(400)
    // Pedido de conexão de outro restaurante não serve aqui.
    const outro = await setup()
    const deOutro = new URL((await call('POST', '/restaurants/me/operation/mercadopago/connect-url', outro.owner)).json().payload.url).searchParams.get('state')
    expect((await call('POST', '/restaurants/me/operation/mercadopago/connect', s.owner, { code: 'TG-CODE', state: deOutro })).statusCode).toBe(400)

    const off = await call('POST', '/restaurants/me/operation/mercadopago/disconnect', s.owner)
    expect(off.json().payload).toMatchObject({ connected: false, mpUserId: null })
    expect(await db(s.env).collection('mp_connections').countDocuments({ restaurantId: s.restaurantId })).toBe(0)
  })

  it('a mesa paga pelo Mercado Pago: o link usa o token do restaurante e só o aviso confirmado vira venda', async () => {
    withMp()
    const s = await setup()
    const mesa = await s.device('table', 'Tablet 4', '4')
    const outraMesa = await s.device('table', 'Tablet 5', '5')
    const cozinha = await s.device('kitchen', 'Cozinha')
    const garcom = await s.device('waiter', 'Ana')
    const pedido = await s.order(mesa.auth, [{ menuItemId: s.pizza, qty: 2 }, { menuItemId: s.suco, qty: 1 }])
    const checkout = (auth: H, id = pedido.id) => call('POST', `/operation/orders/${id}/checkout`, auth)

    // Sem conta conectada e sem conta/categoria das vendas: recusado com o caminho do conserto.
    expect((await checkout(mesa.auth)).statusCode).toBe(409)
    expect((await s.settings()).statusCode).toBe(200)
    const semConta = await checkout(mesa.auth)
    expect(semConta.statusCode).toBe(409)
    expect(semConta.json().message).toContain('Mercado Pago')
    await s.connect()

    // A cozinha não gera link; a mesa só paga o próprio pedido; a mesa nunca marca como pago.
    expect((await checkout(cozinha.auth)).statusCode).toBe(403)
    expect((await checkout(outraMesa.auth)).statusCode).toBe(403)
    expect((await call('POST', `/operation/orders/${pedido.id}/pay`, mesa.auth, { method: 'pix' })).statusCode).toBe(403)
    expect((await call('POST', `/operation/orders/${pedido.id}/pay`, mesa.auth, { method: 'mercadopago' })).statusCode).toBe(400)
    expect((await checkout(mesa.auth, new ObjectId().toHexString())).statusCode).toBe(404)

    const before = calls.length
    const link = await checkout(mesa.auth)
    expect(link.statusCode, link.body).toBe(200)
    expect(link.json().payload).toEqual({ checkoutUrl: 'https://mp.test/sandbox' })
    const pref = calls.slice(before).find((c) => c.url.endsWith('/checkout/preferences'))!
    expect(pref.headers.Authorization).toBe('Bearer APP_USR-RESTAURANTE')
    expect(JSON.stringify(calls)).not.toContain('MINTLY-ASSINATURA')
    expect(pref.body.items).toEqual([
      { id: s.pizza, title: 'Pizza', quantity: 2, currency_id: 'BRL', unit_price: 45.5 },
      { id: s.suco, title: 'Suco', quantity: 1, currency_id: 'BRL', unit_price: 9.9 },
    ])
    expect(pref.body.notification_url).toBe(`https://api.mintly.test/webhooks/mercadopago/orders?env=${s.env}&r=${s.restaurantId}`)
    expect(pref.body.back_urls.success).toBe('https://app.mintly.test/pedidos')
    expect(pref.body.payment_methods).toEqual({ excluded_payment_types: [{ id: 'ticket' }, { id: 'atm' }], installments: 1 })
    // Clicar de novo reaproveita o link (sem outra preferência); o garçom também pode gerar.
    const prefs = () => calls.filter((c) => c.url.endsWith('/checkout/preferences')).length
    const n = prefs()
    expect((await checkout(garcom.auth)).json().payload.checkoutUrl).toBe('https://mp.test/sandbox')
    expect(prefs()).toBe(n)
    const ref = pref.body.external_reference as string

    // Avisos que não valem nada: 200 sem mudar o pedido.
    payments['900'] = { id: 900, status: 'pending', transaction_amount: 100.9, currency_id: 'BRL', external_reference: ref, payment_type_id: 'bank_transfer' }
    expect((await webhook(s.env, s.restaurantId, '900')).json()).toEqual({ received: true, result: 'pending' })
    expect((await webhook(s.env, s.restaurantId, '900', {}, 'merchant_order')).json().result).toBe('ignored')
    payments['901'] = { id: 901, status: 'approved', transaction_amount: 100.9, currency_id: 'BRL', external_reference: new ObjectId().toHexString() }
    expect((await webhook(s.env, s.restaurantId, '901')).json().result).toBe('ignored')
    payments['902'] = { id: 902, status: 'approved', transaction_amount: 1, currency_id: 'BRL', external_reference: ref }
    expect((await webhook(s.env, s.restaurantId, '902')).json().result).toBe('amount_mismatch')
    const outro = await setup()
    expect((await webhook(s.env, outro.restaurantId, '900')).json().result).toBe('not_connected')
    expect((await call('POST', `/webhooks/mercadopago/orders?r=${s.restaurantId}&data.id=900&type=payment`, {}, {})).statusCode).toBe(400)
    // Erro ao consultar o Mercado Pago: 500, para ele tentar de novo.
    expect((await webhook(s.env, s.restaurantId, '404')).statusCode).toBe(500)
    let atual = (await call('GET', '/operation/orders', mesa.auth)).json().payload[0]
    expect(atual.paid).toBeNull()

    // Aprovado e conferido: pago na mesa, com comprovante, e a venda entra nas Movimentações.
    payments['555'] = { id: 555, status: 'approved', transaction_amount: 100.9, currency_id: 'BRL', external_reference: ref, payment_type_id: 'bank_transfer' }
    const ok = await webhook(s.env, s.restaurantId, '555')
    expect(ok.statusCode, ok.body).toBe(200)
    expect(ok.json().result).toBe('approved')
    const paymentCalls = calls.filter((c) => c.url.includes('/v1/payments/'))
    expect(paymentCalls.every((c) => c.headers.Authorization === 'Bearer APP_USR-RESTAURANTE')).toBe(true)
    atual = (await call('GET', '/operation/orders', mesa.auth)).json().payload[0]
    expect(atual.paid).toMatchObject({ method: 'mercadopago', byName: 'Mercado Pago', receipt: '555' })
    const mov = await db(s.env).collection('financial_movements').findOne({ _id: new ObjectId(atual.paid.movementId) })
    expect(mov).toMatchObject({ direction: 'in', title: `Pedido ${pedido.number} · Mesa 4`, paymentMethod: 'pix', orderId: pedido.id })
    expect(Number(mov!.grossValue)).toBe(100.9)
    // Aviso repetido: nada muda, uma venda só. Pedido pago não gera outro link.
    expect((await webhook(s.env, s.restaurantId, '555')).json().result).toBe('already_paid')
    expect(await db(s.env).collection('financial_movements').countDocuments({ orderId: pedido.id })).toBe(1)
    expect((await checkout(mesa.auth)).statusCode).toBe(409)

    // Pago no caixa e também pelo Mercado Pago: não gera outra venda e fica registrado para o dono devolver.
    const caixa = await s.device('cashier', 'Caixa')
    const p2 = await s.order(garcom.auth, [{ menuItemId: s.suco, qty: 2 }])
    const ref2 = (await call('POST', `/operation/orders/${p2.id}/checkout`, garcom.auth)).statusCode === 200
      ? String(calls.filter((c) => c.url.endsWith('/checkout/preferences')).at(-1)!.body.external_reference)
      : ''
    expect((await call('POST', `/operation/orders/${p2.id}/pay`, caixa.auth, { method: 'cash' })).statusCode).toBe(200)
    payments['556'] = { id: 556, status: 'approved', transaction_amount: 19.8, currency_id: 'BRL', external_reference: ref2, payment_type_id: 'credit_card' }
    expect((await webhook(s.env, s.restaurantId, '556')).json().result).toBe('paid_twice')
    expect(await db(s.env).collection('financial_movements').countDocuments({ orderId: p2.id })).toBe(1)
    expect(await db(s.env).collection('order_payments').findOne({ mpPaymentId: '556' })).toMatchObject({ status: 'needs_review', problem: 'paid_twice' })

    // Pedido cancelado depois do link: o pagamento aprovado também fica para revisão.
    const p3 = await s.order(garcom.auth, [{ menuItemId: s.suco, qty: 1 }])
    expect((await call('POST', `/operation/orders/${p3.id}/checkout`, garcom.auth)).statusCode).toBe(200)
    const ref3 = String(calls.filter((c) => c.url.endsWith('/checkout/preferences')).at(-1)!.body.external_reference)
    expect((await call('PATCH', `/operation/orders/${p3.id}/status`, caixa.auth, { status: 'cancelled' })).statusCode).toBe(200)
    expect((await call('POST', `/operation/orders/${p3.id}/checkout`, garcom.auth)).statusCode).toBe(409)
    payments['557'] = { id: 557, status: 'approved', transaction_amount: 9.9, currency_id: 'BRL', external_reference: ref3, payment_type_id: 'account_money' }
    expect((await webhook(s.env, s.restaurantId, '557')).json().result).toBe('order_cancelled')

    // Token perto de vencer: renova antes de usar, e o novo fica guardado criptografado.
    await db(s.env).collection('mp_connections').updateOne({ restaurantId: s.restaurantId }, { $set: { expiresAt: new Date(Date.now() + DAY) } })
    const p4 = await s.order(garcom.auth, [{ menuItemId: s.pizza, qty: 1 }])
    expect((await call('POST', `/operation/orders/${p4.id}/checkout`, garcom.auth)).statusCode).toBe(200)
    expect(calls.filter((c) => c.url.endsWith('/oauth/token')).at(-1)!.body).toMatchObject({ grant_type: 'refresh_token', refresh_token: 'TG-REFRESH', client_secret: 'segredo-do-app' })
    expect(calls.filter((c) => c.url.endsWith('/checkout/preferences')).at(-1)!.headers.Authorization).toBe('Bearer APP_USR-RESTAURANTE-2')

    // Com o segredo do aplicativo configurado, aviso sem assinatura válida é recusado.
    process.env.MP_ORDERS_WEBHOOK_SECRET = 'segredo-aviso'
    expect((await webhook(s.env, s.restaurantId, '555')).statusCode).toBe(401)
    const ts = '1700000000'
    const v1 = createHmac('sha256', 'segredo-aviso').update(`id:555;request-id:req-1;ts:${ts};`).digest('hex')
    expect((await webhook(s.env, s.restaurantId, '555', { 'x-signature': `ts=${ts},v1=${v1}`, 'x-request-id': 'req-1' })).json().result).toBe('already_paid')

    // Desconectou: não gera mais link; sem credenciais na API, o aviso é ignorado.
    await call('POST', '/restaurants/me/operation/mercadopago/disconnect', s.owner)
    const p5 = await s.order(garcom.auth, [{ menuItemId: s.suco, qty: 1 }])
    expect((await call('POST', `/operation/orders/${p5.id}/checkout`, garcom.auth)).statusCode).toBe(409)
    for (const k of Object.keys(MP_ENV)) delete process.env[k]
    expect((await webhook(s.env, s.restaurantId, '555')).json().result).toBe('unavailable')
  })
})
