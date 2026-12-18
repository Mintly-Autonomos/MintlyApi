import { ObjectId } from 'mongodb'
import { normalizeSupplyName, partnerSupplierCreateSchema, partnerSupplierUpdateSchema } from 'mintly-lib'
import type { PartnerSupplierRow } from 'mintly-lib'
import { ConflictError } from '../../core/errors/auth/conflict-error'
import { NotFoundError } from '../../core/errors/core/not-found-error'
import { ValidationError } from '../../core/errors/core/validation-error'
import { PARTNER_SUPPLIERS } from '../stock/smart-purchases-query'
import { platformDb, recordPlatformAudit } from './platform-store'
import type { PlatformAdmin } from './platform-store'

const col = (env: string) => platformDb(env).collection(PARTNER_SUPPLIERS)
const clean = (v: string | undefined | null) => String(v ?? '').trim().replace(/\s+/g, ' ')

const toRow = (d: Record<string, any>): PartnerSupplierRow => ({
  _id: String(d._id),
  name: d.name,
  ...(d.uf ? { uf: d.uf } : {}),
  ...(d.city ? { city: d.city } : {}),
  ...(d.note ? { note: d.note } : {}),
  active: !!d.active,
  createdAt: d.audit?.createdAt,
})

/** Fornecedores parceiros (fase 2, parte 6): o selo "recomendado pelo Mintly" das compras inteligentes. */
export class PartnerSuppliersAdmin {
  async list (env: string): Promise<PartnerSupplierRow[]> {
    const docs = await col(env).find({}).sort({ active: -1, name: 1 }).toArray()
    return docs.map(toRow)
  }

  /** Mesmo nome (sem acento/maiúscula) na mesma UF e cidade não pode repetir. */
  private async assertUnique (env: string, name: string, uf: string | undefined, city: string | undefined, exceptId?: ObjectId): Promise<void> {
    const same = await col(env).find(exceptId ? { _id: { $ne: exceptId } } : {}, { projection: { name: 1, uf: 1, city: 1 } }).toArray()
    const key = (n: string, u?: string, c?: string) => `${normalizeSupplyName(n)}|${u}|${normalizeSupplyName(c)}`
    if (same.some((d) => key(d.name, d.uf, d.city) === key(name, uf, city))) {
      throw new ConflictError('Esse fornecedor já está cadastrado para essa região.')
    }
  }

  async create (env: string, admin: PlatformAdmin, body: unknown, now: Date = new Date()): Promise<PartnerSupplierRow> {
    const data = partnerSupplierCreateSchema.parse(body)
    const name = clean(data.name)
    const city = clean(data.city) || undefined
    const note = clean(data.note) || undefined
    if (name.length < 2) throw new ValidationError('Informe o nome do fornecedor.')
    if (city && !data.uf) throw new ValidationError('Escolha a UF da cidade.')
    await this.assertUnique(env, name, data.uf, city)
    const doc = {
      name,
      ...(data.uf ? { uf: data.uf } : {}),
      ...(city ? { city } : {}),
      ...(note ? { note } : {}),
      active: true,
      audit: { createdAt: now, updatedAt: now, createdBy: admin.id, updatedBy: admin.id },
    }
    const { insertedId } = await col(env).insertOne(doc)
    await recordPlatformAudit(env, admin, 'partnerSupplierCreate', undefined, { name }, now)
    return toRow({ ...doc, _id: insertedId })
  }

  /** Atualiza; `null` em uf/city/note apaga (sem UF, a cidade também sai). */
  async update (env: string, admin: PlatformAdmin, id: string, body: unknown, now: Date = new Date()): Promise<PartnerSupplierRow> {
    const raw = (body ?? {}) as Record<string, unknown>
    const cleared = ['uf', 'city', 'note'].filter((k) => raw[k] === null)
    const data = partnerSupplierUpdateSchema.parse(Object.fromEntries(Object.entries(raw).filter(([, v]) => v !== null)))
    const current = ObjectId.isValid(id) ? await col(env).findOne({ _id: new ObjectId(id) }) : null
    if (!current) throw new NotFoundError('partner_suppliers', id)

    const name = data.name !== undefined ? clean(data.name) : current.name
    const uf = cleared.includes('uf') ? undefined : data.uf ?? current.uf
    const city = cleared.includes('uf') || cleared.includes('city') ? undefined : (data.city !== undefined ? clean(data.city) || undefined : current.city)
    const note = cleared.includes('note') ? undefined : (data.note !== undefined ? clean(data.note) || undefined : current.note)
    if (name.length < 2) throw new ValidationError('Informe o nome do fornecedor.')
    if (city && !uf) throw new ValidationError('Escolha a UF da cidade.')
    await this.assertUnique(env, name, uf, city, current._id)

    const set: Record<string, unknown> = { name, 'audit.updatedAt': now, 'audit.updatedBy': admin.id }
    const unset: Record<string, ''> = {}
    for (const [k, v] of Object.entries({ uf, city, note })) {
      if (v === undefined) unset[k] = ''
      else set[k] = v
    }
    if (data.active !== undefined) set.active = data.active
    await col(env).updateOne({ _id: current._id }, { $set: set, ...(Object.keys(unset).length ? { $unset: unset } : {}) })
    await recordPlatformAudit(env, admin, 'partnerSupplierUpdate', undefined, { name, ...(data.active !== undefined ? { active: data.active } : {}) }, now)
    return toRow({ ...current, ...set, ...Object.fromEntries(Object.keys(unset).map((k) => [k, undefined])), audit: current.audit })
  }
}
