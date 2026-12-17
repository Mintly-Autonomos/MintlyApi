import { ObjectId } from 'mongodb'
import { MovementStatus, MovementStatusSource } from 'mintly-lib'
import MongoDBConnection from '../../../infrastructure/db/mongodb/mongodb-connection'
import { RequestContext } from '../../../core/context/request-context'
import { NotFoundError } from '../../../core/errors/core/not-found-error'
import { ConflictError } from '../../../core/errors/auth/conflict-error'
import { ValidationError } from '../../../core/errors/core/validation-error'
import { startOfLocalDay, toLocalDay, toLocalMonth } from '../../reports/shared/period'
import { Resource } from '../../../core/types/resource'
import { applyStatusTransition } from '../movement-status'
import { movementFromStorage } from '../financial-movement-repository'
import { stockStateOf, syncMovementStock } from '../../stock/movement-stock-sync'
import { assertCategoryAllowed, assertOwnCurrentMovement, hidesPersonnel, isOperationsOnly } from '../../auth/access-control'

const VALID = new Set<string>([MovementStatus.Pending, MovementStatus.Settled, MovementStatus.Cancelled])

/** Relógio do cliente adiantado não pode virar 400 ao mandar "agora". */
const FUTURE_TOLERANCE_MS = 5 * 60 * 1000

const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/
const HALF_DAY_MS = 12 * 60 * 60 * 1000

/**
 * `settledAt` informado pelo dono no PATCH de status. Ausente → `undefined`
 * (a transição usa agora). Inválido ou no futuro → 400: pagamento que ainda não
 * aconteceu não é liquidação.
 *
 * Só a data (`AAAA-MM-DD`, o que um seletor de data manda) é o DIA LOCAL do
 * pagamento: vira o meio-dia em São Paulo. Lida pelo `new Date`, seria a
 * meia-noite UTC — 21h do dia anterior — e o pagamento cairia um dia antes no
 * Fluxo de Caixa. O "futuro" desse formato também é por dia local.
 */
export function parseSettledAt (value: string | Date | undefined, now: Date): Date | undefined {
  if (value == null) return undefined
  if (typeof value === 'string' && DATE_ONLY.test(value)) {
    if (value > toLocalDay(now)) {
      throw new ValidationError('settledAt não pode estar no futuro.')
    }
    return new Date(startOfLocalDay(value).getTime() + HALF_DAY_MS)
  }
  const parsed = new Date(value)
  if (Number.isNaN(parsed.getTime())) {
    throw new ValidationError('settledAt inválido: informe uma data ISO.')
  }
  if (parsed.getTime() > now.getTime() + FUTURE_TOLERANCE_MS) {
    throw new ValidationError('settledAt não pode estar no futuro.')
  }
  return parsed
}

/**
 * Altera o status de uma movimentação (MIN-68), corrigindo o saldo da conta na
 * MESMA transação: **reverte o efeito do status antigo + aplica o novo**.
 * Ex.: pending→settled move do saldo previsto p/ o disponível; →cancelled
 * reverte tudo. Registra em `history[]`.
 *
 * QUALQUER chamada aqui carimba `statusSource: 'manual'` — inclusive a que
 * reafirma o status atual (trava contra o settler). Quem tem a palavra final é
 * o dono.
 */
export class ChangeMovementStatusUseCase {
  async execute (movementId: string, newStatus: string, ctx: RequestContext, options: { settledAt?: string | Date } = {}): Promise<any> {
    if (!VALID.has(newStatus)) {
      throw new ConflictError(`Status inválido: ${newStatus}.`)
    }
    const informedSettledAt = parseSettledAt(options.settledAt, new Date())
    if (!ObjectId.isValid(movementId)) {
      throw new NotFoundError(Resource.FinancialMovement, movementId)
    }

    const connection = MongoDBConnection.getInstance()
    const session = connection.getClient().startSession()
    const db = connection.getDatabase(ctx.env)

    try {
      let updated: any
      await session.withTransaction(async () => {
        const movements = db.collection('financial_movements')
        const accounts = db.collection('financial_accounts')

        const mov = await movements.findOne(
          { _id: new ObjectId(movementId), restaurantId: ctx.restaurantId },
          { session },
        )
        if (!mov) throw new NotFoundError(Resource.FinancialMovement, movementId)
        // E.3: Operação não mexe em movimentação de pessoal (nem marcar o salário como pago).
        if ((hidesPersonnel(ctx) || isOperationsOnly(ctx)) && ObjectId.isValid(String(mov.category?._id))) {
          const category = await db.collection('financial_categories').findOne({ _id: new ObjectId(String(mov.category._id)), restaurantId: ctx.restaurantId }, { session })
          assertCategoryAllowed(ctx, category)
        }
        // Problemas 23/11: Operação só marca pendente/pago ou cancela o próprio lançamento do mês atual.
        assertOwnCurrentMovement(ctx, mov, { currentMonth: toLocalMonth(new Date()), monthOf: toLocalMonth })

        // P1 — reafirmar o status ATUAL também é ação humana: é assim que o dono
        // TRAVA o movimento (ex.: sabe que o repasse do iFood não vai cair na data
        // e faz PATCH { status: 'pending' } para o settler não liquidá-lo). Antes
        // isto era um no-op silencioso: 200, `statusSource` continuava `auto` e o
        // settler liquidava na data assim mesmo. Carimba `manual` + auditoria, mas
        // NÃO toca no saldo — o status não mudou, não há impacto a reverter/aplicar.
        if (String(mov.status) === newStatus) {
          // Idempotente: se ja esta travado como manual NESTE status, reafirmar nao
          // muda nada de fato. Gravar de novo so empilharia `status:lock:*` identicos
          // no `history` (array embutido, sem limite no schema), soterrando a trilha
          // de auditoria real a cada reenvio de formulario ou retry de cliente.
          //
          // Exceção: reafirmar `settled` COM `settledAt` é o dono corrigindo
          // "quando paguei" — isso grava, senão ele recebe 200 e nada muda.
          const correctsSettledAt = newStatus === MovementStatus.Settled && informedSettledAt != null
          if (mov.statusSource === MovementStatusSource.Manual && !correctsSettledAt) {
            updated = movementFromStorage(mov as any)
            return
          }

          const now = new Date()
          const actor = ctx.userId ?? 'system'
          const entry = { at: now, by: actor, action: correctsSettledAt ? 'settledAt:corrected' : `status:lock:${newStatus}` }
          const $set: Record<string, unknown> = {
            statusSource: MovementStatusSource.Manual,
            'audit.updatedAt': now,
            'audit.updatedBy': actor,
          }
          if (correctsSettledAt) $set.settledAt = informedSettledAt
          await movements.updateOne(
            { _id: mov._id, restaurantId: ctx.restaurantId },
            { $set, $push: { history: entry } as any },
            { session },
          )
          // A resposta espelha o que ACABOU de ser gravado (history + audit), não o
          // documento lido antes do updateOne — payload stale mente para o cliente.
          updated = movementFromStorage({
            ...mov,
            statusSource: MovementStatusSource.Manual,
            ...(correctsSettledAt ? { settledAt: informedSettledAt } : {}),
            history: [...(Array.isArray(mov.history) ? mov.history : []), entry],
            audit: { ...(mov.audit ?? {}), updatedAt: now, updatedBy: actor },
          } as any)
          return
        }

        // P1 — ação HUMANA carimba `manual`: trava permanente, o settler nunca mais
        // reavalia este movimento por data. Quem tem a palavra final é o dono.
        const transition = await applyStatusTransition({
          movements,
          accounts,
          movement: mov,
          newStatus,
          actor: ctx.userId ?? 'system',
          statusSource: MovementStatusSource.Manual,
          session,
          now: new Date(),
          settledAt: informedSettledAt,
        })

        // Fase 2: venda cancelada devolve os insumos; saída de compra de insumos cancelada cancela a compra.
        await syncMovementStock(db, ctx, String(mov._id), stockStateOf(mov), stockStateOf(mov, newStatus), session)

        // Transferência (S3.2): o outro lado acompanha (cancelar um lado sem o outro tiraria dinheiro do nada).
        if (mov.transferId) {
          const partner = await movements.findOne(
            { restaurantId: ctx.restaurantId, transferId: mov.transferId, _id: { $ne: mov._id } },
            { session },
          )
          if (partner && String(partner.status) !== newStatus) {
            await applyStatusTransition({
              movements,
              accounts,
              movement: partner,
              newStatus,
              actor: ctx.userId ?? 'system',
              statusSource: MovementStatusSource.Manual,
              session,
              now: new Date(),
              settledAt: transition.settledAt,
            })
          }
        }

        updated = movementFromStorage({
          ...mov,
          status: newStatus,
          statusSource: MovementStatusSource.Manual,
          settledAt: transition.settledAt,
        } as any)
      })

      return updated
    } finally {
      await session.endSession()
    }
  }
}
