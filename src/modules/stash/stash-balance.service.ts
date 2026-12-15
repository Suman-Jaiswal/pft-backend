import { Injectable } from '@nestjs/common'
import { PrismaService } from '@/infrastructure/prisma/prisma.service'
import { FdLedgerService, type FdSummary } from '@/modules/fd-ledger/fd-ledger.service'
import { InvestmentsService } from '@/modules/investments/investments.service'
import { aggregatePlans, computeStash, type StashBreakdown } from '@/modules/monthly-plans/plan-aggregates'

export type StashSummary = {
  stash: StashBreakdown
  fdSummary: FdSummary
  brokenGoalsRupees: number
}

/** Computes the stash balance for a tenant (shared by dashboard, settings and Deduct). */
@Injectable()
export class StashBalanceService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly fdLedger: FdLedgerService,
    private readonly investments: InvestmentsService,
  ) {}

  async summarize(tenantId: string): Promise<StashSummary> {
    const [plans, settings, brokenGoals, fdSummary, investmentSummary, loggedDeductions] = await Promise.all([
      this.prisma.monthlyPlan.findMany({ where: { tenantId } }),
      this.prisma.pftSetting.findFirst({ where: { tenantId } }),
      this.prisma.goalLedgerEntry.aggregate({ where: { tenantId, kind: 'BREAK' }, _sum: { amount: true } }),
      this.fdLedger.summarize(tenantId),
      this.investments.summarize(tenantId),
      this.prisma.stashDeduction.aggregate({ where: { tenantId }, _sum: { amount: true } }),
    ])
    const totals = aggregatePlans(plans, (value) => this.fdLedger.normalizePacket(value))
    const brokenGoalsRupees = Number(brokenGoals._sum.amount ?? 0)
    const stash = computeStash({
      planStash: totals.totalStash,
      openingBalance: Number(settings?.prevLiquidBalance ?? 0),
      brokenFdRupees: fdSummary.brokenFdRupees,
      brokenGoalsRupees,
      investmentSales: investmentSummary.soldMfRupees + investmentSummary.soldStocksRupees,
      // Untracked total from before the log existed + every logged deduction.
      deductions: Number(settings?.stashDeductions ?? 0) + Number(loggedDeductions._sum.amount ?? 0),
    })
    return { stash, fdSummary, brokenGoalsRupees }
  }
}
