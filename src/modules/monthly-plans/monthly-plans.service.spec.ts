import { MonthlyPlansService } from '@/modules/monthly-plans/monthly-plans.service'
import { IMonthlyPlanRepository } from '@/modules/monthly-plans/domain/repositories/monthly-plan.repository'
import { FdLedgerService } from '@/modules/fd-ledger/fd-ledger.service'
import { InvestmentsService } from '@/modules/investments/investments.service'

function basePlan(overrides: Record<string, unknown> = {}) {
  return {
    id: 'plan-1',
    tenantId: 'tenant-1',
    month: 1,
    year: 2026,
    rent: 0,
    cook: 0,
    bills: 0,
    sipMf: 0,
    savings: 0,
    stash: 0,
    stocks: 0,
    fd: { amount: 0, quantity: 0 },
    otherExpenses: 0,
    salary: 100_000,
    otherSources: 0,
    loanPayments: [],
    goalPayments: [],
    customExpenses: [],
    banks: {},
    remarks: '',
    ...overrides,
  }
}

describe('MonthlyPlansService', () => {
  const repository: jest.Mocked<Pick<IMonthlyPlanRepository, 'listByTenant' | 'findCurrent' | 'runInTransaction'>> =
    {
      listByTenant: jest.fn(),
      findCurrent: jest.fn(),
      runInTransaction: jest.fn(),
    }
  const prisma = {
    pftSetting: { findFirst: jest.fn() },
    loan: { findMany: jest.fn() },
    goalLedgerEntry: { aggregate: jest.fn() },
    stashDeduction: { aggregate: jest.fn() },
  }
  const fdLedger = {
    summarize: jest.fn(),
    syncContribution: jest.fn(),
    normalizePacket: jest.fn((value: unknown) => {
      if (!value || typeof value !== 'object') return { amount: 0, quantity: 0 }
      const row = value as { amount?: number; quantity?: number }
      return { amount: Number(row.amount ?? 0), quantity: Number(row.quantity ?? 0) }
    }),
  }
  const investments = {
    summarize: jest.fn(),
    lockAndValidatePlanWrite: jest.fn(),
  }
  const service = new MonthlyPlansService(
    repository as unknown as IMonthlyPlanRepository,
    prisma as never,
    fdLedger as unknown as FdLedgerService,
    investments as unknown as InvestmentsService,
  )

  beforeEach(() => {
    jest.clearAllMocks()
    prisma.pftSetting.findFirst.mockResolvedValue({
      prevLiquidBalance: 0,
      prevInvestmentBalance: 0,
      stashDeductions: 0,
    })
    prisma.loan.findMany.mockResolvedValue([])
    prisma.stashDeduction.aggregate.mockResolvedValue({ _sum: { amount: 0 } })
    prisma.goalLedgerEntry.aggregate.mockResolvedValue({ _sum: { amount: 0 } })
    fdLedger.summarize.mockResolvedValue({
      remainingPackets: 0,
      fdBalance: 0,
      brokenFdRupees: 0,
      lots: [],
    })
    investments.summarize.mockResolvedValue({
      mfBalance: 0,
      stocksBalance: 0,
      soldMfRupees: 0,
      soldStocksRupees: 0,
      investmentBalance: 0,
    })
  })

  it('keeps goalPayments in goals and deducts them from the monthly stash remainder', async () => {
    repository.listByTenant.mockResolvedValue([
      basePlan({
        salary: 100_000,
        goalPayments: [
          { id: 'goal-1', name: 'Emergency', amount: 7_000 },
          { id: 'goal-2', name: 'Travel', amount: 3_000 },
        ],
      }),
    ] as never)

    const covered = await service.getDashboardSummary('tenant-1')

    // Goals stay in their own bucket; there is no liquid-cash bucket any more.
    expect(covered.corpus.goalsTotal).toBe(10_000)
    expect(covered.corpus.liquid).toBe(10_000)
    expect(covered.corpus.total).toBe(10_000)
    expect(covered.stash.balance).toBe(90_000)

    repository.listByTenant.mockResolvedValue([
      basePlan({
        salary: 5_000,
        goalPayments: [{ id: 'goal-1', name: 'Emergency', amount: 10_000 }],
      }),
    ] as never)

    const deficitCase = await service.getDashboardSummary('tenant-1')

    // income 5_000 − goals 10_000 → this month's stash is −5_000.
    expect(deficitCase.corpus.goalsTotal).toBe(10_000)
    expect(deficitCase.corpus.liquid).toBe(10_000)
    expect(deficitCase.stash.balance).toBe(-5_000)
  })

  it('still counts goalPayments when amounts are stored as strings', async () => {
    repository.listByTenant.mockResolvedValue([
      basePlan({
        goalPayments: [
          { id: 'goal-1', name: 'Emergency', amount: '7000' },
          { id: 'goal-2', name: 'Travel', amount: 3_000 },
        ],
      }),
    ] as never)
    prisma.pftSetting.findFirst.mockResolvedValue({
      prevLiquidBalance: 40_000,
      prevInvestmentBalance: 0,
      stashDeductions: 0,
    })

    const summary = await service.getDashboardSummary('tenant-1')

    expect(summary.corpus.goalsTotal).toBe(10_000)
    // Opening balance seeds the stash; plan remainder = 100_000 − 10_000.
    expect(summary.stash.balance).toBe(130_000)
    expect(summary.stash.sources.openingBalance).toBe(40_000)
  })

  it('moves a partial goal break into stash and leaves the rest in goals', async () => {
    repository.listByTenant.mockResolvedValue([
      basePlan({
        goalPayments: [
          { id: 'goal-live', name: 'Travel', amount: 3_000 },
          { id: 'goal-broke', name: 'Emergency', amount: 8_000 },
        ],
      }),
    ] as never)
    prisma.pftSetting.findFirst.mockResolvedValue({
      prevLiquidBalance: 10_000,
      prevInvestmentBalance: 0,
      stashDeductions: 0,
    })
    prisma.goalLedgerEntry.aggregate.mockResolvedValue({ _sum: { amount: 3_000 } })

    const summary = await service.getDashboardSummary('tenant-1')

    expect(summary.corpus.goalsTotal).toBe(8_000)
    expect(summary.corpus.brokenGoals).toBe(3_000)
    // stash = plan remainder (100_000 − 11_000) + opening 10_000 + goal break 3_000
    expect(summary.stash.balance).toBe(102_000)
    expect(summary.stash.sources.goalBreaks).toBe(3_000)
    expect(summary.corpus.liquid).toBe(8_000)
  })

  it('moves investment sale proceeds to stash while conserving total wealth', async () => {
    repository.listByTenant.mockResolvedValue([
      basePlan({ sipMf: 20_000, stocks: 30_000 }),
    ] as never)
    prisma.pftSetting.findFirst.mockResolvedValue({
      prevLiquidBalance: 5_000,
      prevInvestmentBalance: 10_000,
      stashDeductions: 0,
    })
    investments.summarize.mockResolvedValue({
      mfBalance: 15_000,
      stocksBalance: 32_000,
      soldMfRupees: 5_000,
      soldStocksRupees: 8_000,
      investmentBalance: 47_000,
    })

    const summary = await service.getDashboardSummary('tenant-1')

    // remainder 100_000 − 50_000 + opening 5_000 + sales 13_000
    expect(summary.stash.balance).toBe(68_000)
    expect(summary.stash.sources.investmentSales).toBe(13_000)
    expect(summary.corpus.mf).toBe(15_000)
    expect(summary.corpus.stocks).toBe(32_000)
    expect(summary.corpus.investment).toBe(47_000)
    // corpus no longer includes cash; corpus + stash is unchanged (47_000 + 68_000)
    expect(summary.corpus.total).toBe(47_000)
    expect(summary.corpus.total + summary.stash.balance).toBe(115_000)
  })

  it('keeps gross investment allocations in the stash remainder and FD values in FD summary', async () => {
    repository.listByTenant.mockResolvedValue([
      basePlan({ salary: 10_000, sipMf: 20_000, stocks: 30_000 }),
    ] as never)
    prisma.pftSetting.findFirst.mockResolvedValue({
      prevLiquidBalance: 5_000,
      prevInvestmentBalance: 10_000,
      stashDeductions: 0,
    })
    investments.summarize.mockResolvedValue({
      mfBalance: 15_000,
      stocksBalance: 32_000,
      soldMfRupees: 5_000,
      soldStocksRupees: 8_000,
      investmentBalance: 47_000,
    })
    fdLedger.summarize.mockResolvedValue({
      remainingPackets: 2,
      fdBalance: 7_000,
      brokenFdRupees: 3_000,
      lots: [{ amount: 3_500, remainingPackets: 2 }],
    })

    const summary = await service.getDashboardSummary('tenant-1')

    // −40_000 remainder + opening 5_000 + sales 13_000 + FD break 3_000
    expect(summary.stash.balance).toBe(-19_000)
    expect(summary.corpus.fd).toBe(7_000)
    expect(summary.fd.brokenRupees).toBe(3_000)
  })

  it('fills stash from FD and goal breaks and adds negative months and subtracts deductions', async () => {
    repository.listByTenant.mockResolvedValue([
      basePlan({ salary: 10_000, sipMf: 20_000, stocks: 30_000 }),
    ] as never)
    prisma.pftSetting.findFirst.mockResolvedValue({
      prevLiquidBalance: 5_000,
      prevInvestmentBalance: 0,
      stashDeductions: 1_500,
    })
    prisma.goalLedgerEntry.aggregate.mockResolvedValue({ _sum: { amount: 4_000 } })
    fdLedger.summarize.mockResolvedValue({
      remainingPackets: 1,
      fdBalance: 7_000,
      brokenFdRupees: 3_000,
      lots: [],
    })
    investments.summarize.mockResolvedValue({
      mfBalance: 0,
      stocksBalance: 0,
      soldMfRupees: 2_000,
      soldStocksRupees: 1_000,
      investmentBalance: 0,
    })

    const summary = await service.getDashboardSummary('tenant-1')

    // plan remainder = 10_000 − 20_000 − 30_000 = −40_000
    expect(summary.stash.sources).toEqual({
      plan: -40_000,
      openingBalance: 5_000,
      fdBreaks: 3_000,
      goalBreaks: 4_000,
      investmentSales: 3_000,
    })
    expect(summary.stash.totalAccumulated).toBe(-25_000)
    expect(summary.stash.deductions).toBe(1_500)
    expect(summary.stash.balance).toBe(-26_500)
    expect('cashLike' in summary.corpus).toBe(false)
  })

  it('locks and validates investments before writing a plan, then preserves FD sync', async () => {
    const transaction = {}
    const upsertMonthlyPlan = jest.fn().mockResolvedValue(
      basePlan({ sipMf: 7_000, stocks: 4_000, fd: { amount: 2_000, quantity: 1 } }),
    )
    repository.runInTransaction.mockImplementation(async (callback) =>
      callback({ transaction, upsertMonthlyPlan } as never),
    )
    investments.lockAndValidatePlanWrite.mockResolvedValue(undefined)
    fdLedger.syncContribution.mockResolvedValue(undefined)

    await service.upsert('tenant-1', 'user-1', {
      year: 2026,
      month: 1,
      sipMf: 7_000,
      stocks: 4_000,
      fd: { amount: 2_000, quantity: 1 },
    } as never)

    const written = upsertMonthlyPlan.mock.calls[0][0]
    // salary 0 − sip 7_000 − stocks 4_000 − FD 2_000
    expect(written.create.stash).toBe(-13_000)
    expect(written.update.stash).toBe(-13_000)
    expect(written.create.savings).toBe(0)
    expect(investments.lockAndValidatePlanWrite).toHaveBeenCalledWith(
      'tenant-1',
      2026,
      1,
      7_000,
      4_000,
      transaction,
    )
    expect(
      investments.lockAndValidatePlanWrite.mock.invocationCallOrder[0],
    ).toBeLessThan(upsertMonthlyPlan.mock.invocationCallOrder[0])
    expect(fdLedger.syncContribution).toHaveBeenCalledWith(
      'tenant-1',
      'user-1',
      2026,
      1,
      { amount: 2_000, quantity: 1 },
      transaction,
    )
  })
})
