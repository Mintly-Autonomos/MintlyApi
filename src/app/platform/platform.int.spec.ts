import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { MongoMemoryReplSet } from 'mongodb-memory-server'
import { FastifyInstance } from 'fastify'
import { ObjectId } from 'mongodb'
import { mongoConnection } from '../../infrastructure/db/mongodb'
import { ensureAllIndexes } from '../../infrastructure/db/indices'
import { buildServer } from '../../infrastructure/server/build-server'
import { setEmailService } from '../../infrastructure/email/email-service'
import { hashPassword } from '../auth/password-hash'
import { MAX_LOGIN_ATTEMPTS } from '../auth/login-lockout-config'
import { announcements } from './platform-routes'
import { PlatformRestaurantsService, isRestaurantBanned } from './platform-restaurants'
import type { PaymentProvider } from '../subscription/payment-provider'

// O banimento passa pelo portão de assinatura de verdade (os outros testes de integração o substituem).
vi.unmock('../../core/hooks/require-active-subscription')

let envCounter = 0
const freshEnv = () => `int_painel_${++envCounter}`
const enviados: Array<{ to: string, title: string }> = []

describe('Painel do administrador (integração, fase 2 parte 6)', () => {
  let replset: MongoMemoryReplSet
  let app: FastifyInstance

  beforeAll(async () => {
    replset = await MongoMemoryReplSet.create({ replSet: { count: 1 } })
    process.env.MONGODB_URI = replset.getUri()
    await mongoConnection.connect()
    setEmailService({
      sendPasswordRecovery: async () => {},
      sendMemberInvite: async () => {},
      sendAnnouncement: async (to: string, title: string) => {
        if (to.startsWith('falha')) throw new Error('smtp')
        enviados.push({ to, title })
      },
    })
    app = await buildServer()
    await app.ready()
  })

  afterAll(async () => {
    await app.close()
    await mongoConnection.disconnect()
    await replset.stop()
  })

  const db = (env: string) => mongoConnection.getDatabase(env)
  const call = (method: 'GET' | 'POST' | 'PATCH', url: string, headers: Record<string, string>, payload?: unknown) =>
    app.inject({ method, url, headers, payload: payload as any })

  async function restaurante (env: string, nome: string, email = `${nome.toLowerCase().replace(/\W/g, '')}_${env}@teste.com`, assinatura = true) {
    await ensureAllIndexes(env)
    const res = await app.inject({
      method: 'POST',
      url: '/auth/signup',
      headers: { env },
      payload: { person: { name: `Dono ${nome}`, phone: '11966666666' }, password: 'Senha123', restaurantName: nome, termsAccepted: true, email },
    })
    expect(res.statusCode, res.body).toBe(201)
    const { accessToken, refreshToken, user } = res.json().payload
    if (assinatura) {
      await db(env).collection('restaurants').updateOne({ _id: new ObjectId(user.restaurantId) }, { $set: { 'subscription.endsAt': new Date(Date.now() + 30 * 86_400_000) } })
    }
    return { auth: { env, authorization: `Bearer ${accessToken}` }, refreshToken, restaurantId: user.restaurantId as string, userId: user._id as string, email, nome }
  }

  async function admin (env: string, status = 'active') {
    await ensureAllIndexes(env)
    const email = `admin_${env}@mintly.test`
    await db(env).collection('platform_users').insertOne({ name: 'Nathan', email, passwordHash: hashPassword('PainelSeguro#1'), role: 'platformAdmin', status, createdAt: new Date() })
    const res = await call('POST', '/platform/auth/login', { env }, { email, password: 'PainelSeguro#1' })
    return { res, email, auth: { env, authorization: `Bearer ${res.json().payload?.accessToken}` }, refreshToken: res.json().payload?.refreshToken as string }
  }

  it('login do painel separado do login dos restaurantes', async () => {
    const env = freshEnv()
    const r = await restaurante(env, 'Cantina A')
    const a = await admin(env)
    expect(a.res.statusCode).toBe(200)
    expect(a.res.json().payload.user).toMatchObject({ name: 'Nathan', role: 'platformAdmin' })
    expect((await call('GET', '/platform/me', a.auth)).statusCode).toBe(200)
    // Token do painel não abre rota de restaurante, e o do restaurante não abre o painel.
    expect((await call('GET', '/stock/items', a.auth)).statusCode).toBe(401)
    expect((await call('GET', '/users/me', a.auth)).statusCode).toBe(401)
    expect((await call('GET', '/platform/restaurants', r.auth)).statusCode).toBe(401)
    expect((await call('GET', '/platform/restaurants', { env })).statusCode).toBe(401)
    // Renovação: cada um só no seu.
    expect((await call('POST', '/platform/auth/refresh', { env }, { refreshToken: a.refreshToken })).statusCode).toBe(200)
    expect((await call('POST', '/platform/auth/refresh', { env }, { refreshToken: r.refreshToken })).statusCode).toBe(401)
    expect((await call('POST', '/platform/auth/login', { env }, { email: a.email, password: 'errada' })).statusCode).toBe(401)
    expect((await call('POST', '/platform/auth/login', { env }, { email: 'ninguem@x.com', password: 'x' })).statusCode).toBe(401)
    // Conta desativada perde o acesso na hora.
    await db(env).collection('platform_users').updateOne({ email: a.email }, { $set: { status: 'inactive' } })
    expect((await call('GET', '/platform/me', a.auth)).statusCode).toBe(401)
    expect((await call('POST', '/platform/auth/login', { env }, { email: a.email, password: 'PainelSeguro#1' })).statusCode).toBe(403)
    expect((await call('POST', '/platform/auth/logout', { env }, { refreshToken: a.refreshToken })).statusCode).toBe(200)
  })

  it('login do painel bloqueia depois de muitas tentativas e registra no log', async () => {
    const env = freshEnv()
    const a = await admin(env)
    for (let i = 0; i < MAX_LOGIN_ATTEMPTS; i++) {
      expect((await call('POST', '/platform/auth/login', { env }, { email: a.email, password: 'errada' })).statusCode).toBe(401)
    }
    expect((await call('POST', '/platform/auth/login', { env }, { email: a.email, password: 'PainelSeguro#1' })).statusCode).toBe(429)
    const logs = (await call('GET', '/platform/logs?kind=loginBlocked', a.auth)).json().payload
    expect(logs.items.length).toBeGreaterThanOrEqual(2)
    expect(logs.items[0].details.panel).toBe('admin')
  })

  it('restaurantes: lista, busca, filtro e detalhe com histórico', async () => {
    const env = freshEnv()
    const r1 = await restaurante(env, 'Cantina Bela')
    await restaurante(env, 'Pizzaria Sol')
    const a = await admin(env)
    await db(env).collection('payments').insertOne({
      restaurantId: r1.restaurantId, provider: 'mock', tier: 'basic', months: 3, amountCents: 45000, status: 'approved', createdAt: new Date(), updatedAt: new Date(),
    })
    const todos = (await call('GET', '/platform/restaurants', a.auth)).json().payload
    expect(todos.total).toBe(2)
    expect(todos.items.map((i: any) => i.name)).toEqual(['Pizzaria Sol', 'Cantina Bela'])
    const porEmail = (await call('GET', `/platform/restaurants?search=${encodeURIComponent('cantinabela_')}`, a.auth)).json().payload
    expect(porEmail.items.map((i: any) => i.name)).toEqual(['Cantina Bela'])
    expect(porEmail.items[0]).toMatchObject({ owner: { name: 'Dono Cantina Bela', email: r1.email }, emails: [r1.email], ban: null })
    const porNome = (await call('GET', '/platform/restaurants?search=pizz', a.auth)).json().payload
    expect(porNome.items.map((i: any) => i.name)).toEqual(['Pizzaria Sol'])
    expect((await call('GET', '/platform/restaurants?status=banned', a.auth)).json().payload.total).toBe(0)

    const det = (await call('GET', `/platform/restaurants/${r1.restaurantId}`, a.auth)).json().payload
    expect(det.members).toEqual([expect.objectContaining({ name: 'Dono Cantina Bela', role: 'owner', status: 'active' })])
    expect(det.history.map((h: any) => h.kind)).toEqual(expect.arrayContaining(['created', 'payment']))
    expect(det.history.find((h: any) => h.kind === 'payment').text.replace(/\s/g, ' ')).toBe('Pagamento aprovado: Basic, 3 meses, R$ 450,00')
    expect((await call('GET', `/platform/restaurants/${new ObjectId()}`, a.auth)).statusCode).toBe(404)
  })

  it('banir: bloqueia login, chamadas e renovação; desbanir libera', async () => {
    const env = freshEnv()
    const r = await restaurante(env, 'Cantina Ban')
    const a = await admin(env)
    await db(env).collection('restaurants').updateOne(
      { _id: new ObjectId(r.restaurantId) },
      { $set: { 'subscription.recurring': { preapprovalId: 'pre-1', status: 'authorized', months: 1, tier: 'basic' } } },
    )
    expect((await call('POST', `/platform/restaurants/${r.restaurantId}/ban`, a.auth, { reason: 'abc' })).statusCode).toBe(400)
    const ban = await call('POST', `/platform/restaurants/${r.restaurantId}/ban`, a.auth, { reason: '  Chargeback   repetido ' })
    expect(ban.statusCode, ban.body).toBe(200)
    expect(ban.json().payload).toMatchObject({ renewalCancelled: true, restaurant: { ban: { reason: 'Chargeback repetido', byName: 'Nathan' } } })
    const doc = await db(env).collection('restaurants').findOne({ _id: new ObjectId(r.restaurantId) })
    expect(doc?.subscription?.recurring?.status).toBe('cancelled')

    // O token que já existia para de funcionar (com e sem o portão de assinatura), o login e a renovação também.
    const proibido = await call('GET', '/stock/items', r.auth)
    expect(proibido.statusCode).toBe(403)
    expect(proibido.json().message).toContain('suspenso pelo Mintly')
    expect((await call('GET', '/users/me', r.auth)).statusCode).toBe(403)
    expect((await call('GET', '/notifications', r.auth)).statusCode).toBe(403)
    expect((await call('POST', '/auth/login', { env }, { email: r.email, password: 'Senha123' })).statusCode).toBe(403)
    expect((await call('POST', '/auth/refresh', { env }, { refreshToken: r.refreshToken })).statusCode).toBe(401)
    expect((await call('POST', `/platform/restaurants/${r.restaurantId}/ban`, a.auth, { reason: 'De novo, outra vez' })).statusCode).toBe(409)
    expect((await call('GET', '/platform/restaurants?status=banned', a.auth)).json().payload.total).toBe(1)
    const logs = (await call('GET', '/platform/logs?kind=loginBlocked', a.auth)).json().payload
    expect(logs.items[0]).toMatchObject({ message: 'Login de restaurante banido', restaurantId: r.restaurantId })

    expect((await call('POST', `/platform/restaurants/${r.restaurantId}/unban`, a.auth)).statusCode).toBe(200)
    expect((await call('POST', `/platform/restaurants/${r.restaurantId}/unban`, a.auth)).statusCode).toBe(409)
    expect((await call('POST', '/auth/login', { env }, { email: r.email, password: 'Senha123' })).statusCode).toBe(200)
    const hist = (await call('GET', `/platform/restaurants/${r.restaurantId}`, a.auth)).json().payload.history
    expect(hist.map((h: any) => h.kind)).toEqual(expect.arrayContaining(['ban', 'unban', 'renewalCancelled']))
    expect(hist.find((h: any) => h.kind === 'ban')).toMatchObject({ text: 'Banido. Motivo: Chargeback repetido', actorName: 'Nathan' })
  })

  it('trocar o dono por um funcionário ativo; o dono antigo vira Gerente', async () => {
    const env = freshEnv()
    const r = await restaurante(env, 'Cantina Dono')
    const a = await admin(env)
    const { insertedId } = await db(env).collection('users').insertOne({
      email: `bia_${env}@teste.com`,
      role: 'member',
      memberProfile: 'operations',
      status: 'active',
      restaurantId: r.restaurantId,
      person: { _id: new ObjectId(), name: 'Bia' },
      passwordHash: hashPassword('Senha123'),
      audit: { createdAt: new Date(), updatedAt: new Date() },
    })
    const url = `/platform/restaurants/${r.restaurantId}/owner`
    expect((await call('POST', url, a.auth, { userId: r.userId })).statusCode).toBe(409)
    expect((await call('POST', url, a.auth, { userId: String(new ObjectId()) })).statusCode).toBe(400)
    const troca = await call('POST', url, a.auth, { userId: String(insertedId) })
    expect(troca.statusCode, troca.body).toBe(200)
    expect(troca.json().payload.restaurant.owner).toMatchObject({ name: 'Bia' })
    const antigo = await db(env).collection('users').findOne({ _id: new ObjectId(r.userId) })
    const novo = await db(env).collection('users').findOne({ _id: insertedId })
    expect(antigo).toMatchObject({ role: 'member', memberProfile: 'manager' })
    expect(novo?.role).toBe('owner')
    expect(novo?.memberProfile).toBeUndefined()
    expect(troca.json().payload.history[0]).toMatchObject({ kind: 'ownerChange', text: 'Dono trocado: Dono Cantina Dono → Bia' })
  })

  it('comunicados: e-mail para os donos (menos banidos) e sininho com lido', async () => {
    const env = freshEnv()
    const r1 = await restaurante(env, 'Cantina Um')
    const r2 = await restaurante(env, 'Cantina Dois', `falha_${env}@teste.com`)
    const r3 = await restaurante(env, 'Cantina Tres')
    const a = await admin(env)
    await call('POST', `/platform/restaurants/${r3.restaurantId}/ban`, a.auth, { reason: 'Teste de banimento' })
    expect((await call('POST', '/platform/announcements', a.auth, { title: 'Novidade', body: 'Chegou o estoque!', email: false, bell: false })).statusCode).toBe(400)
    const cria = await call('POST', '/platform/announcements', a.auth, { title: 'Novidade', body: 'Chegou o estoque no Mintly!', email: true, bell: true })
    expect(cria.statusCode, cria.body).toBe(201)
    expect(cria.json().payload.email).toMatchObject({ status: 'sending', recipients: 2 })
    await announcements.delivery
    const lista = (await call('GET', '/platform/announcements', a.auth)).json().payload
    expect(lista[0]).toMatchObject({ title: 'Novidade', bell: true, createdByName: 'Nathan', email: { status: 'done', recipients: 2, sent: 1, failed: 1 } })
    expect(enviados.filter((e) => e.to === r1.email)).toEqual([{ to: r1.email, title: 'Novidade' }])
    expect(enviados.some((e) => e.to === r3.email)).toBe(false)

    const sino = (await call('GET', '/notifications', r2.auth)).json().payload
    expect(sino).toEqual([expect.objectContaining({ title: 'Novidade', read: false })])
    expect((await call('POST', `/notifications/${sino[0].id}/read`, r2.auth)).statusCode).toBe(200)
    expect((await call('POST', `/notifications/${sino[0].id}/read`, r2.auth)).statusCode).toBe(200)
    expect((await call('GET', '/notifications', r2.auth)).json().payload[0].read).toBe(true)
    expect((await call('GET', '/notifications', r1.auth)).json().payload[0].read).toBe(false)
    expect((await call('POST', `/notifications/${new ObjectId()}/read`, r1.auth)).statusCode).toBe(404)
  })

  it('tempo das chamadas por rota (com os parâmetros) e logs', async () => {
    const env = freshEnv()
    const r = await restaurante(env, 'Cantina Tempo')
    const a = await admin(env)
    await call('GET', '/stock/items', r.auth)
    await call('GET', `/platform/restaurants/${r.restaurantId}`, a.auth)
    let rows: any[] = []
    for (let i = 0; i < 10 && !rows.some((x) => x.route === '/platform/restaurants/:id'); i++) {
      await new Promise((resolve) => setTimeout(resolve, 50))
      rows = (await call('GET', '/platform/performance', a.auth)).json().payload.rows
    }
    expect(rows).toEqual(expect.arrayContaining([
      expect.objectContaining({ method: 'GET', route: '/stock/items', count: 1 }),
      expect.objectContaining({ method: 'GET', route: '/platform/restaurants/:id', count: 1 }),
    ]))
    for (const row of rows) expect(row.p95).toBeGreaterThanOrEqual(row.p50)
    expect((await call('GET', '/platform/performance?day=ontem', a.auth)).statusCode).toBe(400)
    expect((await call('GET', '/platform/performance?day=2020-01-01', a.auth)).json().payload).toEqual({ day: '2020-01-01', rows: [] })
    const vazio = (await call('GET', '/platform/logs?kind=paymentDeclined', a.auth)).json().payload
    expect(vazio).toMatchObject({ items: [], total: 0, page: 1 })
  })

  it('erro 5xx vai para o log, com a rota (sem a query nem os ids)', async () => {
    const env = freshEnv()
    const s = await buildServer()
    s.get('/boom/:id', () => { throw new Error('explodiu') })
    await s.ready()
    const res = await s.inject({ method: 'GET', url: '/boom/123?token=segredo', headers: { env } })
    expect(res.statusCode).toBe(500)
    await s.close()
    const log = await db(env).collection('platform_logs').findOne({ kind: 'error' })
    expect(log).toMatchObject({ message: 'explodiu', details: { method: 'GET', route: '/boom/:id', status: 500 } })
    expect(JSON.stringify(log)).not.toContain('segredo')
  })

  it('fornecedores parceiros: cadastro, repetido, edição e o selo nas compras inteligentes', async () => {
    const env = freshEnv()
    const a = await admin(env)
    const cria = await call('POST', '/platform/partner-suppliers', a.auth, { name: ' Atacadão  Bom Preço ', uf: 'SP', city: 'Campinas' })
    expect(cria.statusCode, cria.body).toBe(201)
    const id = cria.json().payload._id
    expect(cria.json().payload).toMatchObject({ name: 'Atacadão Bom Preço', uf: 'SP', city: 'Campinas', active: true })
    expect((await call('POST', '/platform/partner-suppliers', a.auth, { name: 'atacadao bom preco', uf: 'SP', city: 'campinas' })).statusCode).toBe(409)
    expect((await call('POST', '/platform/partner-suppliers', a.auth, { name: 'Hortifruti', city: 'Campinas' })).statusCode).toBe(400)
    const edita = await call('PATCH', `/platform/partner-suppliers/${id}`, a.auth, { uf: null, note: 'Entrega em todo o país' })
    expect(edita.statusCode, edita.body).toBe(200)
    expect(edita.json().payload).toEqual(expect.objectContaining({ name: 'Atacadão Bom Preço', note: 'Entrega em todo o país', active: true }))
    expect(edita.json().payload.uf).toBeUndefined()
    expect(edita.json().payload.city).toBeUndefined()
    expect((await call('PATCH', `/platform/partner-suppliers/${id}`, a.auth, { active: false })).json().payload.active).toBe(false)
    expect((await call('PATCH', `/platform/partner-suppliers/${new ObjectId()}`, a.auth, { active: true })).statusCode).toBe(404)
    const lista = (await call('GET', '/platform/partner-suppliers', a.auth)).json().payload
    expect(lista).toHaveLength(1)
    const salvo = await db(env).collection('partner_suppliers').findOne({ _id: new ObjectId(id) })
    expect(salvo).toMatchObject({ name: 'Atacadão Bom Preço', active: false })
    expect(salvo?.uf).toBeUndefined()
  })
})

describe('Painel do administrador: casos de borda (integração, fase 2 parte 6)', () => {
  let replset: MongoMemoryReplSet
  let app: FastifyInstance

  beforeAll(async () => {
    replset = await MongoMemoryReplSet.create({ replSet: { count: 1 } })
    process.env.MONGODB_URI = replset.getUri()
    await mongoConnection.connect()
    app = await buildServer()
    await app.ready()
  })

  afterAll(async () => {
    await app.close()
    await mongoConnection.disconnect()
    await replset.stop()
  })

  const db = (env: string) => mongoConnection.getDatabase(env)
  const call = (method: 'GET' | 'POST' | 'PATCH', url: string, headers: Record<string, string>, payload?: unknown) =>
    app.inject({ method, url, headers, payload: payload as any })

  async function setup (env: string) {
    await ensureAllIndexes(env)
    const email = `admin_${env}@mintly.test`
    await db(env).collection('platform_users').insertOne({ name: 'Nathan', email, passwordHash: hashPassword('PainelSeguro#1'), role: 'platformAdmin', status: 'active' })
    const res = await call('POST', '/platform/auth/login', { env }, { email, password: 'PainelSeguro#1' })
    return { email, auth: { env, authorization: `Bearer ${res.json().payload.accessToken}` }, refreshToken: res.json().payload.refreshToken as string }
  }

  async function signup (env: string, nome: string) {
    const res = await call('POST', '/auth/signup', { env }, {
      person: { name: `Dono ${nome}`, phone: '11966666666' }, password: 'Senha123', restaurantName: nome, termsAccepted: true, email: `${nome.toLowerCase().replace(/\W/g, '')}_${env}@teste.com`,
    })
    return res.json().payload.user as { restaurantId: string, _id: string }
  }

  it('auth do painel: sem corpo, token inválido, conta sem contador de tentativas e conta desativada na renovação', async () => {
    const env = freshEnv()
    const a = await setup(env)
    expect((await call('POST', '/platform/auth/login', { env })).statusCode).toBe(400)
    expect((await call('POST', '/platform/auth/refresh', { env })).statusCode).toBe(401)
    expect((await call('POST', '/platform/auth/refresh', { env }, { refreshToken: 'lixo' })).statusCode).toBe(401)
    expect((await call('POST', '/platform/auth/logout', { env })).statusCode).toBe(200)
    expect((await call('GET', '/platform/me', { env, authorization: 'Bearer lixo' })).statusCode).toBe(401)
    expect((await call('GET', '/platform/me', { env, authorization: 'Basic x' })).statusCode).toBe(401)
    // Conta criada à mão, sem o contador: o erro de senha conta a partir de zero.
    await db(env).collection('platform_users').updateOne({ email: a.email }, { $unset: { failedAttempts: '' } })
    await call('POST', '/platform/auth/login', { env }, { email: a.email, password: 'errada' })
    expect((await db(env).collection('platform_users').findOne({ email: a.email }))?.failedAttempts).toBe(1)
    await db(env).collection('platform_users').updateOne({ email: a.email }, { $set: { status: 'inactive' } })
    expect((await call('POST', '/platform/auth/refresh', { env }, { refreshToken: a.refreshToken })).statusCode).toBe(401)
    expect(await isRestaurantBanned(env, undefined)).toBe(false)
    expect(await isRestaurantBanned(env, 'nao-e-id')).toBe(false)
  })

  it('restaurantes: situações, dono inativo, convidado, região, pagamentos e pedido de exclusão', async () => {
    const env = freshEnv()
    const a = await setup(env)
    const nunca = await signup(env, 'Nunca Assinou')
    const vencido = await signup(env, 'Vencido')
    const ativo = await signup(env, 'Ativo')
    const restaurants = db(env).collection('restaurants')
    await restaurants.updateOne({ _id: new ObjectId(vencido.restaurantId) }, { $set: { 'subscription.endsAt': new Date(Date.now() - 86_400_000) } })
    await restaurants.updateOne({ _id: new ObjectId(ativo.restaurantId) }, {
      $set: { 'subscription.endsAt': new Date(Date.now() + 86_400_000), 'subscription.tier': 'pro', region: { uf: 'SP', city: 'Campinas' }, deletionRequestedAt: new Date() },
    })
    const nomes = async (q: string) => (await call('GET', `/platform/restaurants${q}`, a.auth)).json().payload.items.map((i: any) => i.name)
    expect(await nomes('?status=none')).toEqual(['Nunca Assinou'])
    expect(await nomes('?status=expired')).toEqual(['Vencido'])
    expect(await nomes('?status=active')).toEqual(['Ativo'])
    expect(await nomes('?page=2')).toEqual([])

    // Dono inativo: sem dono ativo; convidado sem perfil entra nos e-mails e vira Gerente na lista de pessoas.
    await db(env).collection('users').updateOne({ _id: new ObjectId(nunca._id) }, { $set: { status: 'inactive' } })
    const linha = (await call('GET', '/platform/restaurants?status=none', a.auth)).json().payload.items[0]
    expect(linha).toMatchObject({ owner: null, emails: [], subscriptionStatus: 'none', endsAt: null, tier: 'basic', recurringStatus: null })
    await db(env).collection('users').insertMany([
      { email: `caio_${env}@teste.com`, role: 'member', status: 'invited', restaurantId: ativo.restaurantId, person: { name: 'Caio' } },
      { email: `bia_${env}@teste.com`, role: 'member', memberProfile: 'operations', status: 'active', restaurantId: ativo.restaurantId, person: { name: 'Bia' } },
    ])
    await db(env).collection('payments').insertMany([
      { restaurantId: ativo.restaurantId, months: 1, amountCents: 15000, status: 'rejected', createdAt: new Date(Date.now() - 2000) },
      { restaurantId: ativo.restaurantId, tier: 'pro', months: 6, amountCents: 90000, status: 'refunded', createdAt: new Date(Date.now() - 3000), updatedAt: new Date(Date.now() - 1000) },
    ])
    const det = (await call('GET', `/platform/restaurants/${ativo.restaurantId}`, a.auth)).json().payload
    expect(det.restaurant).toMatchObject({ tier: 'pro', region: { uf: 'SP', city: 'Campinas' }, subscriptionStatus: 'active' })
    expect(det.restaurant.emails[0]).toBe(`ativo_${env}@teste.com`)
    expect(det.restaurant.emails).toHaveLength(3)
    expect(det.members.map((m: any) => [m.name, m.profile])).toEqual([['Dono Ativo', undefined], ['Bia', 'operations'], ['Caio', 'manager']])
    const textos = det.history.map((h: any) => h.text.replace(/\s/g, ' '))
    expect(textos).toEqual(expect.arrayContaining([
      'O dono pediu a exclusão da conta',
      'Pagamento recusado: Basic, 1 mês, R$ 150,00',
      'Pagamento estornado: Premium, 6 meses, R$ 900,00',
    ]))
    expect((await call('GET', '/platform/restaurants/nao-e-id', a.auth)).statusCode).toBe(404)
    expect((await call('POST', `/platform/restaurants/${ativo.restaurantId}/owner`, a.auth, { userId: 'nao-e-id' })).statusCode).toBe(400)
  })

  it('banir sem renovação automática, e com o provedor falhando ao cancelar', async () => {
    const env = freshEnv()
    const a = await setup(env)
    const semRenovacao = await signup(env, 'Sem Renovacao')
    const comRenovacao = await signup(env, 'Com Renovacao')
    const r1 = await call('POST', `/platform/restaurants/${semRenovacao.restaurantId}/ban`, a.auth, { reason: 'Uso indevido' })
    expect(r1.json().payload).toEqual(expect.objectContaining({ renewalCancelled: true }))
    expect(r1.json().payload.renewalError).toBeUndefined()

    await db(env).collection('restaurants').updateOne(
      { _id: new ObjectId(comRenovacao.restaurantId) },
      { $set: { 'subscription.recurring': { preapprovalId: 'pre-x', status: 'authorized', months: 1, tier: 'basic' } } },
    )
    const semCancelamento = new PlatformRestaurantsService(() => ({}) as PaymentProvider)
    const r2 = await semCancelamento.ban(env, { id: 'a', name: 'Nathan', email: 'n@x' }, comRenovacao.restaurantId, { reason: 'Fraude no cartão' })
    expect(r2.renewalCancelled).toBe(false)
    expect(r2.renewalError).toContain('renovação automática')
    expect(r2.restaurant.ban?.reason).toBe('Fraude no cartão')
  })

  it('comunicados: só sininho, e-mail sem nenhum dono e serviço de e-mail sem comunicados', async () => {
    const env = freshEnv()
    const a = await setup(env)
    const so = await call('POST', '/platform/announcements', a.auth, { title: 'Aviso', body: 'Manutenção às 23h.', email: false, bell: true })
    expect(so.json().payload.email).toBeUndefined()
    const ninguem = await call('POST', '/platform/announcements', a.auth, { title: 'Aviso 2', body: 'Ninguém para receber.', email: true, bell: false })
    expect(ninguem.json().payload.email).toEqual({ status: 'done', recipients: 0, sent: 0, failed: 0 })
    expect((await call('POST', '/platform/announcements', a.auth)).statusCode).toBe(400)

    await signup(env, 'Destino')
    setEmailService({ sendPasswordRecovery: async () => {}, sendMemberInvite: async () => {} })
    await call('POST', '/platform/announcements', a.auth, { title: 'Aviso 3', body: 'Sem envio configurado.', email: true, bell: false })
    await announcements.delivery
    const lista = (await call('GET', '/platform/announcements', a.auth)).json().payload
    expect(lista[0].email).toMatchObject({ status: 'done', recipients: 1, sent: 0, failed: 1 })
    expect((await call('GET', '/platform/logs?kind=nao-existe', a.auth)).json().payload.total).toBeGreaterThanOrEqual(0)
    const todos = (await call('GET', '/platform/logs', a.auth)).json().payload
    expect(todos.page).toBe(1)
  })

  it('fornecedores parceiros: nome só de espaços, PATCH sem corpo, renomear, limpar cidade/observação e cidade sem UF', async () => {
    const env = freshEnv()
    const a = await setup(env)
    expect((await call('POST', '/platform/partner-suppliers', a.auth, { name: '  a  ' })).statusCode).toBe(400)
    const nacional = (await call('POST', '/platform/partner-suppliers', a.auth, { name: 'Nacional' })).json().payload
    expect(nacional).toEqual(expect.objectContaining({ name: 'Nacional', active: true }))
    expect(nacional.uf).toBeUndefined()
    const sp = (await call('POST', '/platform/partner-suppliers', a.auth, { name: 'Paulista', uf: 'SP', city: 'Santos', note: 'Frete grátis' })).json().payload

    expect((await call('PATCH', `/platform/partner-suppliers/${nacional._id}`, a.auth)).json().payload.name).toBe('Nacional')
    expect((await call('PATCH', `/platform/partner-suppliers/${nacional._id}`, a.auth, { city: 'Campinas' })).statusCode).toBe(400)
    expect((await call('PATCH', `/platform/partner-suppliers/${nacional._id}`, a.auth, { name: ' x ' })).statusCode).toBe(400)
    expect((await call('PATCH', '/platform/partner-suppliers/nao-e-id', a.auth, { active: false })).statusCode).toBe(404)
    const renomeado = (await call('PATCH', `/platform/partner-suppliers/${sp._id}`, a.auth, { name: 'Paulista Atacado', city: 'Campinas', note: 'Entrega rápida' })).json().payload
    expect(renomeado).toMatchObject({ name: 'Paulista Atacado', uf: 'SP', city: 'Campinas', note: 'Entrega rápida' })
    const limpo = (await call('PATCH', `/platform/partner-suppliers/${sp._id}`, a.auth, { city: null, note: null })).json().payload
    expect(limpo).toMatchObject({ uf: 'SP' })
    expect(limpo.city).toBeUndefined()
    expect(limpo.note).toBeUndefined()
  })
})
