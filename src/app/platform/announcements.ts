import { ObjectId } from 'mongodb'
import { ANNOUNCEMENT_BELL_DAYS, UserRole, announcementCreateSchema } from 'mintly-lib'
import type { Announcement, UserNotification } from 'mintly-lib'
import { NotFoundError } from '../../core/errors/core/not-found-error'
import { ValidationError } from '../../core/errors/core/validation-error'
import { getEmailService } from '../../infrastructure/email/email-service'
import { NOTIFICATIONS, NOTIFICATION_READS, platformDb, recordPlatformAudit } from './platform-store'
import type { PlatformAdmin } from './platform-store'

const DAY_MS = 86_400_000

const toAnnouncement = (d: Record<string, any>): Announcement => ({
  _id: String(d._id),
  title: d.title,
  body: d.body,
  createdAt: d.createdAt,
  createdByName: d.createdByName,
  bell: !!d.bell,
  ...(d.email ? { email: { status: d.email.status, recipients: d.email.recipients, sent: d.email.sent, failed: d.email.failed } } : {}),
})

/** E-mails dos donos ativos de todos os restaurantes, menos os banidos (sem repetir). */
async function ownerEmails (env: string): Promise<string[]> {
  const banned = new Set((await platformDb(env).collection('restaurants').find({ ban: { $exists: true } }, { projection: { _id: 1 } }).toArray()).map((r) => String(r._id)))
  const owners = await platformDb(env).collection('users').find({ role: UserRole.Owner, status: 'active' }, { projection: { email: 1, restaurantId: 1 } }).toArray()
  return [...new Set(owners.filter((o) => !banned.has(String(o.restaurantId))).map((o) => String(o.email)))]
}

/**
 * Comunicados (fase 2, parte 6): o administrador escreve; vai por e-mail para os donos e/ou para o sininho de todo
 * mundo. O e-mail sai em segundo plano, um por vez; o painel acompanha pelos contadores enviados/falhos.
 */
export class AnnouncementService {
  /** Envio em andamento (os testes esperam por ele). */
  delivery: Promise<void> = Promise.resolve()

  async create (env: string, admin: PlatformAdmin, body: unknown, now: Date = new Date()): Promise<Announcement> {
    const data = announcementCreateSchema.parse(body)
    if (!data.email && !data.bell) throw new ValidationError('Escolha pelo menos um jeito de enviar: e-mail ou sininho.')
    const title = data.title.trim()
    const text = data.body.trim()
    const recipients = data.email ? await ownerEmails(env) : []
    const doc = {
      title,
      body: text,
      audience: 'all',
      bell: data.bell,
      createdAt: now,
      createdById: admin.id,
      createdByName: admin.name,
      ...(data.email ? { email: { status: recipients.length ? 'sending' : 'done', recipients: recipients.length, sent: 0, failed: 0 } } : {}),
    }
    const { insertedId } = await platformDb(env).collection(NOTIFICATIONS).insertOne(doc)
    await recordPlatformAudit(env, admin, 'announcement', undefined, { title, email: data.email, bell: data.bell, recipients: recipients.length }, now)
    if (recipients.length) this.delivery = this.deliver(env, insertedId, recipients, title, text)
    return toAnnouncement({ ...doc, _id: insertedId })
  }

  private async deliver (env: string, id: ObjectId, recipients: string[], title: string, body: string): Promise<void> {
    const col = platformDb(env).collection(NOTIFICATIONS)
    const email = getEmailService()
    for (const to of recipients) {
      let ok = false
      try {
        if (email.sendAnnouncement) {
          await email.sendAnnouncement(to, title, body)
          ok = true
        }
      } catch {
        ok = false
      }
      await col.updateOne({ _id: id }, { $inc: { [ok ? 'email.sent' : 'email.failed']: 1 } }).catch(() => null)
    }
    await col.updateOne({ _id: id }, { $set: { 'email.status': 'done' } }).catch(() => null)
  }

  async list (env: string): Promise<Announcement[]> {
    const docs = await platformDb(env).collection(NOTIFICATIONS).find({}).sort({ createdAt: -1 }).limit(50).toArray()
    return docs.map(toAnnouncement)
  }

  /** Comunicados do sininho (últimos 60 dias), com lido/não lido de quem pede. */
  async forUser (env: string, userId: string, now: Date = new Date()): Promise<UserNotification[]> {
    const docs = await platformDb(env).collection(NOTIFICATIONS)
      .find({ bell: true, createdAt: { $gte: new Date(now.getTime() - ANNOUNCEMENT_BELL_DAYS * DAY_MS) } })
      .sort({ createdAt: -1 }).limit(20).toArray()
    const ids = docs.map((d) => String(d._id))
    const reads = new Set((await platformDb(env).collection(NOTIFICATION_READS)
      .find({ userId, notificationId: { $in: ids } }, { projection: { notificationId: 1 } }).toArray()).map((r) => String(r.notificationId)))
    return docs.map((d) => ({ id: String(d._id), title: d.title, body: d.body, createdAt: d.createdAt, read: reads.has(String(d._id)) }))
  }

  async markRead (env: string, userId: string, id: string, now: Date = new Date()): Promise<void> {
    const doc = ObjectId.isValid(id) ? await platformDb(env).collection(NOTIFICATIONS).findOne({ _id: new ObjectId(id), bell: true }, { projection: { _id: 1 } }) : null
    if (!doc) throw new NotFoundError('notifications', id)
    await platformDb(env).collection(NOTIFICATION_READS).updateOne(
      { userId, notificationId: id },
      { $setOnInsert: { readAt: now } },
      { upsert: true },
    )
  }
}
