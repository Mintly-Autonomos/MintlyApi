import { ObjectId } from 'mongodb'
import {
  allocateExtraCosts,
  formatStockQty,
  itemUnitCosts,
  MovementDirection,
  PURCHASE_UNIT_LABEL,
  STOCK_UNIT_LABEL,
  roundMoney,
  StockMoveKind,
  StockPurchaseStatus,
  stockPurchaseInsertSchema,
  toBaseQty,
  RecordStatus,
  CounterpartyKind,
} from 'mintly-lib'
import type { StockPurchaseInsertRequest, StockUnit } from 'mintly-lib'
import MongoDBConnection from '../../infrastructure/db/mongodb/mongodb-connection'
import { RequestContext } from '../../core/context/request-context'
import { ValidationError } from '../../core/errors/core/validation-error'
import { ConflictError } from '../../core/errors/auth/conflict-error'
import { RegisterMovementUseCase } from '../financial-movement/use-cases/register-movement.use-case'
import { loadStockItem, recordStockMove, refreshStockItem, STOCK_LOTS, STOCK_PURCHASES } from './stock-service'

const brl = (n: number) => n.toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' })

/**
 * Compra de insumos (fatia 1 da fase 2). Numa transação só:
 *  1. confere os insumos (do restaurante, ativos, unidade compatível);
 *  2. calcula o custo de cada item: valor ÷ quantidade, com frete e transporte rateados pelo valor;
 *  3. cria um lote por item (com o vencimento dele), o histórico e atualiza o saldo e o custo médio;
 *  4. por padrão, lança a SAÍDA em Movimentações (itens + frete + transporte), com as mesmas regras de qualquer
 *     saída (conta ativa, categoria permitida ao perfil, saldo da conta).
 *
 * Se qualquer passo falhar, nada fica gravado.
 */
export class RegisterStockPurchaseUseCase {
  constructor (private readonly registerMovement = new RegisterMovementUseCase()) {}

  async execute (rawBody: unknown, ctx: RequestContext): Promise<{ purchase: Record<string, any>; movementId?: string }> {
    const body = stockPurchaseInsertSchema.parse(rawBody ?? {}) as StockPurchaseInsertRequest
    const registerMovement = body.registerMovement !== false
    const extra = roundMoney(body.freight + body.transportCost)
    const itemsTotal = roundMoney(body.items.reduce((s, i) => s + i.total, 0))
    const total = roundMoney(itemsTotal + extra)

    if (registerMovement) {
      if (!body.accountId || !body.categoryId || !body.paymentMethod) {
        throw new ValidationError('Escolha a conta, a categoria e a forma de pagamento para lançar a compra em Movimentações.')
      }
      if (total <= 0) {
        throw new ValidationError('A compra está sem valor. Informe o valor gasto ou registre sem lançar em Movimentações.')
      }
    }
    const ids = body.items.map((i) => i.stockItemId)
    if (new Set(ids).size !== ids.length) {
      throw new ValidationError('O mesmo insumo aparece duas vezes na compra. Junte as quantidades numa linha só, ou registre lotes com vencimentos diferentes em compras separadas.')
    }

    const connection = MongoDBConnection.getInstance()
    const db = connection.getDatabase(ctx.env)
    const session = connection.getClient().startSession()
    const supplierName = body.supplierName?.trim() || undefined
    const note = body.note?.trim() || undefined

    try {
      let result: { purchase: Record<string, any>; movementId?: string } | undefined
      await session.withTransaction(async () => {
        // 1. Insumos e conversão para a unidade-base.
        const resolved: Array<{ item: Record<string, any>; qtyBase: number }> = []
        for (const input of body.items) {
          const item = await loadStockItem(db, ctx, input.stockItemId, session)
          if (item.status !== RecordStatus.Active) {
            throw new ConflictError(`O insumo "${item.name}" está inativo. Reative-o antes de registrar a compra.`)
          }
          const qtyBase = toBaseQty(input.qty, input.purchaseUnit, item.unit as StockUnit)
          if (qtyBase == null || qtyBase <= 0) {
            throw new ValidationError(`"${item.name}" é controlado por ${STOCK_UNIT_LABEL[item.unit as StockUnit].toLowerCase()}: a compra não pode ser em ${PURCHASE_UNIT_LABEL[input.purchaseUnit]}.`)
          }
          resolved.push({ item, qtyBase })
        }

        // 2. Custos.
        const shares = allocateExtraCosts(body.items.map((i) => i.total), extra)
        const purchaseId = new ObjectId()
        const now = new Date()
        const audit = { createdAt: now, updatedAt: now, createdBy: ctx.userId, updatedBy: ctx.userId }

        // 3. Lotes, histórico e cache do insumo.
        const storedItems: Array<Record<string, any>> = []
        for (const [idx, input] of body.items.entries()) {
          const { item, qtyBase } = resolved[idx]!
          const share = shares[idx] ?? 0
          const { unitCost, unitCostNoFreight } = itemUnitCosts(input.total, share, qtyBase)
          const lotId = new ObjectId()
          const itemId = String(item._id)
          await db.collection(STOCK_LOTS).insertOne({
            _id: lotId,
            restaurantId: ctx.restaurantId,
            stockItemId: itemId,
            purchaseId: String(purchaseId),
            qtyInitial: qtyBase,
            qtyRemaining: qtyBase,
            unitCost,
            unitCostNoFreight,
            ...(input.expiresAt ? { expiresAt: input.expiresAt } : {}),
            receivedAt: body.date,
            ...(supplierName ? { supplierName } : {}),
            audit,
          }, { session })
          await recordStockMove(db, ctx, {
            stockItemId: itemId,
            kind: StockMoveKind.Purchase,
            qty: qtyBase,
            value: input.total + share,
            lots: [{ lotId: String(lotId), qty: qtyBase, unitCost }],
            refId: String(purchaseId),
            date: body.date,
          }, session)
          await refreshStockItem(db, ctx, itemId, session, { lastUnitCost: unitCost, lastPurchaseAt: body.date })
          storedItems.push({
            stockItemId: itemId,
            name: item.name,
            unit: item.unit,
            qty: input.qty,
            purchaseUnit: input.purchaseUnit,
            qtyBase,
            total: roundMoney(input.total),
            extraCost: share,
            unitCost,
            unitCostNoFreight,
            ...(input.expiresAt ? { expiresAt: input.expiresAt } : {}),
            ...(input.note?.trim() ? { note: input.note.trim() } : {}),
            lotId: String(lotId),
          })
        }

        // 4. Saída em Movimentações (mesma transação).
        let movementId: string | undefined
        if (registerMovement) {
          const lines = storedItems.map((i) => `${i.name}: ${formatStockQty(i.qtyBase, i.unit)} por ${brl(i.total)}`)
          if (body.freight > 0) lines.push(`Frete: ${brl(body.freight)}`)
          if (body.transportCost > 0) lines.push(`Transporte: ${brl(body.transportCost)}`)
          const movement = await this.registerMovement.execute({
            direction: MovementDirection.Out,
            title: supplierName ? `Compra de insumos: ${supplierName}` : 'Compra de insumos',
            grossValue: total,
            date: (rawBody as any)?.date ?? body.date,
            ...(body.dueDate ? { dueDate: body.dueDate } : {}),
            accountId: body.accountId!,
            categoryId: body.categoryId!,
            ...(body.subcategoryId ? { subcategoryId: body.subcategoryId } : {}),
            paymentMethod: body.paymentMethod!,
            ...(body.status ? { status: body.status } : {}),
            ...(supplierName ? { counterparty: { name: supplierName, kind: CounterpartyKind.Supplier } } : {}),
            description: lines.join('\n').slice(0, 500),
            // A compra é uma ação explícita da tela de estoque: não é clique duplo.
            confirmDuplicate: true,
          }, ctx, session)
          movementId = String(movement._id)
          // Campo opcional novo: a v1 ignora; a tela de Movimentações da v2 mostra "ver compra no estoque".
          await db.collection('financial_movements').updateOne(
            { _id: new ObjectId(movementId), restaurantId: ctx.restaurantId },
            { $set: { stockPurchaseId: String(purchaseId) } },
            { session },
          )
        }

        const purchase = {
          _id: purchaseId,
          restaurantId: ctx.restaurantId,
          date: body.date,
          ...(supplierName ? { supplierName } : {}),
          items: storedItems,
          itemsTotal,
          freight: roundMoney(body.freight),
          transportCost: roundMoney(body.transportCost),
          total,
          ...(movementId ? { movementId } : {}),
          status: StockPurchaseStatus.Active,
          ...(note ? { note } : {}),
          audit,
        }
        await db.collection(STOCK_PURCHASES).insertOne(purchase, { session })
        result = { purchase, ...(movementId ? { movementId } : {}) }
      })
      return result!
    } finally {
      await session.endSession()
    }
  }
}
