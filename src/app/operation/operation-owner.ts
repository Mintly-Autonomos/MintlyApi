import { ObjectId } from 'mongodb'
import { CategoryType } from 'mintly-lib'
import type { OperationAccessCreateRequest, OperationAccessWithPin, OperationSettingsRequest, RestaurantOperationView } from 'mintly-lib'
import { ConflictError } from '../../core/errors/auth/conflict-error'
import { NotFoundError } from '../../core/errors/core/not-found-error'
import { ValidationError } from '../../core/errors/core/validation-error'
import { restaurantCode } from '../accounting/accounting-links'
import { col, OPERATION_ACCESSES, OPERATION_SETTINGS, pinKey, randomPin, toAccessPublic } from './operation-store'

/** Aparelhos ativos por restaurante (folga para um salão grande, sem deixar crescer sem fim). */
export const MAX_ACCESSES = 60

/** Lado do dono, em Minha conta → Equipe → Aparelhos de pedidos. */
export class OperationOwner {
  async view (env: string, restaurantId: string): Promise<RestaurantOperationView> {
    const [code, accesses, settings] = await Promise.all([
      restaurantCode(env, restaurantId),
      col(env, OPERATION_ACCESSES).find({ restaurantId, active: true }).sort({ createdAt: 1 }).toArray(),
      col(env, OPERATION_SETTINGS).findOne({ restaurantId }),
    ])
    return {
      code,
      accesses: accesses.map(toAccessPublic),
      settings: settings ? { accountId: String(settings.accountId), categoryId: String(settings.categoryId) } : null,
    }
  }

  /** Grava um PIN novo, sem repetir o de outro aparelho ativo do restaurante (índice único). */
  private async withNewPin (env: string, restaurantId: string, write: (key: string) => Promise<void>): Promise<string> {
    for (let attempt = 0; ; attempt++) {
      const pin = randomPin()
      try {
        await write(pinKey(restaurantId, pin))
        return pin
      } catch (err: any) {
        if (err?.code !== 11000 || attempt >= 4) throw err
      }
    }
  }

  async createAccess (env: string, restaurantId: string, ownerId: string, body: OperationAccessCreateRequest, now = new Date()): Promise<OperationAccessWithPin> {
    const table = body.table?.trim() || null
    if (body.role === 'table' && !table) throw new ValidationError('Informe a mesa deste aparelho.')
    const count = await col(env, OPERATION_ACCESSES).countDocuments({ restaurantId, active: true })
    if (count >= MAX_ACCESSES) throw new ConflictError(`O restaurante já tem ${MAX_ACCESSES} aparelhos. Desconecte algum antes de criar outro.`)
    const doc = {
      _id: new ObjectId(),
      restaurantId,
      role: body.role,
      name: body.name.trim(),
      table: body.role === 'table' ? table : null,
      active: true,
      createdAt: now,
      createdBy: ownerId,
      lastSeenAt: null,
    }
    const pin = await this.withNewPin(env, restaurantId, async (key) => {
      await col(env, OPERATION_ACCESSES).insertOne({ ...doc, pinKey: key })
    })
    return { access: toAccessPublic(doc), pin }
  }

  private async activeAccess (env: string, restaurantId: string, accessId: string) {
    const doc = ObjectId.isValid(accessId)
      ? await col(env, OPERATION_ACCESSES).findOne({ _id: new ObjectId(accessId), restaurantId, active: true })
      : null
    if (!doc) throw new NotFoundError('operation_access', accessId)
    return doc
  }

  /** PIN novo: o antigo deixa de entrar; quem já está logado continua. */
  async newPin (env: string, restaurantId: string, accessId: string): Promise<OperationAccessWithPin> {
    const doc = await this.activeAccess(env, restaurantId, accessId)
    const pin = await this.withNewPin(env, restaurantId, async (key) => {
      await col(env, OPERATION_ACCESSES).updateOne({ _id: doc._id }, { $set: { pinKey: key } })
    })
    return { access: toAccessPublic(doc), pin }
  }

  /** Desconecta o aparelho: cai na próxima chamada (cada chamada confere o acesso no banco). */
  async revoke (env: string, restaurantId: string, ownerId: string, accessId: string, now = new Date()): Promise<RestaurantOperationView> {
    const doc = await this.activeAccess(env, restaurantId, accessId)
    await col(env, OPERATION_ACCESSES).updateOne(
      { _id: doc._id },
      { $set: { active: false, revokedAt: now, revokedBy: ownerId }, $unset: { pinKey: '' } },
    )
    return this.view(env, restaurantId)
  }

  /** Conta que recebe (ativa) e categoria de receita (ativa) das vendas dos pedidos. */
  async saveSettings (env: string, restaurantId: string, body: OperationSettingsRequest): Promise<RestaurantOperationView> {
    const find = (name: string, id: string) =>
      ObjectId.isValid(id) ? col(env, name).findOne({ _id: new ObjectId(id), restaurantId }) : Promise.resolve(null)
    const [account, category] = await Promise.all([find('financial_accounts', body.accountId), find('financial_categories', body.categoryId)])
    if (account?.status !== 'active') throw new ValidationError('Escolha uma conta ativa para receber as vendas dos pedidos.')
    if (category?.status !== 'active' || category.type !== CategoryType.Revenue || category.systemKey) {
      throw new ValidationError('Escolha uma categoria de receita ativa para as vendas dos pedidos.')
    }
    await col(env, OPERATION_SETTINGS).updateOne(
      { restaurantId },
      { $set: { accountId: body.accountId, categoryId: body.categoryId, updatedAt: new Date() } },
      { upsert: true },
    )
    return this.view(env, restaurantId)
  }
}
