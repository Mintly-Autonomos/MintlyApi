import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { MongoMemoryReplSet } from 'mongodb-memory-server'
import { FastifyInstance } from 'fastify'
import { ObjectId } from 'mongodb'
import { mongoConnection } from '../../infrastructure/db/mongodb'
import { ensureAllIndexes } from '../../infrastructure/db/indices'
import { buildServer } from '../../infrastructure/server/build-server'
import { setEmailService } from '../../infrastructure/email/email-service'
import { hashPassword } from '../auth/password-hash'
import { buildAccountingDashboard } from './accounting-dashboard'
import { ACCOUNTANT_READ_ONLY, accountantDenial, accountantSessionValid } from './accounting-access'
import { insertWithCode, normalizeCode } from './accounting-store'

// "Entrar no restaurante" passa pelo portão de assinatura de verdade (os outros testes de integração o substituem).
vi.unmock('../../core/hooks/require-active-subscription')

let envCounter = 0
const freshEnv = () => `int_contab_${++envCounter}`
const DAY = 86_400_000

describe('Contabilidade (integração, fase 2 parte 7)', () => {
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
  const call = (method: 'GET' | 'POST' | 'PATCH' | 'HEAD', url: string, headers: Record<string, string>, payload?: unknown) =>
    app.inject({ method, url, headers, payload: payload as any })

  async function restaurante (env: string, nome: string) {
    await ensureAllIndexes(env)
    const email = `${nome.toLowerCase().replace(/\W/g, '')}_${env}@teste.com`
    const res = await call('POST', '/auth/signup', { env }, { person: { name: `Dono ${nome}`, phone: '11966666666' }, password: 'Senha123', restaurantName: nome, termsAccepted: true, email })
    expect(res.statusCode, res.body).toBe(201)
    const { accessToken, user } = res.json().payload
    await db(env).collection('restaurants').updateOne({ _id: new ObjectId(user.restaurantId) }, { $set: { 'subscription.endsAt': new Date(Date.now() + 30 * DAY) } })
    const auth = { env, authorization: `Bearer ${accessToken}` }
    const view = await call('GET', '/restaurants/me/accounting', auth)
    expect(view.statusCode, view.body).toBe(200)
    return { auth, restaurantId: user.restaurantId as string, nome, code: view.json().payload.code as string }
  }

  async function escritorio (env: string, nome: string) {
    await ensureAllIndexes(env)
    const email = `${nome.toLowerCase().replace(/\W/g, '')}_${env}@contab.com`
    const res = await call('POST', '/accounting/auth/signup', { env }, { firmName: nome, name: `Contadora ${nome}`, email, password: 'Senha123', termsAccepted: true })
    expect(res.statusCode, res.body).toBe(201)
    const p = res.json().payload
    return { auth: { env, authorization: `Bearer ${p.accessToken}` }, refreshToken: p.refreshToken as string, email, firmId: p.user.firm.id as string, code: p.user.firm.code as string, userId: p.user._id as string }
  }

  /** O dono convida pelo código e o escritório aceita. */
  async function vincular (env: string, r: { auth: Record<string, string> }, e: { auth: Record<string, string>, code: string }) {
    const inv = await call('POST', '/restaurants/me/accounting/invites', r.auth, { target: e.code })
    expect(inv.statusCode, inv.body).toBe(201)
    const linkId = inv.json().payload.pending[0].linkId as string
    expect((await call('POST', `/accounting/links/${linkId}/accept`, e.auth)).statusCode).toBe(200)
    return linkId
  }

  it('cadastro e login do escritório, separados dos restaurantes e do painel do administrador', async () => {
    const env = freshEnv()
    const r = await restaurante(env, 'Cantina A')
    const e = await escritorio(env, 'Contábil Sol')
    expect(e.code).toMatch(/^ESC-[A-Z2-9]{6}$/)
    const me = await call('GET', '/accounting/me', e.auth)
    expect(me.json().payload).toMatchObject({ name: 'Contadora Contábil Sol', role: 'accountant', firm: { name: 'Contábil Sol', code: e.code } })

    // Mesmo e-mail de novo: 409, e o escritório que seria criado não fica sobrando.
    const dup = await call('POST', '/accounting/auth/signup', { env }, { firmName: 'Outro', name: 'Rita', email: e.email, password: 'Senha123', termsAccepted: true })
    expect(dup.statusCode).toBe(409)
    expect(await db(env).collection('accounting_firms').countDocuments()).toBe(1)
    expect((await call('POST', '/accounting/auth/signup', { env }, { firmName: 'Outro', name: 'Rita', email: 'x@y.com', password: 'Senha123', termsAccepted: false })).statusCode).toBe(400)

    // Login, renovação e saída.
    expect((await call('POST', '/accounting/auth/login', { env }, { email: e.email, password: 'errada' })).statusCode).toBe(401)
    const login = await call('POST', '/accounting/auth/login', { env }, { email: e.email, password: 'Senha123' })
    expect(login.statusCode).toBe(200)
    expect(login.json().payload.user.firm.id).toBe(e.firmId)
    expect((await call('POST', '/accounting/auth/refresh', { env }, { refreshToken: e.refreshToken })).statusCode).toBe(200)
    expect((await call('POST', '/accounting/auth/refresh', { env })).statusCode).toBe(401)
    expect((await call('POST', '/accounting/auth/logout', { env }, { refreshToken: login.json().payload.refreshToken })).statusCode).toBe(200)

    // O token do escritório não abre restaurante nem o painel do administrador; o do restaurante não abre o escritório.
    expect((await call('GET', '/financial-movements', e.auth)).statusCode).toBe(401)
    expect((await call('GET', '/users/me', e.auth)).statusCode).toBe(401)
    expect((await call('GET', '/platform/me', e.auth)).statusCode).toBe(401)
    expect((await call('GET', '/accounting/me', r.auth)).statusCode).toBe(401)
    expect((await call('GET', '/accounting/dashboard', { env })).statusCode).toBe(401)
    // Conta de administrador não entra pelo login do escritório (e vice-versa).
    await db(env).collection('platform_users').insertOne({ name: 'Nathan', email: `admin_${env}@mintly.test`, passwordHash: hashPassword('PainelSeguro#1'), role: 'platformAdmin', status: 'active' })
    expect((await call('POST', '/accounting/auth/login', { env }, { email: `admin_${env}@mintly.test`, password: 'PainelSeguro#1' })).statusCode).toBe(401)
    expect((await call('POST', '/platform/auth/login', { env }, { email: e.email, password: 'Senha123' })).statusCode).toBe(401)
  })

  it('convite do dono (código ou e-mail) e pedido do escritório: sem o aceite do outro lado, nada', async () => {
    const env = freshEnv()
    const r = await restaurante(env, 'Cantina B')
    const sol = await escritorio(env, 'Contábil Sol')
    const lua = await escritorio(env, 'Contábil Lua')
    expect(r.code).toMatch(/^RST-[A-Z2-9]{6}$/)
    // O código do restaurante não muda.
    expect((await call('GET', '/restaurants/me/accounting', r.auth)).json().payload.code).toBe(r.code)

    // Convite pelo código (digitado de qualquer jeito) e pelo e-mail.
    const inv = await call('POST', '/restaurants/me/accounting/invites', r.auth, { target: ` ${sol.code.toLowerCase().replace('-', ' ')} ` })
    expect(inv.statusCode, inv.body).toBe(201)
    expect(inv.json().payload.pending).toHaveLength(1)
    expect(inv.json().payload.pending[0]).toMatchObject({ origin: 'ownerInvite', firm: { name: 'Contábil Sol', email: sol.email }, restaurant: { name: 'Cantina B' } })
    expect((await call('POST', '/restaurants/me/accounting/invites', r.auth, { target: sol.code })).statusCode).toBe(409)
    expect((await call('POST', '/restaurants/me/accounting/invites', r.auth, { target: 'ninguem@contab.com' })).statusCode).toBe(400)
    expect((await call('POST', '/restaurants/me/accounting/invites', r.auth, { target: 'ESC-ZZZZZZ' })).statusCode).toBe(400)

    // Antes do aceite, o escritório só vê o convite: não entra.
    const dash = (await call('GET', '/accounting/dashboard', sol.auth)).json().payload
    expect(dash.clients).toHaveLength(0)
    expect(dash.pending).toHaveLength(1)
    expect((await call('POST', `/accounting/clients/${r.restaurantId}/enter`, sol.auth)).statusCode).toBe(404)
    // O dono não aceita o próprio convite.
    const solLink = dash.pending[0].linkId
    expect((await call('POST', `/restaurants/me/accounting/${solLink}/accept`, r.auth)).statusCode).toBe(404)
    // Outro escritório não mexe no convite do Sol.
    expect((await call('POST', `/accounting/links/${solLink}/accept`, lua.auth)).statusCode).toBe(404)
    expect((await call('POST', '/accounting/links/xyz/accept', lua.auth)).statusCode).toBe(404)
    expect((await call('POST', `/accounting/links/${solLink}/accept`, sol.auth)).statusCode).toBe(200)

    // A Lua pede acesso com o código do restaurante; o restaurante já tem escritório: aceitar dá conflito.
    expect((await call('POST', '/accounting/requests', lua.auth, { restaurantCode: 'RST-ZZZZZZ' })).statusCode).toBe(400)
    expect((await call('POST', '/accounting/requests', lua.auth, { restaurantCode: 'R-S' })).statusCode).toBe(400)
    const req = await call('POST', '/accounting/requests', lua.auth, { restaurantCode: r.code })
    expect(req.statusCode, req.body).toBe(201)
    expect(req.json().payload).toMatchObject({ origin: 'firmRequest', restaurant: { id: r.restaurantId, name: 'Cantina B' } })
    expect((await call('POST', '/accounting/requests', lua.auth, { restaurantCode: r.code })).statusCode).toBe(409)
    expect((await call('POST', '/accounting/requests', sol.auth, { restaurantCode: r.code })).statusCode).toBe(409)
    const luaLink = req.json().payload.linkId
    // Pedido do escritório só o dono aceita.
    expect((await call('POST', `/accounting/links/${luaLink}/accept`, lua.auth)).statusCode).toBe(404)
    expect((await call('POST', `/restaurants/me/accounting/${luaLink}/accept`, r.auth)).statusCode).toBe(409)

    let view = (await call('GET', '/restaurants/me/accounting', r.auth)).json().payload
    expect(view.active).toMatchObject({ linkId: solLink, firm: { name: 'Contábil Sol', email: sol.email } })
    expect(view.pending.map((p: any) => p.linkId)).toEqual([luaLink])

    // O dono encerra o Sol e aceita a Lua.
    view = (await call('POST', `/restaurants/me/accounting/${solLink}/end`, r.auth)).json().payload
    expect(view.active).toBeNull()
    view = (await call('POST', `/restaurants/me/accounting/${luaLink}/accept`, r.auth)).json().payload
    expect(view.active.firm.name).toBe('Contábil Lua')
    expect((await call('GET', '/accounting/dashboard', lua.auth)).json().payload.clients).toHaveLength(1)
    expect((await call('GET', '/accounting/dashboard', sol.auth)).json().payload.clients).toHaveLength(0)

    // Recusas: o dono recusa um pedido; o escritório recusa um convite e desiste de um pedido; o escritório sai.
    const r2 = await restaurante(env, 'Cantina C')
    const p1 = (await call('POST', '/accounting/requests', sol.auth, { restaurantCode: r2.code })).json().payload.linkId
    expect((await call('POST', `/restaurants/me/accounting/${p1}/decline`, r2.auth)).json().payload.pending).toHaveLength(0)
    const p2 = (await call('POST', '/accounting/requests', sol.auth, { restaurantCode: r2.code })).json().payload.linkId
    expect((await call('POST', `/accounting/links/${p2}/decline`, sol.auth)).statusCode).toBe(200)
    const i3 = (await call('POST', '/restaurants/me/accounting/invites', r2.auth, { target: sol.email.toUpperCase() })).json().payload.pending[0].linkId
    expect((await call('POST', `/accounting/links/${i3}/decline`, sol.auth)).statusCode).toBe(200)
    expect((await call('GET', '/restaurants/me/accounting', r2.auth)).json().payload.pending).toHaveLength(0)
    const luaClient = (await call('GET', '/accounting/dashboard', lua.auth)).json().payload.clients[0]
    expect((await call('POST', `/accounting/links/${luaClient.linkId}/end`, lua.auth)).statusCode).toBe(200)
    expect((await call('GET', '/restaurants/me/accounting', r.auth)).json().payload.active).toBeNull()
  })

  it('"Entrar no restaurante": só leitura, conferida no banco a cada pedido', async () => {
    const env = freshEnv()
    const r = await restaurante(env, 'Cantina D')
    const e = await escritorio(env, 'Contábil Sol')
    const linkId = await vincular(env, r, e)
    expect((await call('POST', '/accounting/clients/xyz/enter', e.auth)).statusCode).toBe(404)
    const enter = await call('POST', `/accounting/clients/${r.restaurantId}/enter`, e.auth)
    expect(enter.statusCode, enter.body).toBe(200)
    expect(enter.json().payload).toMatchObject({ restaurant: { id: r.restaurantId, name: 'Cantina D' }, subscription: { tier: 'basic' } })
    const s = { env, authorization: `Bearer ${enter.json().payload.accessToken}` }

    // Lê relatórios, lançamentos, cadastros e o perfil do restaurante.
    for (const url of ['/financial-movements', '/financial-accounts', '/financial-categories', '/menu-items', '/restaurants/me', '/dashboard/overview?month=2026-11']) {
      const res = await call('GET', url, s)
      expect(res.statusCode, `${url}: ${res.body}`).not.toBe(403)
      expect(res.statusCode, url).not.toBe(401)
    }
    // Não lança, não mexe em cadastro, não vê equipe, estoque, IA, conta nem assinatura.
    const negados: Array<['GET' | 'POST' | 'PATCH', string]> = [
      ['POST', '/financial-movements'], ['PATCH', '/restaurants/me'], ['GET', '/restaurants/me/members'], ['GET', '/stock/items'],
      ['GET', '/restaurants/me/accounting'], ['POST', '/restaurants/me/accounting/invites'],
      ['GET', '/subscription'], ['GET', '/users/me'], ['GET', '/notifications'],
    ]
    for (const [method, url] of negados) {
      const res = await call(method, url, s, method === 'GET' ? undefined : {})
      expect(res.statusCode, `${method} ${url}: ${res.body}`).toBe(403)
    }

    // Renova a sessão enquanto o vínculo vale.
    const refreshed = await call('POST', '/auth/refresh', { env }, { refreshToken: enter.json().payload.refreshToken })
    expect(refreshed.statusCode, refreshed.body).toBe(200)

    // A entrada fica no histórico do restaurante (painel do administrador).
    await db(env).collection('platform_users').insertOne({ name: 'Nathan', email: `admin_${env}@mintly.test`, passwordHash: hashPassword('PainelSeguro#1'), role: 'platformAdmin', status: 'active' })
    const adm = await call('POST', '/platform/auth/login', { env }, { email: `admin_${env}@mintly.test`, password: 'PainelSeguro#1' })
    const detail = await call('GET', `/platform/restaurants/${r.restaurantId}`, { env, authorization: `Bearer ${adm.json().payload.accessToken}` })
    expect(JSON.stringify(detail.json().payload)).toContain('escritório de contabilidade entrou')

    // O dono encerra: a sessão cai na hora e não renova.
    await call('POST', `/restaurants/me/accounting/${linkId}/end`, r.auth)
    expect((await call('GET', '/financial-movements', s)).statusCode).toBe(401)
    expect((await call('POST', '/auth/refresh', { env }, { refreshToken: refreshed.json().payload.refreshToken })).statusCode).toBe(401)
    expect((await call('POST', `/accounting/clients/${r.restaurantId}/enter`, e.auth)).statusCode).toBe(404)
  })

  it('não entra com a assinatura do cliente vencida nem com o restaurante banido', async () => {
    const env = freshEnv()
    const vencido = await restaurante(env, 'Cantina E')
    const e = await escritorio(env, 'Contábil Sol')
    await vincular(env, vencido, e)
    await db(env).collection('restaurants').updateOne({ _id: new ObjectId(vencido.restaurantId) }, { $set: { 'subscription.endsAt': new Date(Date.now() - DAY) } })
    expect((await call('POST', `/accounting/clients/${vencido.restaurantId}/enter`, e.auth)).statusCode).toBe(409)
    await db(env).collection('restaurants').updateOne({ _id: new ObjectId(vencido.restaurantId) }, { $unset: { subscription: '' } })
    expect((await call('POST', `/accounting/clients/${vencido.restaurantId}/enter`, e.auth)).statusCode).toBe(409)

    const banido = await restaurante(env, 'Cantina F')
    await vincular(env, banido, e)
    await db(env).collection('restaurants').updateOne({ _id: new ObjectId(banido.restaurantId) }, { $set: { ban: { at: new Date(), reason: 'Fraude' } } })
    expect((await call('POST', `/accounting/clients/${banido.restaurantId}/enter`, e.auth)).statusCode).toBe(403)
  })

  it('painel: avisos por cliente, comissão de 15% nos 12 primeiros meses pagos e 10% depois', async () => {
    const env = freshEnv()
    const e = await escritorio(env, 'Contábil Sol')
    const simples = await restaurante(env, 'Simples Perto')
    const estourado = await restaurante(env, 'Simples Estourado')
    const mei = await restaurante(env, 'Mei Perto')
    const semRegime = await restaurante(env, 'Sem Regime')
    const apagado = await restaurante(env, 'Apagado')
    const novo = await restaurante(env, 'Simples Novo')
    for (const r of [simples, estourado, mei, semRegime, apagado, novo]) await vincular(env, r, e)
    await db(env).collection('restaurants').updateOne({ _id: new ObjectId(novo.restaurantId) }, { $set: { taxRegime: 'simplesNacionalAnexoII' } })
    // Uma saída em novembro: o "Simples Novo" não tem aviso de mês sem lançamento.
    await db(env).collection('financial_movements').insertOne({ restaurantId: novo.restaurantId, direction: 'out', status: 'settled', grossValue: 50, netValue: 50, date: new Date('2026-11-15T15:00:00Z') })
    const linkOf = async (restaurantId: string) => (await db(env).collection('accounting_links').findOne({ restaurantId, status: 'active' }))!

    const months = (from: string, n: number, amount: number) => Array.from({ length: n }, (_, i) => {
      const d = new Date(`${from}-01T12:00:00Z`)
      d.setUTCMonth(d.getUTCMonth() + i)
      return { month: d.toISOString().slice(0, 7), amount }
    })
    const set = (id: string, fields: Record<string, unknown>) => db(env).collection('restaurants').updateOne({ _id: new ObjectId(id) }, { $set: fields })
    await set(simples.restaurantId, { taxRegime: 'simplesNacionalAnexoI', activityStart: '2025-12', revenueBeforeMintly: months('2025-12', 12, 350_000) })
    await set(estourado.restaurantId, { taxRegime: 'simplesNacionalAnexoI', activityStart: '2025-12', revenueBeforeMintly: months('2025-12', 12, 450_000) })
    await set(mei.restaurantId, { taxRegime: 'mei', activityStart: '2026-01', revenueBeforeMintly: months('2026-01', 11, 7_000) })
    await db(env).collection('restaurants').deleteOne({ _id: new ObjectId(apagado.restaurantId) })
    // Sem assinatura nenhuma (o vínculo veio antes).
    await db(env).collection('restaurants').updateOne({ _id: new ObjectId(mei.restaurantId) }, { $unset: { subscription: '' } })

    // Pagamentos do Simples Perto: um antes do vínculo (não conta), três pagos durante, um estornado.
    const since = (await linkOf(simples.restaurantId)).acceptedAt as Date
    const pay = (at: Date | null, months: number, amountCents: number, status = 'approved') => db(env).collection('payments').insertOne({
      restaurantId: simples.restaurantId, provider: 'mock', months, amountCents, status, createdAt: at ?? new Date(), updatedAt: new Date(since.getTime() + 1000), ...(at ? { appliedAt: at } : {}),
    })
    await pay(new Date(since.getTime() - DAY), 12, 120_000)
    await pay(new Date(since.getTime() + 1000), 6, 60_000)
    await pay(null, 6, 60_000) // sem appliedAt: vale o updatedAt
    await pay(new Date(since.getTime() + 2000), 1, 10_000)
    await pay(new Date(since.getTime() + 3000), 1, 10_000, 'refunded')
    // Vínculo encerrado também rende o que foi pago enquanto valia (e nada depois).
    const antigo = await restaurante(env, 'Antigo')
    const antigoLink = await vincular(env, antigo, e)
    // Vínculo de mais de um ano atrás: o que rendeu entra no total, mas fica fora dos últimos 12 meses.
    const antigoSince = new Date(Date.now() - 400 * DAY)
    await db(env).collection('accounting_links').updateOne({ _id: new ObjectId(antigoLink) }, { $set: { acceptedAt: antigoSince } })
    await db(env).collection('payments').insertOne({ restaurantId: antigo.restaurantId, provider: 'mock', months: 1, amountCents: 20_000, status: 'approved', appliedAt: new Date(antigoSince.getTime() + 1000), createdAt: new Date(), updatedAt: new Date() })
    await call('POST', `/accounting/links/${antigoLink}/end`, e.auth)
    // Fixa o fim do vínculo 10 dias depois do início, para o teste não depender do relógio.
    await db(env).collection('accounting_links').updateOne({ _id: new ObjectId(antigoLink) }, { $set: { endedAt: new Date(antigoSince.getTime() + 10 * DAY) } })
    await db(env).collection('payments').insertOne({ restaurantId: antigo.restaurantId, provider: 'mock', months: 1, amountCents: 20_000, status: 'approved', appliedAt: new Date(antigoSince.getTime() + 20 * DAY), createdAt: new Date(), updatedAt: new Date() })

    // Exportação marcada tira o aviso do mês.
    const now = new Date('2026-12-10T15:00:00Z')
    expect((await call('POST', `/accounting/clients/${antigo.restaurantId}/exports`, e.auth, { month: '2026-11' })).statusCode).toBe(404)
    expect((await call('POST', `/accounting/clients/${simples.restaurantId}/exports`, e.auth, { month: '2026-11' })).statusCode).toBe(200)
    expect((await call('POST', `/accounting/clients/${estourado.restaurantId}/exports`, e.auth, { month: '2026-10' })).statusCode).toBe(200)

    const dash = await buildAccountingDashboard(env, e.firmId, now)
    const row = (nome: string) => dash.clients.find((c) => c.restaurantName === nome)!
    expect(dash.clients.map((c) => c.restaurantName).sort()).toEqual(['Mei Perto', 'Sem Regime', 'Simples Estourado', 'Simples Novo', 'Simples Perto'])
    const kinds = (nome: string) => row(nome).warnings.map((w) => w.kind).sort()
    expect(kinds('Simples Novo')).toEqual(['dasDue', 'exportPending'])
    expect((row('Simples Novo').warnings.find((w) => w.kind === 'dasDue') as any).estimate).toBeNull()

    expect(kinds('Simples Perto')).toEqual(['dasDue', 'noMovements', 'simplesCapNear'])
    expect(row('Simples Perto').lastExportMonth).toBe('2026-11')
    const das = row('Simples Perto').warnings.find((w) => w.kind === 'dasDue') as any
    expect(das).toMatchObject({ month: '2026-11', dueDate: '2026-12-20', regime: 'simples' })
    expect(das.estimate).toBeGreaterThan(0)
    expect(kinds('Simples Estourado')).toEqual(['dasDue', 'exportPending', 'noMovements', 'simplesLimitExceeded'])
    expect(kinds('Mei Perto')).toEqual(['dasDue', 'exportPending', 'meiCapNear', 'noMovements', 'subscriptionInactive'])
    expect((row('Mei Perto').warnings.find((w) => w.kind === 'dasDue') as any).estimate).toBeNull()
    expect(row('Mei Perto').subscription.status).toBe('none')
    expect(kinds('Sem Regime')).toEqual(['exportPending', 'noMovements', 'regimeNotConfigured'])
    expect(row('Sem Regime').subscription.status).toBe('active')

    // 6 + 6 meses a 15% (9.000 + 9.000) e o 13º mês a 10% (1.000).
    expect(row('Simples Perto').commission).toEqual({ paidMonths: 13, nextRate: 0.1, totalCents: 19_000 })
    expect(dash.income.totalCents).toBe(19_000 + 3_000)
    expect(dash.income.byMonth).toHaveLength(12)

    // Depois do dia 20 não tem aviso de DAS; assinatura vencida aparece como "expired".
    await set(semRegime.restaurantId, { 'subscription.endsAt': new Date('2026-12-01T00:00:00Z') })
    const late = await buildAccountingDashboard(env, e.firmId, new Date('2026-12-25T15:00:00Z'))
    expect(late.clients.some((c) => c.warnings.some((w) => w.kind === 'dasDue'))).toBe(false)
    expect(late.clients.find((c) => c.restaurantName === 'Sem Regime')!.subscription.status).toBe('expired')
    // A rota devolve o mesmo painel (com a data de hoje).
    const viaRota = await call('GET', '/accounting/dashboard', e.auth)
    expect(viaRota.json().payload.firm).toMatchObject({ id: e.firmId, name: 'Contábil Sol' })
    // Os pagamentos de agora entram nos últimos 12 meses; o do vínculo antigo (de 400 dias atrás), só no total.
    expect(viaRota.json().payload.income).toMatchObject({ totalCents: 22_000, last12MonthsCents: 19_000, thisMonthCents: 19_000 })
  })

  it('regras puras: o que a sessão do escritório abre, código digitado e código repetido', async () => {
    expect(accountantDenial('GET', '/financial-movements?page=2')).toBeNull()
    expect(accountantDenial('HEAD', '/reports/cash-flow/')).toBeNull()
    expect(accountantDenial('GET', '/restaurants/me')).toBeNull()
    expect(accountantDenial('GET', '/restaurants/me/members')).toBe(ACCOUNTANT_READ_ONLY)
    expect(accountantDenial('DELETE', '/financial-movements/1')).toBe(ACCOUNTANT_READ_ONLY)
    expect(normalizeCode('rst 4m8t2x')).toBe('RST-4M8T2X')
    expect(normalizeCode('ab')).toBe('AB')
    // Claims sem array (como o valkyrie não manda) e sessão incompleta.
    const env = freshEnv()
    await ensureAllIndexes(env)
    expect(await accountantSessionValid(env, undefined, undefined)).toBe(false)
    expect(await accountantSessionValid(env, new ObjectId().toHexString(), { firmId: 'f', restaurantId: 'r' })).toBe(false)

    // Código repetido: tenta de novo; outro erro sobe.
    let n = 0
    const flaky = { insertOne: async () => { if (n++ === 0) throw Object.assign(new Error('dup'), { code: 11000 }) } }
    expect(await insertWithCode(flaky as any, 'ESC', {})).toMatch(/^ESC-/)
    const broken = { insertOne: async () => { throw new Error('rede') } }
    await expect(insertWithCode(broken as any, 'ESC', {})).rejects.toThrow('rede')
  })
})
