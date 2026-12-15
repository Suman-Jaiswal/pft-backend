import { StashBalanceService } from '@/modules/stash/stash-balance.service'

describe('StashBalanceService', () => {
  const prisma = {
    monthlyPlan: { findMany: jest.fn() },
    pftSetting: { findFirst: jest.fn() },
    goalLedgerEntry: { aggregate: jest.fn() },
    stashDeduction: { aggregate: jest.fn() },
  }
  const fdLedger = {
    summarize: jest.fn(),
    normalizePacket: jest.fn((value: unknown) => {
      const row = (value ?? {}) as { amount?: number; quantity?: number }
      return { amount: Number(row.amount ?? 0), quantity: Number(row.quantity ?? 0) }
    }),
  }
  const investments = { summarize: jest.fn() }
  const service = new StashBalanceService(prisma as never, fdLedger as never, investments as never)

  it('fills stash with FD/goal breaks and sales, and subtracts deductions', async () => {
    prisma.monthlyPlan.findMany.mockResolvedValue([
      { salary: 100_000, fd: { amount: 0, quantity: 0 } },
    ])
    prisma.pftSetting.findFirst.mockResolvedValue({ prevLiquidBalance: 500, stashDeductions: 400 })
    prisma.goalLedgerEntry.aggregate.mockResolvedValue({ _sum: { amount: 4_000 } })
    prisma.stashDeduction.aggregate.mockResolvedValue({ _sum: { amount: 300 } })
    fdLedger.summarize.mockResolvedValue({ remainingPackets: 0, fdBalance: 0, brokenFdRupees: 3_000, lots: [] })
    investments.summarize.mockResolvedValue({ soldMfRupees: 600, soldStocksRupees: 400 })

    const { stash } = await service.summarize('tenant-1')

    // remainder 100_000 + 500 + 3_000 + 4_000 + 1_000 = 108_500
    expect(stash.inflows).toBe(108_500)
    expect(stash.balance).toBe(108_500 - 700)
  })
})
