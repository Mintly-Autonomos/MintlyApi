import { createCipheriv, createDecipheriv, randomBytes } from 'crypto'
import { Document, ObjectId } from 'mongodb'
import { canStartCheckout } from 'mintly-lib'
import type { MercadoPagoConnectionView, MercadoPagoConnectRequest, OrderCheckoutResult } from 'mintly-lib'
import { ConflictError } from '../../core/errors/auth/conflict-error'
import { ForbiddenError } from '../../core/errors/auth/forbidden-error'
import { NotFoundError } from '../../core/errors/core/not-found-error'
import { ValidationError } from '../../core/errors/core/validation-error'
import { recordPlatformLog } from '../platform/platform-logs'
import type { WebhookRequest } from '../subscription/payment-provider'
import { assertMercadoPagoSignature } from '../subscription/mercadopago-payment-provider'
import type { OperationDevice } from './operation-auth'
import { CANCELLED, PAID, SETTINGS_MISSING, settleOrder } from './operation-orders'
import { col, OPERATION_SETTINGS, ORDERS } from './operation-store'

/**
 * Pagamento na mesa pelo Mercado Pago DO RESTAURANTE (fase 2, parte 8b). Coleções novas, que a v1 não lê:
 * - `mp_connections`: a conta do Mercado Pago de cada restaurante, com os tokens criptografados (nunca vão ao navegador);
 * - `mp_oauth_states`: o pedido de conexão em andamento (vale 10 minutos e uma vez só);
 * - `order_payments`: cada link de pagamento gerado para um pedido.
 *
 * A assinatura do Mintly continua na conta do Mintly (`MP_ACCESS_TOKEN`, em `subscription/`). Nada aqui lê essa
 * credencial: os pagamentos de pedido usam só o token do restaurante, e o aviso deles chega em outra rota.
 */
export const MP_CONNECTIONS = 'mp_connections'
export const MP_OAUTH_STATES = 'mp_oauth_states'
export const ORDER_PAYMENTS = 'order_payments'

const MP_API = 'https://api.mercadopago.com'
const MP_AUTHORIZATION = 'https://auth.mercadopago.com/authorization'
const STATE_MINUTES = 10
/** Renova o token do restaurante quando faltam menos de 30 dias (o Mercado Pago dá 180). */
const REFRESH_BEFORE_MS = 30 * 24 * 60 * 60 * 1000
/** Clicar de novo em "Pagar" logo em seguida reaproveita o mesmo link. */
const REUSE_LINK_MS = 30 * 60 * 1000

export const MP_UNAVAILABLE = 'O pagamento pelo Mercado Pago ainda não está disponível. Fale com o suporte do Mintly.'
export const MP_NOT_CONNECTED = 'O restaurante ainda não conectou a conta do Mercado Pago. O dono conecta em Minha conta → Restaurante → Aparelhos de pedidos.'
const STATE_INVALID = 'O pedido de conexão venceu ou não é deste restaurante. Clique em "Conectar Mercado Pago" de novo.'
const NOT_ALLOWED = 'Este aparelho não pode fazer isso.'

export interface SellerOAuthConfig {
  clientId: string
  clientSecret: string
  redirectUri: string
  /** Chave AES-256 (32 bytes) dos tokens guardados. */
  tokenKey: Buffer
  /** Segredo de assinatura dos avisos do aplicativo. Sem ele, o aviso só vale depois de reconsultado. */
  webhookSecret?: string
  apiUrl: string
  frontendUrl: string
}

/** Sem as quatro variáveis (ou com a chave fora do tamanho), o "Conectar Mercado Pago" aparece como indisponível. */
export function sellerConfigFromEnv (env: Record<string, string | undefined> = process.env): SellerOAuthConfig | null {
  const clientId = env.MP_OAUTH_CLIENT_ID?.trim()
  const clientSecret = env.MP_OAUTH_CLIENT_SECRET?.trim()
  const redirectUri = env.MP_OAUTH_REDIRECT_URI?.trim()
  const rawKey = env.MP_TOKEN_KEY?.trim()
  if (!clientId || !clientSecret || !redirectUri || !rawKey) return null
  const tokenKey = Buffer.from(rawKey, 'base64')
  if (tokenKey.length !== 32) {
    console.warn('[mercadopago-pedidos] MP_TOKEN_KEY precisa ter 32 bytes em base64: pagamento na mesa desligado.')
    return null
  }
  return {
    clientId,
    clientSecret,
    redirectUri,
    tokenKey,
    webhookSecret: env.MP_ORDERS_WEBHOOK_SECRET?.trim() || undefined,
    apiUrl: (env.API_URL ?? 'http://localhost:3000').replace(/\/$/, ''),
    frontendUrl: (env.FRONTEND_URL ?? 'http://localhost:4200').replace(/\/$/, ''),
  }
}

export function encryptToken (key: Buffer, plain: string): string {
  const iv = randomBytes(12)
  const cipher = createCipheriv('aes-256-gcm', key, iv)
  const data = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()])
  return ['v1', iv.toString('base64'), cipher.getAuthTag().toString('base64'), data.toString('base64')].join('.')
}

export function decryptToken (key: Buffer, stored: string): string {
  const [version, iv, tag, data] = stored.split('.')
  if (version !== 'v1' || !iv || !tag || !data) throw new Error('Token do Mercado Pago em formato desconhecido.')
  const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(iv, 'base64'))
  decipher.setAuthTag(Buffer.from(tag, 'base64'))
  return Buffer.concat([decipher.update(Buffer.from(data, 'base64')), decipher.final()]).toString('utf8')
}

/** Forma de pagamento da venda nas Movimentações (valores que a v1 já conhece). */
export function movementMethodOf (paymentTypeId: string | undefined): string {
  switch (paymentTypeId) {
    case 'credit_card':
      return 'credit'
    case 'debit_card':
    case 'prepaid_card':
      return 'debit'
    case 'bank_transfer':
      return 'pix'
    default:
      return 'digitalWallet'
  }
}

interface SellerTokens {
  access_token?: string
  refresh_token?: string
  expires_in?: number
  user_id?: number | string
  live_mode?: boolean
}

export class OrderMercadoPago {
  constructor (
    private readonly config: () => SellerOAuthConfig | null = () => sellerConfigFromEnv(),
    private readonly fetchImpl?: typeof fetch,
  ) {}

  private http (): typeof fetch {
    return this.fetchImpl ?? fetch
  }

  private required (): SellerOAuthConfig {
    const cfg = this.config()
    if (!cfg) throw new ConflictError(MP_UNAVAILABLE)
    return cfg
  }

  // ── Lado do dono ──────────────────────────────────────────────────────────

  async view (env: string, restaurantId: string): Promise<MercadoPagoConnectionView> {
    const conn = await col(env, MP_CONNECTIONS).findOne({ restaurantId })
    return {
      available: this.config() !== null,
      connected: !!conn,
      mpUserId: conn ? String(conn.mpUserId) : null,
      connectedAt: conn?.connectedAt ?? null,
      liveMode: conn ? conn.liveMode === true : null,
    }
  }

  async connectUrl (env: string, restaurantId: string, ownerId: string, now = new Date()): Promise<{ url: string }> {
    const cfg = this.required()
    const state = randomBytes(24).toString('hex')
    await col(env, MP_OAUTH_STATES).insertOne({
      _id: state as unknown as ObjectId,
      restaurantId,
      ownerId,
      createdAt: now,
      expiresAt: new Date(now.getTime() + STATE_MINUTES * 60_000),
      usedAt: null,
    })
    const params = new URLSearchParams({
      client_id: cfg.clientId,
      response_type: 'code',
      platform_id: 'mp',
      state,
      redirect_uri: cfg.redirectUri,
    })
    return { url: `${MP_AUTHORIZATION}?${params.toString()}` }
  }

  async connect (env: string, restaurantId: string, ownerId: string, body: MercadoPagoConnectRequest, now = new Date()): Promise<MercadoPagoConnectionView> {
    const cfg = this.required()
    // Vale uma vez, só para o mesmo restaurante e dono, e só dentro do prazo.
    const state = await col(env, MP_OAUTH_STATES).findOneAndUpdate(
      { _id: body.state as unknown as ObjectId, restaurantId, ownerId, usedAt: null, expiresAt: { $gt: now } },
      { $set: { usedAt: now } },
    )
    if (!state) throw new ValidationError(STATE_INVALID)
    const tokens = await this.tokenRequest(cfg, {
      grant_type: 'authorization_code',
      code: body.code,
      redirect_uri: cfg.redirectUri,
    }, 'conectar a conta')
    await col(env, MP_CONNECTIONS).updateOne(
      { restaurantId },
      {
        $set: { ...this.tokenFields(cfg, tokens, now), mpUserId: String(tokens.user_id ?? ''), liveMode: tokens.live_mode === true, connectedAt: now, connectedBy: ownerId },
      },
      { upsert: true },
    )
    return this.view(env, restaurantId)
  }

  async disconnect (env: string, restaurantId: string): Promise<MercadoPagoConnectionView> {
    await col(env, MP_CONNECTIONS).deleteOne({ restaurantId })
    return this.view(env, restaurantId)
  }

  private tokenFields (cfg: SellerOAuthConfig, tokens: SellerTokens, now: Date): Document {
    return {
      accessTokenEnc: encryptToken(cfg.tokenKey, String(tokens.access_token)),
      refreshTokenEnc: tokens.refresh_token ? encryptToken(cfg.tokenKey, tokens.refresh_token) : null,
      expiresAt: new Date(now.getTime() + Number(tokens.expires_in ?? 0) * 1000),
      updatedAt: now,
    }
  }

  private async tokenRequest (cfg: SellerOAuthConfig, grant: Record<string, string>, what: string): Promise<SellerTokens> {
    const res = await this.http()(`${MP_API}/oauth/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ client_id: cfg.clientId, client_secret: cfg.clientSecret, ...grant }),
    })
    if (!res.ok) throw new ValidationError(`O Mercado Pago recusou ${what} (HTTP ${res.status}). Tente conectar de novo.`)
    const tokens = (await res.json()) as SellerTokens
    if (!tokens.access_token) throw new ValidationError(`O Mercado Pago não devolveu o acesso ao ${what}.`)
    return tokens
  }

  /** Token do restaurante, renovado antes de vencer. Nunca sai da API. */
  private async sellerToken (env: string, restaurantId: string, cfg: SellerOAuthConfig, now: Date): Promise<{ token: string, liveMode: boolean }> {
    const conn = await col(env, MP_CONNECTIONS).findOne({ restaurantId })
    if (!conn) throw new ConflictError(MP_NOT_CONNECTED)
    const liveMode = conn.liveMode === true
    const expiresAt = conn.expiresAt instanceof Date ? conn.expiresAt.getTime() : 0
    if (conn.refreshTokenEnc && expiresAt - now.getTime() < REFRESH_BEFORE_MS) {
      const tokens = await this.tokenRequest(cfg, {
        grant_type: 'refresh_token',
        refresh_token: decryptToken(cfg.tokenKey, String(conn.refreshTokenEnc)),
      }, 'renovar o acesso à conta')
      await col(env, MP_CONNECTIONS).updateOne({ _id: conn._id }, { $set: this.tokenFields(cfg, tokens, now) })
      return { token: String(tokens.access_token), liveMode }
    }
    return { token: decryptToken(cfg.tokenKey, String(conn.accessTokenEnc)), liveMode }
  }

  // ── Aparelho: gerar o link ───────────────────────────────────────────────

  async checkout (device: OperationDevice, orderId: string, now = new Date()): Promise<OrderCheckoutResult> {
    if (!canStartCheckout(device.role)) throw new ForbiddenError(NOT_ALLOWED)
    const cfg = this.required()
    const order = ObjectId.isValid(orderId)
      ? await col(device.env, ORDERS).findOne({ _id: new ObjectId(orderId), restaurantId: device.restaurantId })
      : null
    if (!order) throw new NotFoundError('order', orderId)
    // A mesa só paga o próprio pedido; garçom e caixa, qualquer um.
    if (device.role === 'table' && order.createdBy?.accessId !== device.accessId) throw new ForbiddenError(NOT_ALLOWED)
    if (order.paid) throw new ConflictError(PAID)
    if (order.status === 'cancelled') throw new ConflictError(CANCELLED)
    if (!(await col(device.env, OPERATION_SETTINGS).findOne({ restaurantId: device.restaurantId }))) throw new ConflictError(SETTINGS_MISSING)

    const amountCents = Math.round(Number(order.total) * 100)
    const recent = await col(device.env, ORDER_PAYMENTS).findOne(
      { restaurantId: device.restaurantId, orderId: String(order._id), status: 'pending', amountCents, createdAt: { $gte: new Date(now.getTime() - REUSE_LINK_MS) } },
      { sort: { createdAt: -1 } },
    )
    if (recent?.checkoutUrl) return { checkoutUrl: String(recent.checkoutUrl) }

    const { token, liveMode } = await this.sellerToken(device.env, device.restaurantId, cfg, now)
    const paymentId = new ObjectId()
    await col(device.env, ORDER_PAYMENTS).insertOne({
      _id: paymentId,
      restaurantId: device.restaurantId,
      orderId: String(order._id),
      amountCents,
      status: 'pending',
      createdAt: now,
      createdBy: device.accessId,
      preferenceId: null,
      checkoutUrl: null,
      mpPaymentId: null,
    })
    const back = `${cfg.frontendUrl}/pedidos`
    const res = await this.http()(`${MP_API}/checkout/preferences`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', 'X-Idempotency-Key': String(paymentId) },
      body: JSON.stringify({
        items: (order.items as Document[]).map((i) => ({
          id: String(i.menuItemId),
          title: String(i.name),
          quantity: Number(i.qty),
          currency_id: 'BRL',
          unit_price: Number(i.unitPrice),
        })),
        external_reference: String(paymentId),
        metadata: { order_id: String(order._id), order_number: order.number },
        notification_url: `${cfg.apiUrl}/webhooks/mercadopago/orders?env=${encodeURIComponent(device.env)}&r=${encodeURIComponent(device.restaurantId)}`,
        back_urls: { success: back, pending: back, failure: back },
        auto_return: 'approved',
        // Na mesa o pagamento precisa ser na hora: sem boleto nem lotérica, e sem parcelar.
        payment_methods: { excluded_payment_types: [{ id: 'ticket' }, { id: 'atm' }], installments: 1 },
      }),
    })
    if (!res.ok) throw new ConflictError(`O Mercado Pago recusou criar o pagamento (HTTP ${res.status}). Tente de novo ou receba no caixa.`)
    const json = (await res.json()) as { id?: string, init_point?: string, sandbox_init_point?: string }
    const checkoutUrl = liveMode ? json.init_point : (json.sandbox_init_point ?? json.init_point)
    if (!json.id || !checkoutUrl) throw new ConflictError('O Mercado Pago não devolveu o link de pagamento. Tente de novo ou receba no caixa.')
    await col(device.env, ORDER_PAYMENTS).updateOne({ _id: paymentId }, { $set: { preferenceId: String(json.id), checkoutUrl } })
    return { checkoutUrl }
  }

  // ── Aviso do Mercado Pago (rota pública) ──────────────────────────────────

  /**
   * O aviso só serve de gatilho: o pagamento é SEMPRE reconsultado com o token do restaurante `restaurantId`, e só
   * vale se a referência é um link desse restaurante, o valor bate e o status é aprovado. Erro ao consultar o
   * Mercado Pago sobe (500) para ele tentar de novo; avisos que não valem nada respondem 200 com o motivo.
   */
  async webhook (env: string, restaurantId: string, request: WebhookRequest, now = new Date()): Promise<string> {
    const cfg = this.config()
    if (!cfg) return 'unavailable'
    const body = (request.body ?? {}) as { type?: string, data?: { id?: string | number } }
    const dataId = String(request.query['data.id'] ?? body.data?.id ?? '')
    const type = String(request.query.type ?? request.query.topic ?? body.type ?? '')
    if (cfg.webhookSecret) assertMercadoPagoSignature(cfg.webhookSecret, request, dataId)
    if (!dataId || type !== 'payment' || !restaurantId) return 'ignored'
    if (!(await col(env, MP_CONNECTIONS).findOne({ restaurantId }))) return 'not_connected'

    const { token } = await this.sellerToken(env, restaurantId, cfg, now)
    const res = await this.http()(`${MP_API}/v1/payments/${encodeURIComponent(dataId)}`, { headers: { Authorization: `Bearer ${token}` } })
    if (!res.ok) throw new Error(`Mercado Pago não devolveu o pagamento ${dataId} (HTTP ${res.status}).`)
    const p = (await res.json()) as { id: number | string, status?: string, transaction_amount?: number, currency_id?: string, external_reference?: string, payment_type_id?: string }
    const ref = String(p.external_reference ?? '')
    if (!ObjectId.isValid(ref)) return 'ignored'
    const payment = await col(env, ORDER_PAYMENTS).findOne({ _id: new ObjectId(ref), restaurantId })
    if (!payment) return 'ignored'
    const receipt = String(p.id)
    if (p.status !== 'approved') {
      await col(env, ORDER_PAYMENTS).updateOne({ _id: payment._id, status: 'pending' }, { $set: { lastStatus: p.status ?? null, updatedAt: now } })
      return p.status ?? 'pending'
    }
    if (p.currency_id !== 'BRL' || Math.round(Number(p.transaction_amount ?? 0) * 100) !== Number(payment.amountCents)) {
      return this.flag(env, restaurantId, payment, receipt, 'amount_mismatch', now)
    }
    const order = ObjectId.isValid(String(payment.orderId))
      ? await col(env, ORDERS).findOne({ _id: new ObjectId(String(payment.orderId)), restaurantId })
      : null
    if (!order) return this.flag(env, restaurantId, payment, receipt, 'order_missing', now)
    if (order.paid) {
      if (order.paid.receipt === receipt) return 'already_paid'
      // Pagou no caixa e também pelo Mercado Pago: o dono devolve um dos dois.
      return this.flag(env, restaurantId, payment, receipt, 'paid_twice', now)
    }
    if (order.status === 'cancelled') return this.flag(env, restaurantId, payment, receipt, 'order_cancelled', now)

    try {
      await settleOrder(env, restaurantId, order, { method: 'mercadopago', byName: 'Mercado Pago', receipt }, movementMethodOf(p.payment_type_id), `operation:${String(payment.createdBy)}`, now)
    } catch (err) {
      // Dois avisos ao mesmo tempo: só um marca; o outro confere quem ganhou.
      const again = await col(env, ORDERS).findOne({ _id: order._id })
      if (!(err instanceof ConflictError) || again?.paid?.receipt !== receipt) throw err
    }
    await col(env, ORDER_PAYMENTS).updateOne({ _id: payment._id }, { $set: { status: 'approved', mpPaymentId: receipt, approvedAt: now } })
    return 'approved'
  }

  /** Dinheiro que entrou mas não virou venda: fica registrado para o dono resolver (devolver no Mercado Pago). */
  private async flag (env: string, restaurantId: string, payment: Document, receipt: string, problem: string, now: Date): Promise<string> {
    await col(env, ORDER_PAYMENTS).updateOne({ _id: payment._id }, { $set: { status: 'needs_review', problem, mpPaymentId: receipt, updatedAt: now } })
    await recordPlatformLog(env, {
      kind: 'webhook',
      message: `Mercado Pago (pedido): pagamento ${receipt} aprovado sem virar venda (${problem})`,
      restaurantId,
      details: { provider: 'mercadopago-orders', problem, orderId: String(payment.orderId) },
    }, now)
    return problem
  }
}
