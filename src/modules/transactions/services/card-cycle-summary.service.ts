import { Injectable } from '@nestjs/common'
import { PrismaService } from '@/infrastructure/prisma/prisma.service'
import { decryptField } from '@/shared/crypto/field-cipher'
import {
  type AdjustmentInput,
  effectiveForCalendarMonth,
  effectiveForCycleTxn,
  formatMonthKey,
  roundMoney,
} from '@/modules/transactions/domain/effective-amount'

type CardCycleSummaryRow = {
  cardId: string
  cardKey: string
  issuer: string
  last4: string | null
  network: string | null
  statementCycleDay: number | null
  creditLimit: number | null
  cardStatus: string
  fullCardNumber: string | null
  cvv: string | null
  expiryDate: string | null
  variant: string | null
  latestStatementId: string | null
  latestStatementMonth: string | null
  cycleSpend: number
  effectiveCycleSpend: number
  /**
   * Spend of the cycle that just closed while its statement has not synced yet (0 otherwise).
   * Keeps that money in "to be billed" until the statement lands.
   */
  pendingClosedCycleSpend: number
  pendingClosedEffectiveCycleSpend: number
  adjustedAmount: number
  cycleStart: string
  cycleEnd: string
  txnCount: number
  statementTotal: number
  minDue: number
  status: string | null
  dueDate: string | null
  statementSyncMonth: string | null
  statementSyncPending: boolean
  missingLatestStatement: boolean
  canManualUpdate: boolean
  unsettledAmount: number
  /** Current calendar month (1st - last day) raw spend, for this card only. */
  calendarMonthSpend: number
  /** Current calendar month (1st - last day) effective spend (adjustments applied), for this card only. */
  calendarMonthEffectiveSpend: number
  /** This card's statement whose statementMonth is exactly the previous calendar month; 0 if none. */
  lastMonthStatementTotal: number
  trend: {
    pct: number | null
    direction: 'up' | 'down' | 'flat' | 'none'
  }
}

export type CardCycleSummaryResponse = {
  totalCycleSpend: number
  totalEffectiveCycleSpend: number
  calendarMonthSpend: number
  calendarMonthEffectiveSpend: number
  totalStatementDues: number
  totalUnsettled: number
  lastMonthStatementTotal: number
  cards: CardCycleSummaryRow[]
}

type BillingWindow = {
  start: Date
  endExclusive: Date
}

type CalendarMonthByCardEntry = {
  rawSpend: number
  effectiveSpend: number
}

@Injectable()
export class CardCycleSummaryService {
  constructor(private readonly prisma: PrismaService) {}

  async getSummary(tenantId: string): Promise<CardCycleSummaryResponse> {
    const now = new Date()
    const cards = await this.prisma.card.findMany({
      where: { tenantId, status: { not: 'DELETED' } },
      select: {
        id: true,
        cardKey: true,
        issuer: true,
        last4: true,
        network: true,
        statementCycleDay: true,
        creditLimit: true,
        status: true,
        fullCardNumberEnc: true,
        cvvEnc: true,
        expiryDate: true,
        variant: true,
      },
      orderBy: { cardKey: 'asc' },
    })

    if (!cards.length) {
      return {
        totalCycleSpend: 0,
        totalEffectiveCycleSpend: 0,
        calendarMonthSpend: 0,
        calendarMonthEffectiveSpend: 0,
        totalStatementDues: 0,
        totalUnsettled: 0,
        lastMonthStatementTotal: 0,
        cards: [],
      }
    }

    const cardIds = cards.map((card) => card.id)

    const latestStatements = await this.prisma.statement.findMany({
      where: { tenantId, cardId: { in: cardIds } },
      select: {
        id: true,
        cardId: true,
        dueDate: true,
        minimumAmountDue: true,
        totalAmountDue: true,
        status: true,
        statementSyncMonth: true,
        statementMonth: true,
      },
      orderBy: [{ cardId: 'asc' }, { statementMonth: 'desc' }, { createdAt: 'desc' }],
    })

    const latestByCardId = new Map<string, (typeof latestStatements)[number]>()
    for (const statement of latestStatements) {
      if (!latestByCardId.has(statement.cardId)) latestByCardId.set(statement.cardId, statement)
    }

    const calendarMonthByCard = await this.computeCalendarMonthByCard(tenantId, cardIds, now)
    const lastMonthStatementByCard = await this.getLastMonthStatementByCard(tenantId, cardIds, now)

    const rows: CardCycleSummaryRow[] = []

    for (const card of cards) {
      const cycleDay = this.resolveCycleDay(card.statementCycleDay)
      const latest = latestByCardId.get(card.id) ?? null
      const statementSyncMonth = latest?.statementSyncMonth ?? null
      const statementSyncPending = this.isStatementSyncPending(cycleDay, statementSyncMonth, now)
      const cycleWindow = this.getCycleWindow(now, cycleDay)
      const settled = await this.aggregateCardSpend(card.id, tenantId, cycleWindow)
      const cycleTransactions = await this.findTransactionsWithAdjustments(card.id, tenantId, cycleWindow)
      const effectiveCycleSpend = roundMoney(
        cycleTransactions.reduce(
          (sum, transaction) =>
            sum + effectiveForCycleTxn(Number(transaction.amount), this.mapAdjustment(transaction.adjustment)),
          0,
        ),
      )
      const cycleDayPassed = now.getDate() >= cycleDay
      let pendingClosedCycleSpend = 0
      let pendingClosedEffectiveCycleSpend = 0
      if (statementSyncPending && cycleDayPassed) {
        const closedWindow: BillingWindow = {
          start: new Date(now.getFullYear(), now.getMonth() - 1, cycleDay),
          endExclusive: cycleWindow.start,
        }
        const closed = await this.aggregateCardSpend(card.id, tenantId, closedWindow)
        const closedTxns = await this.findTransactionsWithAdjustments(card.id, tenantId, closedWindow)
        pendingClosedCycleSpend = closed.sumAmount
        pendingClosedEffectiveCycleSpend = roundMoney(
          closedTxns.reduce(
            (sum, transaction) =>
              sum + effectiveForCycleTxn(Number(transaction.amount), this.mapAdjustment(transaction.adjustment)),
            0,
          ),
        )
      }
      // "Unsettled" = this cycle's spend so far, shown under that label only while we
      // haven't yet seen a confirming statement for it (statementSyncPending). It's the
      // same figure as cycleSpend/settled - not some separate reconciliation amount -
      // it's just flagging "this total isn't statement-confirmed yet" to the user.
      const unsettledAmount = statementSyncPending ? settled.sumAmount : 0
      const statementTotal = latest ? Number(latest.totalAmountDue) : 0
      const minDue = latest ? Number(latest.minimumAmountDue) : 0
      const trendPct =
        statementTotal > 0 ? Number((((settled.sumAmount - statementTotal) / statementTotal) * 100).toFixed(1)) : null
      const calendarMonth = calendarMonthByCard.get(card.id) ?? { rawSpend: 0, effectiveSpend: 0 }

      rows.push({
        cardId: card.id,
        cardKey: card.cardKey,
        issuer: card.issuer,
        last4: card.last4,
        network: card.network,
        statementCycleDay: card.statementCycleDay,
        creditLimit: card.creditLimit == null ? null : Number(card.creditLimit),
        cardStatus: card.status,
        fullCardNumber: this.decryptOrNull(card.fullCardNumberEnc),
        cvv: this.decryptOrNull(card.cvvEnc),
        expiryDate: card.expiryDate,
        variant: card.variant,
        latestStatementId: latest?.id ?? null,
        latestStatementMonth: latest?.statementMonth ?? null,
        cycleSpend: settled.sumAmount,
        effectiveCycleSpend,
        pendingClosedCycleSpend,
        pendingClosedEffectiveCycleSpend,
        adjustedAmount: roundMoney(Math.max(0, settled.sumAmount - effectiveCycleSpend)),
        cycleStart: this.formatDate(cycleWindow.start),
        cycleEnd: this.formatDate(new Date(cycleWindow.endExclusive.getTime() - 86_400_000)),
        txnCount: settled.txnCount,
        statementTotal,
        minDue,
        status: latest?.status ?? null,
        dueDate: latest ? this.formatDate(latest.dueDate) : null,
        statementSyncMonth,
        statementSyncPending,
        missingLatestStatement: !latest,
        canManualUpdate: !latest || statementSyncPending,
        unsettledAmount,
        calendarMonthSpend: calendarMonth.rawSpend,
        calendarMonthEffectiveSpend: calendarMonth.effectiveSpend,
        lastMonthStatementTotal: lastMonthStatementByCard.get(card.id) ?? 0,
        trend: {
          pct: trendPct,
          direction: this.getTrendDirection(trendPct),
        },
      })
    }

    const totalCycleSpend = rows.reduce((sum, row) => sum + row.cycleSpend, 0)
    const totalEffectiveCycleSpend = roundMoney(rows.reduce((sum, row) => sum + row.effectiveCycleSpend, 0))
    const calendarMonthSpend = roundMoney(rows.reduce((sum, row) => sum + row.calendarMonthSpend, 0))
    const calendarMonthEffectiveSpend = roundMoney(
      rows.reduce((sum, row) => sum + row.calendarMonthEffectiveSpend, 0),
    )
    const totalStatementDues = rows.reduce((sum, row) => sum + row.statementTotal, 0)
    const totalUnsettled = rows.reduce((sum, row) => sum + row.unsettledAmount, 0)
    const lastMonthStatementTotal = rows.reduce((sum, row) => sum + row.lastMonthStatementTotal, 0)

    return {
      totalCycleSpend,
      totalEffectiveCycleSpend,
      calendarMonthSpend,
      calendarMonthEffectiveSpend,
      totalStatementDues,
      totalUnsettled,
      lastMonthStatementTotal,
      cards: rows,
    }
  }

  /**
   * Per-card current calendar month (1st - last day) spend, both raw and effective.
   * A single query drives both the per-card breakdown (Wallet card tiles) and the
   * aggregate totals returned from getSummary - avoids a second round trip.
   */
  private async computeCalendarMonthByCard(
    tenantId: string,
    cardIds: string[],
    now: Date,
  ): Promise<Map<string, CalendarMonthByCardEntry>> {
    const monthKey = formatMonthKey(now)
    const monthStart = new Date(now.getFullYear(), now.getMonth(), 1)
    const monthEndExclusive = new Date(now.getFullYear(), now.getMonth() + 1, 1)
    const amortizeWindowStart = new Date(now.getFullYear(), now.getMonth() - 60, 1)
    const transactions = await this.prisma.transaction.findMany({
      where: {
        tenantId,
        cardId: { in: cardIds },
        txnDate: {
          gte: amortizeWindowStart,
          lt: monthEndExclusive,
        },
      },
      select: {
        cardId: true,
        amount: true,
        txnDate: true,
        adjustment: {
          select: {
            type: true,
            personalShare: true,
            amortizeMonths: true,
          },
        },
      },
    })

    const byCard = new Map<string, CalendarMonthByCardEntry>()
    for (const cardId of cardIds) byCard.set(cardId, { rawSpend: 0, effectiveSpend: 0 })

    for (const transaction of transactions) {
      const entry = byCard.get(transaction.cardId)
      if (!entry) continue
      const transactionDate = new Date(transaction.txnDate)
      const amount = Number(transaction.amount)
      if (transactionDate >= monthStart && transactionDate < monthEndExclusive) {
        entry.rawSpend += amount
      }
      entry.effectiveSpend += effectiveForCalendarMonth(
        amount,
        transactionDate,
        monthKey,
        this.mapAdjustment(transaction.adjustment),
      )
    }

    for (const entry of byCard.values()) {
      entry.rawSpend = roundMoney(entry.rawSpend)
      entry.effectiveSpend = roundMoney(entry.effectiveSpend)
    }
    return byCard
  }

  /**
   * Per-card statement whose statementMonth is exactly the previous calendar
   * month (not "latest per card" - a card's own latest statement may already
   * be for the running month once its cycle day has passed). Stable for the
   * whole month: it only flips over on the 1st.
   */
  private async getLastMonthStatementByCard(
    tenantId: string,
    cardIds: string[],
    now: Date,
  ): Promise<Map<string, number>> {
    const previousMonthKey = this.formatMonth(new Date(now.getFullYear(), now.getMonth() - 1, 1))
    const statements = await this.prisma.statement.findMany({
      where: { tenantId, cardId: { in: cardIds }, statementMonth: previousMonthKey },
      select: { cardId: true, totalAmountDue: true },
    })
    const byCard = new Map<string, number>()
    for (const statement of statements) {
      byCard.set(statement.cardId, (byCard.get(statement.cardId) ?? 0) + Number(statement.totalAmountDue))
    }
    return byCard
  }

  private async findTransactionsWithAdjustments(cardId: string, tenantId: string, window: BillingWindow) {
    return this.prisma.transaction.findMany({
      where: {
        tenantId,
        cardId,
        txnDate: {
          gte: window.start,
          lt: window.endExclusive,
        },
      },
      select: {
        amount: true,
        txnDate: true,
        adjustment: {
          select: {
            type: true,
            personalShare: true,
            amortizeMonths: true,
          },
        },
      },
    })
  }

  private mapAdjustment(adjustment: {
    type: string
    personalShare: unknown
    amortizeMonths: number | null
  } | null): AdjustmentInput | null {
    if (!adjustment) return null
    if (adjustment.type === 'SPLIT') {
      return { type: 'SPLIT', personalShare: Number(adjustment.personalShare ?? 0) }
    }
    if (adjustment.type === 'EXCLUDE') return { type: 'EXCLUDE' }
    if (adjustment.type === 'AMORTIZE') {
      return { type: 'AMORTIZE', amortizeMonths: adjustment.amortizeMonths }
    }
    return null
  }

  private async aggregateCardSpend(cardId: string, tenantId: string, window: BillingWindow): Promise<{
    sumAmount: number
    txnCount: number
  }> {
    const agg = await this.prisma.transaction.aggregate({
      where: {
        tenantId,
        cardId,
        txnDate: {
          gte: window.start,
          lt: window.endExclusive,
        },
      },
      _sum: { amount: true },
      _count: { _all: true },
    })
    return {
      sumAmount: Number(agg._sum.amount ?? 0),
      txnCount: Number(agg._count._all ?? 0),
    }
  }

  private resolveCycleDay(value: number | null): number {
    if (!value || value < 1 || value > 31) return 17
    return Math.floor(value)
  }

  private getCycleWindow(now: Date, cycleDay: number): BillingWindow {
    const endExclusive = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1)
    const todayDom = now.getDate()
    if (todayDom >= cycleDay) {
      const start = new Date(now.getFullYear(), now.getMonth(), cycleDay)
      return { start, endExclusive }
    }
    const start = new Date(now.getFullYear(), now.getMonth() - 1, cycleDay)
    return { start, endExclusive }
  }

  private isStatementSyncPending(cycleDay: number, syncMonth: string | null, now: Date): boolean {
    if (!syncMonth) return true
    if (now.getDate() < cycleDay) return false
    return syncMonth.localeCompare(this.formatMonth(now)) < 0
  }

  private formatMonth(date: Date): string {
    return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}`
  }

  /**
   * Formats using LOCAL (Asia/Kolkata, per process.env.TZ) date components, not UTC.
   * cycleWindow.start/endExclusive are built with the local Date(y,m,d) constructor,
   * so an IST-midnight instant is e.g. Sept 14 00:00 IST == Sept 13 18:30 UTC.
   * `.toISOString().slice(0,10)` would render that as "2026-09-13" - a day early -
   * silently desyncing cycleStart/cycleEnd from the (correct) raw-instant spend
   * aggregation elsewhere in this service. Local getters avoid that entirely.
   */
  private formatDate(date: Date): string {
    const y = date.getFullYear()
    const m = String(date.getMonth() + 1).padStart(2, '0')
    const d = String(date.getDate()).padStart(2, '0')
    return `${y}-${m}-${d}`
  }

  private getTrendDirection(pct: number | null): 'up' | 'down' | 'flat' | 'none' {
    if (pct == null) return 'none'
    if (pct > 0) return 'up'
    if (pct < 0) return 'down'
    return 'flat'
  }

  private decryptOrNull(value: string | null): string | null {
    if (!value) return null
    try {
      return decryptField(value)
    } catch {
      return null
    }
  }
}
