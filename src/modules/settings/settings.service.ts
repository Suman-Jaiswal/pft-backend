import { BadRequestException, Inject, Injectable, NotFoundException } from '@nestjs/common'
import { randomUUID } from 'crypto'
import { Prisma } from '@prisma/client'
import { PrismaService } from '@/infrastructure/prisma/prisma.service'
import { PftSettingEntity } from '@/modules/settings/domain/entities/pft-setting.entity'
import type { StatementSourceConfigEntry, StatementSyncFlow } from '@/modules/settings/domain/entities/pft-setting.entity'
import {
  IPftSettingRepository,
  PFT_SETTING_REPOSITORY,
} from '@/modules/settings/domain/repositories/pft-setting.repository'
import { UpdatePftSettingsDto } from '@/modules/settings/presentation/dto/update-pft-settings.dto'
import { FdLedgerService, type FdLot } from '@/modules/fd-ledger/fd-ledger.service'
import { coerceFdPacket } from '@/modules/fd-ledger/fd-packet'
import { InvestmentsService } from '@/modules/investments/investments.service'
import { StashBalanceService } from '@/modules/stash/stash-balance.service'
import {
  isCreatableFiscalHalf,
  isFiscalHalfLocked,
} from '@/modules/settings/domain/fiscal-half'

export type PftBaselineRow = {
  id: string
  periodKey: string
  version: number
  source: string
  baselineAmount: number | null
  lockedAt: string
  lockedBy: string
  locked: boolean
  metrics: Record<string, unknown>
  createdAt: string
}

export type PftSettingsWithComputedStash = PftSettingEntity & {
  computedStashBalance: number
  computedFdBalance: number
  remainingFdPackets: number
  brokenFdRupees: number
  fdLots: FdLot[]
}

export type StashDeductionRow = { id: string; amount: number; note: string; createdAt: string }

export type DeductStashResult = {
  appliedDeduction: number
  entry: StashDeductionRow
}

const MAX_PLAN_DEFAULT_SLATES = 6
const MAX_PLAN_DEFAULT_SLATE_LABEL_LENGTH = 12
const STATEMENT_SYNC_FLOWS: StatementSyncFlow[] = ['direct', 'cloudPdf']

function toFiniteNumber(value: unknown): number {
  const n = Number(value)
  return Number.isFinite(n) ? n : 0
}

@Injectable()
export class SettingsService {
  constructor(
    @Inject(PFT_SETTING_REPOSITORY) private readonly repository: IPftSettingRepository,
    private readonly prisma: PrismaService,
    private readonly fdLedger: FdLedgerService,
    private readonly investments: InvestmentsService,
    private readonly stashBalance: StashBalanceService,
  ) {}

  async getPftSettings(tenantId: string): Promise<PftSettingEntity> {
    const existing = await this.repository.findByTenantId(tenantId)
    if (existing) return existing
    const now = new Date()
    const defaults = new PftSettingEntity(
      `pst_${randomUUID()}`,
      tenantId,
      now,
      now,
      'system',
      'system',
      'INR',
      0, 0, 0, 0, 0, 0, 0,
      { amount: 0, quantity: 0 },
      [],
      0, 0, 0, 0, 0, 0, 0, 0, 0,
      null,
      1,
      null,
      null,
      null,
      null,
      null,
      [],
    )
    return this.repository.upsert(defaults)
  }

  async getPftSettingsWithComputedStash(tenantId: string): Promise<PftSettingsWithComputedStash> {
    const settings = await this.getPftSettings(tenantId)
    const { stash, fdSummary } = await this.stashBalance.summarize(tenantId)
    return {
      ...settings,
      computedStashBalance: stash.balance,
      computedFdBalance: fdSummary.fdBalance,
      remainingFdPackets: fdSummary.remainingPackets,
      brokenFdRupees: fdSummary.brokenFdRupees,
      fdLots: fdSummary.lots,
    }
  }

  async updatePftSettings(
    tenantId: string,
    actorId: string,
    dto: UpdatePftSettingsDto,
  ): Promise<PftSettingEntity> {
    const current = await this.getPftSettings(tenantId)
    const updated = new PftSettingEntity(
      current.id,
      current.tenantId,
      current.createdAt,
      new Date(),
      current.createdBy,
      actorId,
      dto.currency ?? current.currency,
      dto.defaultSalary ?? current.defaultSalary,
      dto.defaultOtherSources ?? current.defaultOtherSources,
      dto.defaultRent ?? current.defaultRent,
      dto.defaultCook ?? current.defaultCook,
      dto.defaultLoanRepayment ?? current.defaultLoanRepayment,
      dto.defaultSipMf ?? current.defaultSipMf,
      dto.defaultStocks ?? current.defaultStocks,
      dto.defaultFd === undefined ? current.defaultFd : this.fdLedger.normalizePacket(dto.defaultFd),
      dto.defaultGoalPayments === undefined
        ? current.defaultGoalPayments
        : this.normalizeGoalPayments(dto.defaultGoalPayments),
      current.defaultSavings,
      current.defaultStash,
      dto.defaultBills ?? current.defaultBills,
      dto.defaultBasicExpenses ?? current.defaultBasicExpenses,
      dto.defaultOtherExpenses ?? current.defaultOtherExpenses,
      dto.prevLiquidBalance ?? current.prevLiquidBalance,
      dto.prevMfBalance ?? current.prevMfBalance,
      dto.prevStocksBalance ??
        (dto.prevMfBalance === undefined &&
        dto.prevStocksBalance === undefined &&
        dto.prevInvestmentBalance !== undefined
          ? dto.prevInvestmentBalance
          : current.prevStocksBalance),
      dto.stashDeductions ?? current.stashDeductions,
      dto.dashboardYearRange ?? current.dashboardYearRange,
      dto.dashboardBaselineVersion ?? current.dashboardBaselineVersion,
      this.normalizePlanDefaultSlates(
        dto.planDefaultSlates !== undefined ? dto.planDefaultSlates : current.planDefaultSlates,
        {
          salary: dto.defaultSalary ?? current.defaultSalary,
          otherSources: dto.defaultOtherSources ?? current.defaultOtherSources,
          rent: dto.defaultRent ?? current.defaultRent,
          cook: dto.defaultCook ?? current.defaultCook,
          loanRepayment: dto.defaultLoanRepayment ?? current.defaultLoanRepayment,
          sipMf: dto.defaultSipMf ?? current.defaultSipMf,
          stocks: dto.defaultStocks ?? current.defaultStocks,
          fd:
            dto.defaultFd === undefined
              ? current.defaultFd
              : this.fdLedger.normalizePacket(dto.defaultFd),
          goalPayments:
            dto.defaultGoalPayments === undefined
              ? current.defaultGoalPayments
              : this.normalizeGoalPayments(dto.defaultGoalPayments),
          bills: dto.defaultBills ?? current.defaultBills,
          otherExpenses: dto.defaultOtherExpenses ?? current.defaultOtherExpenses,
        },
      ),
      current.importGmailRefreshToken,
      current.importGmailEmail,
      current.importGmailScope,
      current.importGmailTokenUpdatedAt,
      dto.statementSourceConfig === undefined
        ? current.statementSourceConfig
        : this.normalizeStatementSources(dto.statementSourceConfig),
    )
    const openingChanged =
      dto.prevMfBalance !== undefined ||
      dto.prevStocksBalance !== undefined ||
      dto.prevInvestmentBalance !== undefined
    if (openingChanged) {
      return this.repository.runInTransaction(async ({ transaction, upsert }) => {
        await this.investments.lockAndValidateOpeningBalance(
          tenantId,
          {
            prevMfBalance: updated.prevMfBalance,
            prevStocksBalance: updated.prevStocksBalance,
          },
          transaction,
        )
        return upsert(updated)
      })
    }
    return this.repository.upsert(updated)
  }

  async deductStash(tenantId: string, actorId: string, amount: number, note = ''): Promise<DeductStashResult> {
    const { stash } = await this.stashBalance.summarize(tenantId)
    const availableStash = Math.max(0, stash.balance)
    const requestedDeduction = Math.max(0, amount)
    if (requestedDeduction <= 0) throw new BadRequestException('Deduction must be greater than zero.')
    if (requestedDeduction > availableStash) {
      throw new BadRequestException(
        `Deduction exceeds current stash balance (available: ₹${availableStash.toLocaleString('en-IN')}).`,
      )
    }
    const entry = await this.prisma.stashDeduction.create({
      data: { tenantId, amount: requestedDeduction, note: note.trim().slice(0, 200), createdBy: actorId },
    })
    return {
      appliedDeduction: requestedDeduction,
      entry: this.toDeductionRow(entry),
    }
  }

  private toDeductionRow(row: { id: string; amount: unknown; note: string; createdAt: Date }) {
    return {
      id: row.id,
      amount: Number(row.amount),
      note: row.note,
      createdAt: row.createdAt.toISOString(),
    }
  }

  /** Logged deductions (newest first) plus the untracked total made before the log existed. */
  async listStashDeductions(tenantId: string) {
    const [rows, settings] = await Promise.all([
      this.prisma.stashDeduction.findMany({ where: { tenantId }, orderBy: { createdAt: 'desc' } }),
      this.getPftSettings(tenantId),
    ])
    const items = rows.map((row) => this.toDeductionRow(row))
    const legacyTotal = Math.max(0, settings.stashDeductions)
    return {
      legacyTotal,
      total: legacyTotal + items.reduce((sum, item) => sum + item.amount, 0),
      items,
    }
  }

  /** Reverting just removes the entry, which hands the amount back to the stash. */
  async revertStashDeduction(tenantId: string, id: string) {
    const existing = await this.prisma.stashDeduction.findFirst({ where: { id, tenantId } })
    if (!existing) throw new NotFoundException('Stash deduction not found.')
    await this.prisma.stashDeduction.delete({ where: { id } })
    return { revertedAmount: Number(existing.amount) }
  }

  breakFd(tenantId: string, actorId: string, quantity: number, amount?: number) {
    return this.fdLedger.breakPackets(tenantId, actorId, quantity, amount)
  }

  listFdTransactions(tenantId: string) {
    return this.fdLedger.listTransactions(tenantId)
  }

  undoFdBreak(tenantId: string, entryId: string) {
    return this.fdLedger.undoBreak(tenantId, entryId)
  }

  async listBaselines(tenantId: string, periodKey?: string): Promise<PftBaselineRow[]> {
    const rows = await this.prisma.pftBaseline.findMany({
      where: periodKey ? { tenantId, periodKey } : { tenantId },
      orderBy: [{ periodKey: 'asc' }, { version: 'asc' }],
    })
    return rows.map((row) => this.toBaselineRow(row))
  }

  async createBaseline(
    tenantId: string,
    actorId: string,
    payload: { periodKey: string; source: string; lockedBy: string; metrics: Record<string, unknown> },
  ): Promise<PftBaselineRow> {
    if (!isCreatableFiscalHalf(payload.periodKey)) {
      throw new BadRequestException('Baseline can only be created for the current or next half.')
    }
    const baselineAmount = this.parseBaselineAmount(payload.metrics.baselineAmount)
    const existing = await this.prisma.pftBaseline.findFirst({
      where: { tenantId, periodKey: payload.periodKey },
      select: { id: true },
    })
    if (existing) {
      throw new BadRequestException(`Baseline already exists for period ${payload.periodKey}`)
    }
    const now = new Date()
    const row = await this.prisma.pftBaseline.create({
      data: {
        id: `pbl_${randomUUID()}`,
        tenantId,
        periodKey: payload.periodKey,
        version: 1,
        source: payload.source,
        baselineAmount,
        lockedAt: now,
        lockedBy: payload.lockedBy || actorId,
        metrics: payload.metrics as Prisma.InputJsonValue,
        createdBy: actorId,
        updatedBy: actorId,
      },
    })
    return this.toBaselineRow(row)
  }

  async updateBaseline(
    tenantId: string,
    actorId: string,
    periodKey: string,
    payload: { source?: string; lockedBy?: string; metrics: Record<string, unknown> },
  ): Promise<PftBaselineRow> {
    if (isFiscalHalfLocked(periodKey)) {
      throw new BadRequestException(`Baseline is locked for period ${periodKey}.`)
    }
    if (!isCreatableFiscalHalf(periodKey)) {
      throw new BadRequestException('Baseline can only be edited for the next half.')
    }
    const existing = await this.prisma.pftBaseline.findFirst({
      where: { tenantId, periodKey },
    })
    if (!existing) {
      throw new BadRequestException(`Baseline was not found for period ${periodKey}.`)
    }
    const baselineAmount = this.parseBaselineAmount(payload.metrics.baselineAmount)
    const row = await this.prisma.pftBaseline.update({
      where: { id: existing.id },
      data: {
        source: payload.source ?? existing.source,
        lockedBy: payload.lockedBy ?? existing.lockedBy,
        baselineAmount,
        metrics: payload.metrics as Prisma.InputJsonValue,
        updatedBy: actorId,
      },
    })
    return this.toBaselineRow(row)
  }

  async getBaselineForVersion(
    tenantId: string,
    periodKey: string,
    version?: number,
  ): Promise<PftBaselineRow | null> {
    const rows = await this.prisma.pftBaseline.findMany({
      where: { tenantId, periodKey },
      orderBy: { version: 'asc' },
    })
    if (rows.length === 0) return null
    const requested = typeof version === 'number' ? rows.find((row) => row.version === version) : null
    const selected = requested ?? rows.find((row) => row.version === 1) ?? rows[0]
    if (!selected) return null
    return this.toBaselineRow(selected)
  }

  private toBaselineRow(row: {
    id: string
    periodKey: string
    version: number
    source: string
    baselineAmount: unknown
    lockedAt: Date
    lockedBy: string
    metrics: unknown
    createdAt: Date
  }): PftBaselineRow {
    return {
      id: row.id,
      periodKey: row.periodKey,
      version: row.version,
      source: row.source,
      baselineAmount: row.baselineAmount == null ? null : Number(row.baselineAmount),
      lockedAt: row.lockedAt.toISOString(),
      lockedBy: row.lockedBy,
      locked: isFiscalHalfLocked(row.periodKey),
      metrics: this.asMetricsRecord(row.metrics),
      createdAt: row.createdAt.toISOString(),
    }
  }

  private asMetricsRecord(value: unknown): Record<string, unknown> {
    if (value && typeof value === 'object' && !Array.isArray(value)) return value as Record<string, unknown>
    return {}
  }

  private parseBaselineAmount(value: unknown): number | null {
    if (value == null || value === '') return null
    const numeric = toFiniteNumber(value)
    return numeric > 0 ? numeric : 0
  }

  private normalizeStatementSources(value: unknown): StatementSourceConfigEntry[] {
    if (!Array.isArray(value)) throw new BadRequestException('statementSourceConfig must be an array.')
    const seen = new Set<string>()
    return value.map((item) => {
      if (!item || typeof item !== 'object' || Array.isArray(item)) {
        throw new BadRequestException('Invalid statement source config entry.')
      }
      const row = item as Record<string, unknown>
      const cardKey = typeof row.cardKey === 'string' ? row.cardKey.trim().toUpperCase() : ''
      const labelName = typeof row.labelName === 'string' ? row.labelName.trim() : ''
      const flow = row.flow as StatementSyncFlow
      if (!cardKey || !labelName || !STATEMENT_SYNC_FLOWS.includes(flow)) {
        throw new BadRequestException('Statement source config requires cardKey, labelName, and a valid flow.')
      }
      if (seen.has(cardKey)) {
        throw new BadRequestException(`Duplicate statement source config for card ${cardKey}.`)
      }
      seen.add(cardKey)
      const pdfPassword = typeof row.pdfPassword === 'string' ? row.pdfPassword.trim() : ''
      return {
        cardKey,
        labelName,
        flow,
        pdfPassword: flow === 'cloudPdf' && pdfPassword ? pdfPassword : null,
      }
    })
  }

  private normalizeGoalPayments(
    value: unknown,
  ): Array<{ id: string; name: string; amount: number }> {
    if (!Array.isArray(value)) throw new BadRequestException('defaultGoalPayments must be an array.')
    return value.map((item) => {
      if (!item || typeof item !== 'object' || Array.isArray(item)) {
        throw new BadRequestException('Invalid goal payment.')
      }
      const row = item as Record<string, unknown>
      const id = typeof row.id === 'string' ? row.id.trim() : ''
      const name = typeof row.name === 'string' ? row.name.trim() : ''
      const amount = Number(row.amount)
      if (!id || !name || !Number.isFinite(amount) || amount < 0) {
        throw new BadRequestException('Invalid goal payment.')
      }
      return { id, name, amount }
    })
  }

  private normalizePlanDefaultSlates(
    raw: unknown,
    defaults: {
      salary: number
      otherSources: number
      rent: number
      cook: number
      loanRepayment: number
      sipMf: number
      stocks: number
      fd: { amount: number; quantity: number }
      goalPayments: Array<{ id: string; name: string; amount: number }>
      bills: number
      otherExpenses: number
    },
  ): Array<{ id: string; name: string; serial: number; defaults: Record<string, unknown> }> {
    const fallback = {
      id: 'ins-0',
      name: 'ins-0',
      serial: 0,
      defaults: { ...defaults },
    }
    if (!Array.isArray(raw) || raw.length === 0) return [fallback]
    const out: Array<{ id: string; name: string; serial: number; defaults: Record<string, unknown> }> = []
    for (const item of raw.slice(0, MAX_PLAN_DEFAULT_SLATES)) {
      if (!item || typeof item !== 'object' || Array.isArray(item)) continue
      const row = item as Record<string, unknown>
      const serial = Math.max(0, Math.floor(toFiniteNumber(row.serial)))
      const id = typeof row.id === 'string' && row.id.trim() ? row.id.trim() : `ins-${serial}`
      const rawName = typeof row.name === 'string' ? row.name.trim() : ''
      const name = (rawName || id).slice(0, MAX_PLAN_DEFAULT_SLATE_LABEL_LENGTH)
      const sourceDefaults =
        row.defaults && typeof row.defaults === 'object' && !Array.isArray(row.defaults)
          ? (row.defaults as Record<string, unknown>)
          : {}
      out.push({
        id,
        name,
        serial,
        defaults: {
          salary: toFiniteNumber(sourceDefaults.salary ?? defaults.salary),
          otherSources: toFiniteNumber(sourceDefaults.otherSources ?? defaults.otherSources),
          rent: toFiniteNumber(sourceDefaults.rent ?? defaults.rent),
          cook: toFiniteNumber(sourceDefaults.cook ?? defaults.cook),
          loanRepayment: toFiniteNumber(sourceDefaults.loanRepayment ?? defaults.loanRepayment),
          sipMf: toFiniteNumber(sourceDefaults.sipMf ?? defaults.sipMf),
          stocks: toFiniteNumber(sourceDefaults.stocks ?? defaults.stocks),
          fd:
            sourceDefaults.fd === undefined
              ? defaults.fd
              : coerceFdPacket(sourceDefaults.fd),
          goalPayments:
            sourceDefaults.goalPayments === undefined
              ? defaults.goalPayments
              : this.normalizeGoalPayments(sourceDefaults.goalPayments),
          bills: toFiniteNumber(sourceDefaults.bills ?? defaults.bills),
          otherExpenses: toFiniteNumber(sourceDefaults.otherExpenses ?? defaults.otherExpenses),
        },
      })
    }
    if (out.length === 0) return [fallback]
    const hasIns0 = out.some((row) => row.id === 'ins-0')
    if (!hasIns0) out.unshift(fallback)
    return out.slice(0, MAX_PLAN_DEFAULT_SLATES)
  }
}
