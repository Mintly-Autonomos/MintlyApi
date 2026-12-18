import MongoDBConnection from '../../src/infrastructure/db/mongodb/mongodb-connection'
import { hashPassword } from '../../src/app/auth/password-hash'
import { normalizeEmail } from '../../src/app/auth/normalize-email'
import { PLATFORM_USERS } from '../../src/app/platform/platform-store'
import { PLATFORM_ADMIN_ROLE } from 'mintly-lib'

/**
 * Cria (ou atualiza a senha de) uma conta do painel do administrador do sistema (fase 2, parte 6). Não há cadastro
 * pela tela: só quem tem acesso ao banco cria. Rodar uma vez por ambiente (staging e prod são bancos diferentes).
 *
 * Uso (a senha vai por variável, para não ficar no histórico do terminal como argumento):
 *   PLATFORM_ENV=staging PLATFORM_ADMIN_EMAIL=voce@mintly.com.br PLATFORM_ADMIN_NAME="Seu nome" \
 *   PLATFORM_ADMIN_PASSWORD=... npm run db:create-platform-admin
 *
 * Para desativar alguém: PLATFORM_ADMIN_DISABLE=1 com o e-mail (sem senha).
 */
async function main (): Promise<void> {
  const env = process.env.PLATFORM_ENV?.trim()
  const email = normalizeEmail(process.env.PLATFORM_ADMIN_EMAIL ?? '')
  const name = process.env.PLATFORM_ADMIN_NAME?.trim() ?? ''
  const password = process.env.PLATFORM_ADMIN_PASSWORD ?? ''
  const disable = process.env.PLATFORM_ADMIN_DISABLE === '1'
  if (!env) throw new Error('Defina PLATFORM_ENV (ex.: staging ou prod).')
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) throw new Error('PLATFORM_ADMIN_EMAIL inválido.')

  const connection = MongoDBConnection.getInstance()
  await connection.connect()
  try {
    const col = connection.getDatabase(env).collection(PLATFORM_USERS)
    await col.createIndex({ email: 1 }, { unique: true })
    if (disable) {
      const r = await col.updateOne({ email }, { $set: { status: 'inactive', updatedAt: new Date() } })
      console.log(r.matchedCount ? `Conta ${email} desativada em ${env}.` : `Nenhuma conta ${email} em ${env}.`)
      return
    }
    if (name.length < 2) throw new Error('PLATFORM_ADMIN_NAME é obrigatório.')
    if (password.length < 10) throw new Error('PLATFORM_ADMIN_PASSWORD precisa de pelo menos 10 caracteres.')
    const now = new Date()
    await col.updateOne(
      { email },
      {
        $set: { name, email, passwordHash: hashPassword(password), role: PLATFORM_ADMIN_ROLE, status: 'active', failedAttempts: 0, updatedAt: now },
        $unset: { blockedUntil: '' },
        $setOnInsert: { createdAt: now },
      },
      { upsert: true },
    )
    console.log(`Conta do painel pronta: ${email} em ${env}.`)
  } finally {
    await connection.disconnect()
  }
}

main().catch((error) => {
  console.error(error)
  process.exit(1)
})
