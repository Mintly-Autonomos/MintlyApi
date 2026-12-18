import { ObjectId } from 'mongodb'
import { financialMovementSchema, MovementStatus, MovementStatusSource, platformFeePercent } from 'mintly-lib'
import MongoDBConnection from '../../../infrastructure/db/mongodb/mongodb-connection'
import { RequestContext } from '../../../core/context/request-context'
import { NotFoundError } from '../../../core/errors/core/not-found-error'
import { ConflictError } from '../../../core/errors/auth/conflict-error'
import { Resource } from '../../../core/types/resource'
import { computeSnapshot, balanceImpact, defaultStatus, resolveDueDate, shouldRecomputeStatus, resolveSettledAt, resolveMovementSubcategory } from '../movement-rules'
import { applyBalanceImpact } from '../movement-balance'
import { movementToStorage, movementFromStorage } from '../financial-movement-repository'
import { MovementItemRequest, resolveMovementItems } from '../movement-items'
import { stockStateOf, syncMovementStock } from '../../stock/movement-stock-sync'
import { toBusinessDate, toLocalMonth } from '../../reports/shared/period'
import { assertNotSystemCategory } from '../system-categories'
import { resolveSaleFields, SaleFields } from '../sale-fields'
import { assertCategoryAllowed, assertOwnCurrentMovement } from '../../auth/access-control'

export interface UpdateMovementInput {
  title?: string
  grossValue?: number
  date?: string | Date
  /** `null` limpa o vencimento (passa a ser à vista). Ausente = não mexer. */
  dueDate?: string | Date | null
  paymentMethod?: string
  status?: string
  accountId?: string
  categoryId?: string
  counterparty?: { name: string; kind: string; refId?: string }
  fiscalNote?: string
  description?: string
  /** Troca a lista de pratos; lista vazia remove; ausente mantém. */
  items?: MovementItemRequest[]
  /** Fatia 5: `null` remove; ausente mantém (a menos que a categoria mude). */
  subcategoryId?: string | null
  /** Fatia 5: `null` remove (volta ao canal efetivo); ausente mantém. */
  channel?: string | null
  /** S3.4: `null` remove; ausente mantém. Só em entrada. */
  saleTime?: string | null
  /** S3.4: `null` volta ao padrão (1 venda); ausente mantém. Só em entrada. */
  salesCount?: number | null
}

const num = (v: any): number => Number((v ?? 0).toString())

const VALID_STATUS = new Set<string>([MovementStatus.Pending, MovementStatus.Settled, MovementStatus.Cancelled])

/**
 * Edita uma movimentação (MIN-68). Alterações em valor/conta/status (e demais
 * campos) recalculam fee/net/data-prevista e corrigem o saldo na MESMA
 * transação: **reverte o efeito antigo (na conta antiga) + aplica o novo (na
 * conta nova)** — retroativo resolve sozinho. `direction` é imutável.
 */
export class UpdateMovementUseCase {
  async execute (movementId: string, changes: UpdateMovementInput, ctx: RequestContext): Promise<any> {
    if (!ObjectId.isValid(movementId)) {
      throw new NotFoundError(Resource.FinancialMovement, movementId)
    }
    if (changes.status != null && !VALID_STATUS.has(changes.status)) {
      throw new ConflictError(`Status inválido: ${changes.status}.`)
    }

    const connection = MongoDBConnection.getInstance()
    const session = connection.getClient().startSession()
    const db = connection.getDatabase(ctx.env)

    try {
      let updated: any
      await session.withTransaction(async () => {
        const movements = db.collection('financial_movements')
        const accounts = db.collection('financial_accounts')
        const categories = db.collection('financial_categories')

        const mov = await movements.findOne(
          { _id: new ObjectId(movementId), restaurantId: ctx.restaurantId },
          { session },
        )
        if (!mov) throw new NotFoundError(Resource.FinancialMovement, movementId)
        if (mov.transferId) {
          throw new ConflictError('Transferência não se edita: cancele e faça outra (os dois lados são cancelados juntos).')
        }
        const currentCategory = ObjectId.isValid(String(mov.category?._id))
          ? await categories.findOne({ _id: new ObjectId(String(mov.category._id)), restaurantId: ctx.restaurantId }, { session })
          : null
        if (currentCategory?.systemKey) {
          throw new ConflictError('O saldo inicial se muda na própria conta (Contas financeiras > editar).')
        }
        assertCategoryAllowed(ctx, currentCategory)
        // Problemas 23/11 (decisão do Nathan): Operação só altera o próprio lançamento, e só no mês atual.
        assertOwnCurrentMovement(ctx, mov, {
          currentMonth: toLocalMonth(new Date()),
          monthOf: toLocalMonth,
          newDate: changes.date ? toBusinessDate(changes.date) : null,
        })

        const direction = mov.direction as string // imutável
        const oldAccountId = String(mov.account._id)
        const newAccountId = changes.accountId ?? oldAccountId

        // Conta nova (viva) — necessária p/ recalcular fee/net e snapshot.
        if (!ObjectId.isValid(newAccountId)) throw new NotFoundError(Resource.FinancialAccount, newAccountId)
        const account = await accounts.findOne({ _id: new ObjectId(newAccountId), restaurantId: ctx.restaurantId }, { session })
        if (!account) throw new NotFoundError(Resource.FinancialAccount, newAccountId)
        if (changes.accountId && changes.accountId !== oldAccountId && account.status !== 'active') {
          throw new ConflictError('Conta inativa não pode receber lançamentos financeiros.')
        }

        // Categoria nova (viva), se trocada.
        let categorySnap = mov.category
        let categoryDoc: any = null
        if (changes.categoryId) {
          if (!ObjectId.isValid(changes.categoryId)) throw new NotFoundError(Resource.FinancialCategory, changes.categoryId)
          const cat = await categories.findOne({ _id: new ObjectId(changes.categoryId), restaurantId: ctx.restaurantId }, { session })
          if (!cat) throw new NotFoundError(Resource.FinancialCategory, changes.categoryId)
          assertNotSystemCategory(cat)
          categorySnap = { _id: String(cat._id), name: cat.name, type: cat.type }
          categoryDoc = cat
          assertCategoryAllowed(ctx, cat)
        }

        // Fatia 5: subcategoria segue a regra pura; o documento da categoria
        // atual só é lido quando há subcategoria nova para validar.
        const categoryChanged = changes.categoryId != null && changes.categoryId !== String(mov.category?._id)
        if (!categoryDoc && changes.subcategoryId) {
          categoryDoc = await categories.findOne({ _id: new ObjectId(String(mov.category._id)), restaurantId: ctx.restaurantId }, { session })
        }
        const subcategory = resolveMovementSubcategory({
          category: categoryDoc ?? {},
          current: mov.subcategory ?? undefined,
          categoryChanged,
          requested: changes.subcategoryId,
        })
        const channel = changes.channel !== undefined ? changes.channel : mov.channel

        const newGross = changes.grossValue ?? num(mov.grossValue)
        // Fase 2: a saída de uma compra de insumos tem o valor da compra (itens + frete): mudar só aqui desencontraria
        // do custo dos lotes.
        if (mov.stockPurchaseId && Math.abs(newGross - num(mov.grossValue)) >= 0.005) {
          throw new ConflictError('Esta saída veio de uma compra de insumos: o valor dela é o da compra. Para mudar, cancele a compra em Estoque e registre de novo.')
        }
        // Dia novo informado: meio-dia em São Paulo, como no cadastro (ver `toBusinessDate`).
        const newDate = changes.date ? toBusinessDate(changes.date) : new Date(mov.date)

        // P3 — snapshot congelado: a edição reaproveita a taxa/prazo gravados no
        // movimento, para que editar um campo inócuo (ex.: título) não re-precifique
        // o líquido com a taxa ATUAL da conta. EXCEÇÃO: se o usuário TROCOU a conta,
        // não existe snapshot aplicável à conta nova — vale a taxa/prazo vivos dela.
        const accountChanged = changes.accountId != null && changes.accountId !== oldAccountId

        const isManual = mov.statusSource === MovementStatusSource.Manual

        // Status explícito no payload só "vence" quando REALMENTE muda o status.
        // Um front que reenvia o formulário inteiro no save manda o status ATUAL
        // junto — isso não pode ser lido como intenção de mexer no status (nem
        // travar o settler, nem neutralizar o recomputo abaixo).
        const statusExplicitlyChanged = changes.status != null && changes.status !== mov.status

        // S3.3: trocar a forma de pagamento (débito → crédito) troca a taxa pela da conta para a forma nova.
        const newPaymentMethod = changes.paymentMethod ?? mov.paymentMethod
        const methodChanged = changes.paymentMethod != null && changes.paymentMethod !== mov.paymentMethod
        const frozenFee = accountChanged
          ? undefined
          : {
            percent: methodChanged
              ? platformFeePercent(account as any, newPaymentMethod)
              : mov.feePercentApplied != null ? num(mov.feePercentApplied) : undefined,
            settlementDays: mov.settlementDaysApplied != null ? Number(mov.settlementDaysApplied) : undefined,
            settlementRule: mov.settlementRuleApplied ?? undefined,
          }

        const snapshot = computeSnapshot({
          direction: direction as any,
          grossValue: newGross,
          date: newDate,
          account: account as any,
          fee: frozenFee,
          paymentMethod: newPaymentMethod,
        })

        const now = new Date()
        const history = Array.isArray(mov.history) ? [...mov.history] : []
        history.push({ at: now, by: ctx.userId ?? 'system', action: 'update' })

        // M1 — vencimento do documento resultante. `'dueDate' in changes`
        // distingue "não enviado" de "enviado null": o null é como o dono diz que
        // aquele lançamento passou a ser à vista.
        //
        // `storedWasComputed` é o que separa os dois tipos de vencimento. Só
        // entrada de plataforma grava `settlementDaysApplied` (ou `settlementRuleApplied`, nas
        // regras por dia da semana/mês), então a presença de um deles significa "esta data foi derivada do repasse daquela conta" — e ela
        // tem que sumir quando o movimento sai de lá. Um vencimento informado pelo
        // dono é do lançamento e sobrevive a qualquer troca de conta.
        const newDueDate = resolveDueDate({
          informed: 'dueDate' in changes
            ? (changes.dueDate == null ? null : toBusinessDate(changes.dueDate))
            : undefined,
          computed: snapshot.dueDate,
          stored: mov.dueDate != null ? new Date(mov.dueDate) : undefined,
          storedWasComputed: mov.settlementDaysApplied != null || mov.settlementRuleApplied != null,
        })

        // P8 — o status acompanha o vencimento quando ele passa a existir ou deixa
        // de existir. Nos dois sentidos: mover para conta plataforma faz nascer
        // vencimento e devolve o lançamento a `pending`; mover de volta apaga o
        // vencimento e ele volta a `settled`. Mudar só a DATA não mexe no status —
        // corrigir o vencimento de um boleto não pago não pode marcá-lo como pago.
        const recomputeStatus = shouldRecomputeStatus({
          hadDueDate: mov.dueDate != null,
          hasDueDate: newDueDate != null,
          isManual,
          statusExplicitlyChanged,
          currentStatus: mov.status,
        })

        const statusByRules = recomputeStatus ? defaultStatus({ dueDate: newDueDate }) : mov.status
        const newStatus = statusExplicitlyChanged ? changes.status! : statusByRules

        // statusSource: editar um campo inócuo NÃO tira o movimento do alcance do
        // settler. Só carimba `manual` se ESTA edição mexeu no status (ação humana
        // explícita); caso contrário preserva a origem já gravada (ausente =
        // `auto`, docs anteriores a este campo).
        const statusSource = statusExplicitlyChanged
          ? MovementStatusSource.Manual
          : (mov.statusSource ?? MovementStatusSource.Auto)

        // Documento reconstruído (preserva imutáveis + history + audit.createdAt).
        const newDoc: Record<string, any> = {
          restaurantId: ctx.restaurantId,
          direction,
          title: changes.title ?? mov.title,
          status: newStatus,
          statusSource,
          date: newDate,
          grossValue: newGross,
          feeValue: snapshot.feeValue,
          netValue: snapshot.netValue,
          account: { _id: String(account._id), name: account.name, type: account.type },
          category: categorySnap,
          paymentMethod: changes.paymentMethod ?? mov.paymentMethod,
          origin: mov.origin,
          history,
          audit: {
            createdAt: mov.audit?.createdAt ?? now,
            createdBy: mov.audit?.createdBy,
            updatedAt: now,
            updatedBy: ctx.userId,
          },
        }
        if (snapshot.feePercentApplied != null) newDoc.feePercentApplied = snapshot.feePercentApplied
        if (snapshot.settlementDaysApplied != null) newDoc.settlementDaysApplied = snapshot.settlementDaysApplied
        if (snapshot.settlementRuleApplied != null) newDoc.settlementRuleApplied = snapshot.settlementRuleApplied
        if (newDueDate != null) newDoc.dueDate = newDueDate
        // Mudança explícita de status é ação humana (agora); recompute pela regra
        // segue o lançamento (newDate). Quem continua liquidada preserva o que tinha
        // — exceto o à vista, cujo settledAt É a data do lançamento: corrigir a
        // data move o dia em que o dinheiro mexeu. Um settledAt diferente da data
        // foi informado pelo dono e fica.
        const previousSettledAt = mov.settledAt != null ? new Date(mov.settledAt) : undefined
        const settledAtFollowsDate = previousSettledAt != null &&
          mov.dueDate == null && newDueDate == null &&
          previousSettledAt.getTime() === new Date(mov.date).getTime()
        const settledAt = resolveSettledAt({
          newStatus,
          previousStatus: mov.status,
          previousSettledAt: settledAtFollowsDate ? newDate : previousSettledAt,
          fallback: statusExplicitlyChanged ? now : newDate,
        })
        if (settledAt != null) newDoc.settledAt = settledAt
        const counterparty = changes.counterparty ?? mov.counterparty
        if (counterparty) newDoc.counterparty = counterparty
        const fiscalNote = changes.fiscalNote ?? mov.fiscalNote
        if (fiscalNote) newDoc.fiscalNote = fiscalNote
        const description = changes.description ?? mov.description
        if (description) newDoc.description = description
        // Pratos: ausente mantém o que já estava; lista nova é resolvida contra o cardápio (um prato que
        // já estava na venda e saiu do cardápio depois pode ficar); lista vazia remove.
        if (changes.items !== undefined) {
          const resolved = await resolveMovementItems({
            db,
            restaurantId: ctx.restaurantId ?? '',
            items: changes.items,
            session,
            keepInactive: new Set<string>((mov.items ?? []).map((i: any) => String(i.menuItemId))),
          })
          if (resolved.length > 0) newDoc.items = resolved
        } else if (mov.items?.length) {
          newDoc.items = mov.items
        }
        if (subcategory) newDoc.subcategory = subcategory
        if (channel != null) newDoc.channel = channel
        Object.assign(newDoc, resolveSaleFields({ direction, current: mov as SaleFields, saleTime: changes.saleTime, salesCount: changes.salesCount }))

        // Validação Sapphire do doc resultante (categoria×direção, limites...).
        financialMovementSchema.parse(newDoc)

        // Correção de saldo: reverte o efeito antigo na conta ANTIGA, aplica o novo na NOVA.
        const oldImpact = balanceImpact({ direction: direction as any, status: mov.status, grossValue: num(mov.grossValue), netValue: num(mov.netValue) })
        const newImpact = balanceImpact({ direction: direction as any, status: newStatus, grossValue: newGross, netValue: snapshot.netValue })
        await applyBalanceImpact(accounts, new ObjectId(oldAccountId), ctx.restaurantId, oldImpact, -1, session, now)
        await applyBalanceImpact(accounts, new ObjectId(newAccountId), ctx.restaurantId, newImpact, 1, session, now)

        // Fase 2: o vínculo com a compra de insumos não está no schema da v1; passa adiante como estava.
        if (mov.stockPurchaseId) newDoc.stockPurchaseId = mov.stockPurchaseId
        // Parte 8a: a venda de um pedido continua ligada a ele (e continua sem mexer no estoque).
        if (mov.orderId) newDoc.orderId = mov.orderId

        const storageDoc = movementToStorage(newDoc)
        await movements.replaceOne({ _id: mov._id }, storageDoc as any, { session })

        // Fase 2: pratos ou status mudaram → o estoque acompanha (devolve o que saiu e baixa de novo).
        await syncMovementStock(db, ctx, String(mov._id), stockStateOf(mov), stockStateOf(newDoc, newStatus), session)

        updated = movementFromStorage({ ...(storageDoc as any), _id: mov._id })
      })

      return updated
    } finally {
      await session.endSession()
    }
  }
}
