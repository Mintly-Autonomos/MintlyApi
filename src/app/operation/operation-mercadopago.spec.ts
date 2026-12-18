import { describe, expect, it, vi } from 'vitest'
import { decryptToken, encryptToken, movementMethodOf, sellerConfigFromEnv } from './operation-mercadopago'

const KEY = Buffer.alloc(32, 3)
const ENV = {
  MP_OAUTH_CLIENT_ID: ' 123 ',
  MP_OAUTH_CLIENT_SECRET: 'segredo',
  MP_OAUTH_REDIRECT_URI: 'https://app.mintly.test/mercado-pago/retorno',
  MP_TOKEN_KEY: KEY.toString('base64'),
}

describe('Mercado Pago do restaurante (parte 8b)', () => {
  it('token criptografado: volta igual, muda a cada vez e não abre com outra chave', () => {
    const a = encryptToken(KEY, 'APP_USR-1')
    const b = encryptToken(KEY, 'APP_USR-1')
    expect(a).not.toBe(b)
    expect(a).not.toContain('APP_USR')
    expect(decryptToken(KEY, a)).toBe('APP_USR-1')
    expect(() => decryptToken(Buffer.alloc(32, 4), a)).toThrow()
    expect(() => decryptToken(KEY, 'texto-puro')).toThrow('formato')
  })

  it('forma de pagamento da venda: só valores que a v1 já conhece', () => {
    expect(movementMethodOf('credit_card')).toBe('credit')
    expect(movementMethodOf('debit_card')).toBe('debit')
    expect(movementMethodOf('prepaid_card')).toBe('debit')
    expect(movementMethodOf('bank_transfer')).toBe('pix')
    expect(movementMethodOf('account_money')).toBe('digitalWallet')
    expect(movementMethodOf(undefined)).toBe('digitalWallet')
  })

  it('configuração: precisa das quatro variáveis e de uma chave de 32 bytes', () => {
    expect(sellerConfigFromEnv({})).toBeNull()
    expect(sellerConfigFromEnv({ ...ENV, MP_OAUTH_CLIENT_SECRET: '' })).toBeNull()
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    expect(sellerConfigFromEnv({ ...ENV, MP_TOKEN_KEY: Buffer.alloc(16).toString('base64') })).toBeNull()
    expect(warn).toHaveBeenCalled()
    warn.mockRestore()
    const cfg = sellerConfigFromEnv({ ...ENV, API_URL: 'https://api.mintly.test/', FRONTEND_URL: 'https://app.mintly.test/', MP_ORDERS_WEBHOOK_SECRET: ' s ' })
    expect(cfg).toMatchObject({ clientId: '123', apiUrl: 'https://api.mintly.test', frontendUrl: 'https://app.mintly.test', webhookSecret: 's' })
    expect(sellerConfigFromEnv(ENV)).toMatchObject({ apiUrl: 'http://localhost:3000', frontendUrl: 'http://localhost:4200', webhookSecret: undefined })
  })
})
