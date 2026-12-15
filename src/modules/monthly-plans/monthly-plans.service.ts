import { Inject, Injectable } from '@nestjs/common'
import { Prisma } from '@prisma/client'
import { UpsertMonthlyPlanDto } from '@/modules/monthly-plans/dto/upsert-monthly-plan.dto'
import {
  IMonthlyPlanRepository,
  MONTHLY_PLAN_REPOSITORY,
} from '@/modules/monthly-plans/domain/repositories/monthly-plan.repository'
import { z } from 'zod'
import {
  normalizeCustomExpenses,
  normalizeGoalPayments,
  normalizeLoanPayments,
} from '@/modules/monthly-plans/plan-normalizers'
import { aggregatePlans, computeStash, planStash } from '@/modules/monthly-plans/plan-aggregates'
import { PrismaService } from '@/infrastructure/prisma/prisma.service'
import { FdLedgerService } from '@/modules/fd-ledger/fd-ledger.service'
import { InvestmentsService } from '@/modules/investments/investments.service'

const banksSchema = z.record(z.string(), z.number().finite())

@Injectable()
export class MonthlyPlansService {
  constructor(
    @Inject(MONTHLY_PLAN_REPOSITORY) private readonly repository: IMonthlyPlanRepository,
    private readonly prisma: PrismaService,
    private readonly fdLedger: FdLedgerService,
    private readonly investments: InvestmentsService,
  ) {}

  private normalizeLoanPayments(items: unknown) {
    return normalizeLoanPayments(items)
  }

  private normalizeGoalPayments(items: unknown) {
    return normalizeGoalPayments(items)
  }

  private normalizeCustomExpenses(items: unknown) {
    return normalizeCustomExpenses(items)
  }

  private normalizeBanks(value: unknown): Record<string, number> {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return {}
    return banksSchema.safeParse(value).success ? (value as Record<string, number>) : {}
  }

  list(tenantId: string) {
    return this.repository.listByTenant(tenantId)
  }

  getCurrent(tenantId: string, month: number, year: number) {
    return this.repository.findCurrent(tenantId, month, year)
  }

  async getOutlook(tenantId: string, period: string) {
    const plans = await this.repository.listByTenant(tenantId)
    const allowed = new Set(this.resolvePeriodMonths(period).map(({ month, year }) => `${year}-${month}`))
    return plans.filter((plan) => allowed.has(`${plan.year}-${plan.month}`))
  }

  async getDashboardSummary(tenantId: string) {
    const [plans, settings, activeLoans, brokenGoalsSummary, fdSummary, investmentSummary, loggedDeductions] = await Promise.all([
      this.repository.listByTenant(tenantId),
      this.prisma.pftSetting.findFirst({ where: { tenantId } }),
      this.prisma.loan.findMany({
        where: { tenantId, status: 'ACTIVE' },
        select: {
          id: true,
          name: true,
          principal: true,
          emi: true,
          rate: true,
          startDate: true,
          tenureMonths: true,
          status: true,
          createdAt: true,
        },
      }),
      this.prisma.goalLedgerEntry.aggregate({
        where: { tenantId, kind: 'BREAK' },
        _sum: { amount: true },
      }),
      this.fdLedger.summarize(tenantId),
      this.investments.summarize(tenantId),
      this.prisma.stashDeduction.aggregate({ where: { tenantId }, _sum: { amount: true } }),
    ])
    const brokenGoalsRupees = Number(brokenGoalsSummary._sum.amount ?? 0)

    const currentDate = new Date()
    const currentMonth = currentDate.getMonth() + 1
    const currentYear = currentDate.getFullYear()
    const currentPlan = plans.find((plan) => plan.month === currentMonth && plan.year === currentYear) ?? null

    const totals = aggregatePlans(plans, (value) => this.fdLedger.normalizePacket(value))
    const { paidByLoanId } = totals

    const goalsTotal = Math.max(0, totals.goalsFunded - brokenGoalsRupees)
    const soldInvestments = investmentSummary.soldMfRupees + investmentSummary.soldStocksRupees

    // Stash is the single cash pot: each month's remainder (can be negative), FD/goal breaks and
    // investment sales fill it; manual deductions draw from it.
    const stash = computeStash({
      planStash: totals.totalStash,
      openingBalance: Number(settings?.prevLiquidBalance ?? 0),
      brokenFdRupees: fdSummary.brokenFdRupees,
      brokenGoalsRupees,
      investmentSales: soldInvestments,
      deductions: Number(settings?.stashDeductions ?? 0) + Number(loggedDeductions._sum.amount ?? 0),
    })

    const fd = fdSummary.fdBalance
    // "Savings" corpus = money earmarked in goals and locked in FDs (cash lives in stash).
    const liquid = goalsTotal + fd
    const stocks = investmentSummary.stocksBalance
    const mf = investmentSummary.mfBalance
    const investment = investmentSummary.investmentBalance
    const corpusTotal = liquid + investment
    const loanRemainingTotal = activeLoans.reduce((sum, loan) => {
      const principal = Number(loan.principal ?? 0)
      const paid = Number(paidByLoanId[loan.id] ?? 0)
      return sum + Math.max(0, principal - paid)
    }, 0)

    return {
      currentPlan,
      corpus: {
        goalsTotal,
        brokenGoals: brokenGoalsRupees,
        fd,
        liquid,
        stocks,
        mf,
        investment,
        total: corpusTotal,
        },
      stash: {
        totalAccumulated: stash.inflows,
        deductions: stash.deductions,
        balance: stash.balance,
        sources: stash.sources,
      },
      fd: {
        remainingPackets: fdSummary.remainingPackets,
        balance: fdSummary.fdBalance,
        brokenRupees: fdSummary.brokenFdRupees,
        lots: fdSummary.lots,
      },
      loans: {
        activeLoans: activeLoans.map((loan) => ({
          id: loan.id,
          name: loan.name,
          principal: Number(loan.principal ?? 0),
          emi: Number(loan.emi ?? 0),
          rate: Number(loan.rate ?? 0),
          startDate: loan.startDate.toISOString(),
          tenureMonths: Number(loan.tenureMonths ?? 0),
          status: loan.status,
          createdAt: loan.createdAt.toISOString(),
        })),
        paidByLoanId,
        remainingTotal: loanRemainingTotal,
      },
    }
  }

  async upsert(tenantId: string, actorId: string, dto: UpsertMonthlyPlanDto) {
    return this.repository.runInTransaction(async (tx) => {
      const mergedCustomExpenses = this.normalizeCustomExpenses(dto.customExpenses ?? [])
      const fd = dto.fd === undefined ? undefined : this.fdLedger.normalizePacket(dto.fd)

      const existing = await this.repository.findCurrent(tenantId, dto.month, dto.year)
      const pick = <K extends keyof UpsertMonthlyPlanDto>(key: K) =>
        dto[key] === undefined ? (existing as Record<string, unknown> | null)?.[key as string] : dto[key]
      // Stash is derived: income minus every outflow, recomputed from the merged plan on each write.
      const stash = planStash(
        {
          salary: pick('salary'),
          otherSources: pick('otherSources'),
          rent: pick('rent'),
          cook: pick('cook'),
          bills: pick('bills'),
          otherExpenses: pick('otherExpenses'),
          sipMf: pick('sipMf'),
          stocks: pick('stocks'),
          fd: fd ?? existing?.fd,
          loanPayments: pick('loanPayments'),
          goalPayments: pick('goalPayments'),
          customExpenses: dto.customExpenses === undefined ? existing?.customExpenses : dto.customExpenses,
        },
        (value) => this.fdLedger.normalizePacket(value),
      )

      const updateData: Prisma.MonthlyPlanUpdateInput = {
          rent: dto.rent,
          cook: dto.cook,
          sipMf: dto.sipMf,
          bills: dto.bills,
          basicCcSpent: dto.basicCcSpent,
          loanPayments:
            dto.loanPayments === undefined
              ? undefined
              : this.normalizeLoanPayments(dto.loanPayments) as never,
          goalPayments:
            dto.goalPayments === undefined
              ? undefined
              : this.normalizeGoalPayments(dto.goalPayments) as never,
          stocks: dto.stocks,
          fd: fd as Prisma.InputJsonValue | undefined,
          savings: 0,
          stash,
          otherExpenses: dto.otherExpenses,
          customExpenses: mergedCustomExpenses as never,
          salary: dto.salary,
          otherSources: dto.otherSources,
          banks: this.normalizeBanks(dto.banks) as never,
          remarks: dto.remarks,
          updatedBy: actorId,
        }
      const createData: Prisma.MonthlyPlanCreateInput = {
          tenantId,
          month: dto.month,
          year: dto.year,
          rent: dto.rent ?? 0,
          cook: dto.cook ?? 0,
          sipMf: dto.sipMf ?? 0,
          bills: dto.bills ?? 0,
          basicCcSpent: dto.basicCcSpent ?? 0,
          loanPayments: this.normalizeLoanPayments(dto.loanPayments ?? []) as never,
          goalPayments: this.normalizeGoalPayments(dto.goalPayments ?? []) as never,
          stocks: dto.stocks ?? 0,
          fd: (fd ?? { amount: 0, quantity: 0 }) as Prisma.InputJsonValue,
          savings: 0,
          stash,
          otherExpenses: dto.otherExpenses ?? 0,
          customExpenses: this.normalizeCustomExpenses(dto.customExpenses ?? []) as never,
          salary: dto.salary ?? 0,
          otherSources: dto.otherSources ?? 0,
          banks: this.normalizeBanks(dto.banks) as never,
          remarks: dto.remarks ?? '',
          createdBy: actorId,
          updatedBy: actorId,
        }
      await this.investments.lockAndValidatePlanWrite(
        tenantId,
        dto.year,
        dto.month,
        dto.sipMf,
        dto.stocks,
        tx.transaction,
      )
      const saved = await tx.upsertMonthlyPlan({
        tenantId,
        month: dto.month,
        year: dto.year,
        update: updateData,
        create: createData,
      })
      await this.fdLedger.syncContribution(
        tenantId,
        actorId,
        dto.year,
        dto.month,
        this.fdLedger.normalizePacket(saved.fd),
        tx.transaction,
      )
      return saved
    })
  }

  private resolvePeriodMonths(period: string): Array<{ month: number; year: number }> {
    if (period === '__L12M__') return this.last12Months()
    if (period.endsWith('_H1') || period.endsWith('_H2')) {
      const half = period.slice(-2) as 'H1' | 'H2'
      return this.fiscalYearMonths(period.slice(0, -3), half)
    }
    return this.fiscalYearMonths(period)
  }

  private last12Months(): Array<{ month: number; year: number }> {
    const now = new Date()
    const out: Array<{ month: number; year: number }> = []
    for (let i = 11; i >= 0; i -= 1) {
      const date = new Date(now.getFullYear(), now.getMonth() - i, 1)
      out.push({ month: date.getMonth() + 1, year: date.getFullYear() })
    }
    return out
  }

  private fiscalYearMonths(fiscalYear: string, half?: 'H1' | 'H2'): Array<{ month: number; year: number }> {
    const match = /^FY(\d{2})-(\d{2})$/.exec(fiscalYear)
    if (!match) return []
    const startYear = 2000 + Number(match[1])
    const out: Array<{ month: number; year: number }> = []
    for (let i = 0; i < 12; i += 1) {
      const date = new Date(startYear, 3 + i, 1)
      out.push({ month: date.getMonth() + 1, year: date.getFullYear() })
    }
    if (half === 'H1') return out.slice(0, 6)
    if (half === 'H2') return out.slice(6, 12)
    return out
  }
}
