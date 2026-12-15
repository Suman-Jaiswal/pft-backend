import { PftSettingEntity } from '@/modules/settings/domain/entities/pft-setting.entity'
import { IPftSettingRepository } from '@/modules/settings/domain/repositories/pft-setting.repository'
import { SettingsService } from '@/modules/settings/settings.service'
import { FdLedgerService } from '@/modules/fd-ledger/fd-ledger.service'
import { InvestmentsService } from '@/modules/investments/investments.service'
import { StashBalanceService } from '@/modules/stash/stash-balance.service'

function currentSetting(): PftSettingEntity {
  const now = new Date('2026-01-01T00:00:00.000Z')
  return new PftSettingEntity(
    'setting-1',
    'tenant-1',
    now,
    now,
    'user-1',
    'user-1',
    'INR',
    0,
    0,
    0,
    0,
    0,
    0,
    0,
    { amount: 0, quantity: 0 },
    [],
    0,
    0,
    0,
    0,
    0,
    0,
    0,
    10_000,
    0,
    null,
    1,
    null,
    null,
    null,
    null,
    null,
    [],
  )
}

describe('SettingsService investment opening balance updates', () => {
  const transaction = {}
  const transactionalUpsert = jest.fn()
  const repository = {
    findByTenantId: jest.fn(),
    upsert: jest.fn(),
    runInTransaction: jest.fn(),
  }
  const fdLedger = {
    normalizePacket: jest.fn((value) => value),
  }
  const investments = {
    lockAndValidateOpeningBalance: jest.fn(),
  }
  const stashBalance = {
    summarize: jest.fn(),
  }
  const prisma = {
    stashDeduction: { create: jest.fn(), findMany: jest.fn(), findFirst: jest.fn(), delete: jest.fn() },
  }
  const service = new SettingsService(
    repository as unknown as IPftSettingRepository,
    prisma as never,
    fdLedger as unknown as FdLedgerService,
    investments as unknown as InvestmentsService,
    stashBalance as unknown as StashBalanceService,
  )

  beforeEach(() => {
    jest.clearAllMocks()
    repository.findByTenantId.mockResolvedValue(currentSetting())
    repository.upsert.mockImplementation(async (setting) => setting)
    transactionalUpsert.mockImplementation(async (setting) => setting)
    repository.runInTransaction.mockImplementation(async (callback) =>
      callback({ transaction, upsert: transactionalUpsert }),
    )
    investments.lockAndValidateOpeningBalance.mockResolvedValue(undefined)
  })

  it('validates and writes an opening balance under one repository transaction', async () => {
    await service.updatePftSettings('tenant-1', 'user-2', {
      prevInvestmentBalance: 4_000,
    })

    expect(repository.runInTransaction).toHaveBeenCalledTimes(1)
    expect(investments.lockAndValidateOpeningBalance).toHaveBeenCalledWith(
      'tenant-1',
      { prevMfBalance: 0, prevStocksBalance: 4_000 },
      transaction,
    )
    expect(
      investments.lockAndValidateOpeningBalance.mock.invocationCallOrder[0],
    ).toBeLessThan(transactionalUpsert.mock.invocationCallOrder[0])
    expect(transactionalUpsert).toHaveBeenCalledWith(
      expect.objectContaining({ prevMfBalance: 0, prevStocksBalance: 4_000, prevInvestmentBalance: 4_000 }),
    )
    expect(repository.upsert).not.toHaveBeenCalled()
  })

  it('validates split MF and stocks opening balances under one repository transaction', async () => {
    await service.updatePftSettings('tenant-1', 'user-2', {
      prevMfBalance: 1_500,
      prevStocksBalance: 2_500,
    })

    expect(investments.lockAndValidateOpeningBalance).toHaveBeenCalledWith(
      'tenant-1',
      { prevMfBalance: 1_500, prevStocksBalance: 2_500 },
      transaction,
    )
    expect(transactionalUpsert).toHaveBeenCalledWith(
      expect.objectContaining({
        prevMfBalance: 1_500,
        prevStocksBalance: 2_500,
        prevInvestmentBalance: 4_000,
      }),
    )
  })

  it('does not add an investment transaction for unrelated settings updates', async () => {
    await service.updatePftSettings('tenant-1', 'user-2', {
      defaultSalary: 125_000,
    })

    expect(repository.runInTransaction).not.toHaveBeenCalled()
    expect(investments.lockAndValidateOpeningBalance).not.toHaveBeenCalled()
    expect(repository.upsert).toHaveBeenCalledWith(
      expect.objectContaining({ defaultSalary: 125_000 }),
    )
  })

  describe('stash deductions', () => {
    const stashSummary = (balance: number) => ({
      stash: { inflows: balance, sources: {}, deductions: 0, balance },
      fdSummary: { remainingPackets: 0, fdBalance: 0, brokenFdRupees: 0, lots: [] },
      brokenGoalsRupees: 0,
    })

    it('logs a deduction against the full stash balance (including FD/goal breaks)', async () => {
      stashBalance.summarize.mockResolvedValue(stashSummary(12_000))
      prisma.stashDeduction.create.mockResolvedValue({
        id: 'sd-1',
        amount: 9_000,
        note: 'Rent',
        createdAt: new Date('2026-12-15T00:00:00Z'),
      })

      const result = await service.deductStash('tenant-1', 'user-2', 9_000, ' Rent ')

      expect(result.appliedDeduction).toBe(9_000)
      expect(prisma.stashDeduction.create).toHaveBeenCalledWith({
        data: { tenantId: 'tenant-1', amount: 9_000, note: 'Rent', createdBy: 'user-2' },
      })
      expect(result.entry.id).toBe('sd-1')
    })

    it('reverts a deduction by deleting its entry', async () => {
      prisma.stashDeduction.findFirst.mockResolvedValue({ id: 'sd-1', amount: 250 })

      await expect(service.revertStashDeduction('tenant-1', 'sd-1')).resolves.toEqual({ revertedAmount: 250 })
      expect(prisma.stashDeduction.delete).toHaveBeenCalledWith({ where: { id: 'sd-1' } })

      prisma.stashDeduction.findFirst.mockResolvedValue(null)
      await expect(service.revertStashDeduction('tenant-1', 'nope')).rejects.toThrow(/not found/)
    })

    it('rejects a deduction above the stash balance', async () => {
      stashBalance.summarize.mockResolvedValue(stashSummary(5_000))

      await expect(service.deductStash('tenant-1', 'user-2', 5_001)).rejects.toThrow(/exceeds current stash balance/)
    })

    it('reports the shared stash balance in computed settings', async () => {
      stashBalance.summarize.mockResolvedValue(stashSummary(12_510.82))

      const result = await service.getPftSettingsWithComputedStash('tenant-1')

      expect(result.computedStashBalance).toBe(12_510.82)
    })
  })
})
