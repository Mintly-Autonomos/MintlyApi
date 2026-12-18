import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { MongoMemoryReplSet } from 'mongodb-memory-server'
import { FastifyInstance } from 'fastify'
import { ObjectId } from 'mongodb'
import { mongoConnection } from '../../infrastructure/db/mongodb'
import { ensureAllIndexes } from '../../infrastructure/db/indices'
import { buildServer } from '../../infrastructure/server/build-server'
import { setEmailService } from '../../infrastructure/email/email-service'
import { toLocalMonth } from '../reports/shared/period'
import { fillOpeningFromLink } from './accounting-opening'

let envCounter = 0
const freshEnv = () => `int_abertura_${++envCounter}`

describe('Abertura da empresa mantida pelo escritório (integração)', () => {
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
  const call = (method: 'GET' | 'POST' | 'PATCH' | 'PUT', url: string, headers: Record<string, string>, payload?: unknown) =>
    app.inject({ method, url, headers, payload: payload as any })

  async function restaurante (env: string, nome: string) {
    await ensureAllIndexes(env)
    const email = `${nome.toLowerCase().replace(/\W/g, '')}_${env}@teste.com`
    const res = await call('POST', '/auth/signup', { env }, { person: { name: `Dono ${nome}`, phone: '11966666666' }, password: 'Senha123', restaurantName: nome, termsAccepted: true, email })
    expect(res.statusCode, res.body).toBe(201)
    const { accessToken, user } = res.json().payload
    const auth = { env, authorization: `Bearer ${accessToken}` }
    const view = await call('GET', '/restaurants/me/accounting', auth)
    return { auth, restaurantId: user.restaurantId as string, code: view.json().payload.code as string }
  }

  async function escritorio (env: string, nome: string) {
    const email = `${nome.toLowerCase().replace(/\W/g, '')}_${env}@contab.com`
    const res = await call('POST', '/accounting/auth/signup', { env }, { firmName: nome, name: `Contadora ${nome}`, email, password: 'Senha123', termsAccepted: true })
    expect(res.statusCode, res.body).toBe(201)
    const p = res.json().payload
    return { auth: { env, authorization: `Bearer ${p.accessToken}` }, firmId: p.user.firm.id as string, code: p.user.firm.code as string }
  }

  const restaurantDoc = (env: string, id: string) => db(env).collection('restaurants').findOne({ _id: new ObjectId(id) })

  it('o dono não edita mais a abertura; o resto do PATCH segue igual', async () => {
    const env = freshEnv()
    const r = await restaurante(env, 'Cantina A')
    for (const body of [{ activityStart: '2025-01' }, { revenueBeforeMintly: [] }, { name: 'Novo', activityStart: '' }]) {
      const res = await call('PATCH', '/restaurants/me', r.auth, body)
      expect(res.statusCode, res.body).toBe(403)
      expect(res.json().message ?? res.body).toContain('escritório')
    }
    expect((await restaurantDoc(env, r.restaurantId))!.name).toBe('Cantina A')
    expect((await call('PATCH', '/restaurants/me', r.auth, { name: 'Cantina Nova' })).statusCode).toBe(200)
    // Sem escritório: nada informado e histórico vazio.
    const view = await call('GET', '/restaurants/me/accounting/opening', r.auth)
    expect(view.statusCode, view.body).toBe(200)
    expect(view.json().payload).toEqual({ activityStart: '', revenueBeforeMintly: [], history: [] })
    expect((await call('GET', '/restaurants/me/accounting/opening', { env })).statusCode).toBe(401)
  })

  it('o vínculo preenche a abertura com o mês do aceite, uma vez só; o escritório corrige com motivo e tudo fica no histórico', async () => {
    const env = freshEnv()
    const r = await restaurante(env, 'Cantina B')
    const sol = await escritorio(env, 'Contábil Sol')
    const lua = await escritorio(env, 'Contábil Lua')

    // Pedido do escritório aceito pelo dono.
    const req = await call('POST', '/accounting/requests', sol.auth, { restaurantCode: r.code })
    expect(req.statusCode, req.body).toBe(201)
    expect((await call('POST', `/restaurants/me/accounting/${req.json().payload.linkId}/accept`, r.auth)).statusCode).toBe(200)

    const mes = toLocalMonth(new Date())
    expect((await restaurantDoc(env, r.restaurantId))!.activityStart).toBe(mes)
    const dono = (await call('GET', '/restaurants/me/accounting/opening', r.auth)).json().payload
    expect(dono.activityStart).toBe(mes)
    expect(dono.history).toHaveLength(1)
    expect(dono.history[0]).toMatchObject({ source: 'link', firmName: 'Contábil Sol', byName: null, reason: null, before: { activityStart: '' }, after: { activityStart: mes } })

    // Outro escritório (sem vínculo) não lê nem corrige.
    const body = { activityStart: '2025-03', revenueBeforeMintly: [{ month: '2025-12', amount: 1000.456 }, { month: '2025-11', amount: 900 }], reason: 'Data do contrato social' }
    expect((await call('GET', `/accounting/clients/${r.restaurantId}/opening`, lua.auth)).statusCode).toBe(404)
    expect((await call('PUT', `/accounting/clients/${r.restaurantId}/opening`, lua.auth, body)).statusCode).toBe(404)
    // O token do restaurante não abre a rota do escritório.
    expect((await call('PUT', `/accounting/clients/${r.restaurantId}/opening`, r.auth, body)).statusCode).toBe(401)

    // Validações.
    expect((await call('PUT', `/accounting/clients/${r.restaurantId}/opening`, sol.auth, { ...body, reason: '' })).statusCode).toBe(400)
    expect((await call('PUT', `/accounting/clients/${r.restaurantId}/opening`, sol.auth, { ...body, reason: '   a  ' })).statusCode).toBe(400)
    expect((await call('PUT', `/accounting/clients/${r.restaurantId}/opening`, sol.auth, { ...body, activityStart: '2999-01' })).statusCode).toBe(400)
    expect((await call('PUT', `/accounting/clients/${r.restaurantId}/opening`, sol.auth, { ...body, revenueBeforeMintly: [{ month: '2999-01', amount: 1 }] })).statusCode).toBe(400)
    expect((await call('PUT', `/accounting/clients/${r.restaurantId}/opening`, sol.auth, { ...body, revenueBeforeMintly: [{ month: '2025-01', amount: 1 }, { month: '2025-01', amount: 2 }] })).statusCode).toBe(400)
    expect((await call('PUT', '/accounting/clients/nao-e-id/opening', sol.auth, body)).statusCode).toBe(404)

    // Correção: arredonda em centavos, ordena e registra quem, quando e por quê.
    const fix = await call('PUT', `/accounting/clients/${r.restaurantId}/opening`, sol.auth, body)
    expect(fix.statusCode, fix.body).toBe(200)
    const v = fix.json().payload
    expect(v.activityStart).toBe('2025-03')
    expect(v.revenueBeforeMintly).toEqual([{ month: '2025-11', amount: 900 }, { month: '2025-12', amount: 1000.46 }])
    expect(v.history).toHaveLength(2)
    expect(v.history[0]).toMatchObject({ source: 'accountant', firmName: 'Contábil Sol', byName: 'Contadora Contábil Sol', reason: 'Data do contrato social', before: { activityStart: mes, revenueBeforeMintly: [] }, after: { activityStart: '2025-03' } })
    const doc = await restaurantDoc(env, r.restaurantId)
    expect(doc!.activityStart).toBe('2025-03')
    expect(doc!.audit.updatedBy).toMatch(/^accountant:/)

    // Mesmos valores de novo: nada novo no histórico.
    const same = await call('PUT', `/accounting/clients/${r.restaurantId}/opening`, sol.auth, body)
    expect(same.json().payload.history).toHaveLength(2)
    expect((await call('GET', `/accounting/clients/${r.restaurantId}/opening`, sol.auth)).json().payload.activityStart).toBe('2025-03')

    // O dono vê o mesmo, e continua sem poder editar.
    expect((await call('GET', '/restaurants/me/accounting/opening', r.auth)).json().payload.history).toHaveLength(2)
    expect((await call('PATCH', '/restaurants/me', r.auth, { activityStart: '2024-01' })).statusCode).toBe(403)

    // Encerrar e vincular outro escritório não troca a abertura já informada.
    const linkId = (await call('GET', '/restaurants/me/accounting', r.auth)).json().payload.active.linkId
    expect((await call('POST', `/restaurants/me/accounting/${linkId}/end`, r.auth)).statusCode).toBe(200)
    expect((await call('PUT', `/accounting/clients/${r.restaurantId}/opening`, sol.auth, body)).statusCode).toBe(404)
    const inv = await call('POST', '/restaurants/me/accounting/invites', r.auth, { target: lua.code })
    expect((await call('POST', `/accounting/links/${inv.json().payload.pending[0].linkId}/accept`, lua.auth)).statusCode).toBe(200)
    const depois = (await call('GET', `/accounting/clients/${r.restaurantId}/opening`, lua.auth)).json().payload
    expect(depois.activityStart).toBe('2025-03')
    expect(depois.history).toHaveLength(2)
  })

  it('vínculo anterior a esta regra: a abertura é preenchida com o mês do aceite na primeira leitura', async () => {
    const env = freshEnv()
    const r = await restaurante(env, 'Cantina C')
    const sol = await escritorio(env, 'Contábil Sol')
    const aceite = new Date('2026-06-15T15:00:00Z')
    await db(env).collection('accounting_links').insertOne({ firmId: sol.firmId, restaurantId: r.restaurantId, origin: 'ownerInvite', status: 'active', createdAt: aceite, acceptedAt: aceite })
    const v = (await call('GET', `/accounting/clients/${r.restaurantId}/opening`, sol.auth)).json().payload
    expect(v.activityStart).toBe('2026-06')
    expect(v.history).toHaveLength(1)
    // Segunda leitura não grava de novo.
    expect((await call('GET', '/restaurants/me/accounting/opening', r.auth)).json().payload.history).toHaveLength(1)
    // Id inválido ou restaurante já com abertura: nada acontece.
    await fillOpeningFromLink(env, 'nao-e-id', sol.firmId, aceite)
    await fillOpeningFromLink(env, r.restaurantId, sol.firmId, new Date('2026-09-01T15:00:00Z'))
    expect((await restaurantDoc(env, r.restaurantId))!.activityStart).toBe('2026-06')
  })
})
