import {
  normalizeCustomExpenses,
  normalizeGoalPayments,
  normalizeLoanPayments,
} from '@/modules/monthly-plans/plan-normalizers'

/** Minimal plan shape needed for corpus / stash maths (entities and raw Prisma rows both fit). */
export type PlanAggregateInput = {
  rent?: unknown
  cook?: unknown
  bills?: unknown
  otherExpenses?: unknown
  sipMf?: unknown
  stocks?: unknown
  salary?: unknown
  otherSources?: unknown
  fd?: unknown
  loanPayments?: unknown
  goalPayments?: unknown
  customExpenses?: unknown
}

export type PlanAggregates = {
  /** Arithmetic sum of every plan's stash (income − all outflows); negative months included. */
  totalStash: number
  goalsFunded: number
  paidByLoanId: Record<string, number>
}

export type FdPacketNormalizer = (value: unknown) => { amount: number; quantity: number }

const num = (v: unknown): number => Number(v ?? 0)
const money = (v: number): number => Math.round(v * 100) / 100

/**
 * A month's stash = what remains of income after every outflow
 * (expenses, loans, custom, investments, FD contribution, goal payments). Can be negative.
 */
export function planStash(plan: PlanAggregateInput, normalizeFd: FdPacketNormalizer): number {
  const income = num(plan.salary) + num(plan.otherSources)
  const loanPayments = normalizeLoanPayments(plan.loanPayments).reduce((sum, row) => sum + num(row.amount), 0)
  const customExpenses = normalizeCustomExpenses(plan.customExpenses).reduce((sum, row) => sum + num(row.amount), 0)
  const goalPayments = normalizeGoalPayments(plan.goalPayments).reduce(
    (sum, row) => sum + Math.max(0, num(row.amount)),
    0,
  )
  const fd = normalizeFd(plan.fd)
  const out =
    num(plan.rent) +
    num(plan.cook) +
    num(plan.bills) +
    num(plan.otherExpenses) +
    loanPayments +
    customExpenses +
    num(plan.sipMf) +
    num(plan.stocks) +
    fd.amount * fd.quantity +
    goalPayments
  return money(income - out)
}

/** Walks every monthly plan once and totals what the corpus / stash needs. */
export function aggregatePlans(plans: PlanAggregateInput[], normalizeFd: FdPacketNormalizer): PlanAggregates {
  const paidByLoanId: Record<string, number> = {}
  let totalStash = 0
  let goalsFunded = 0

  for (const plan of plans) {
    totalStash += planStash(plan, normalizeFd)
    goalsFunded += normalizeGoalPayments(plan.goalPayments).reduce(
      (sum, row) => sum + Math.max(0, num(row.amount)),
      0,
    )
    for (const entry of normalizeLoanPayments(plan.loanPayments)) {
      paidByLoanId[entry.id] = (paidByLoanId[entry.id] ?? 0) + num(entry.amount)
    }
  }

  return { totalStash: money(totalStash), goalsFunded, paidByLoanId }
}

export type StashInputs = {
  /** Sum of every plan's stash (what remained of income each month; may be negative). */
  planStash: number
  /** Opening balance (formerly "previous liquid balance"). */
  openingBalance: number
  brokenFdRupees: number
  brokenGoalsRupees: number
  /** MF + stock sale proceeds. */
  investmentSales: number
  /** Manual "Deduct" total. */
  deductions: number
}

export type StashBreakdown = {
  /** Everything that fills the stash (plan remainders can be negative). */
  inflows: number
  sources: {
    plan: number
    openingBalance: number
    fdBreaks: number
    goalBreaks: number
    investmentSales: number
  }
  deductions: number
  balance: number
}

/**
 * Single source of truth for stash: Σ monthly remainders + opening balance + FD/goal breaks
 * + investment sales, minus manual deductions.
 */
export function computeStash(input: StashInputs): StashBreakdown {
  const sources = {
    plan: input.planStash,
    openingBalance: input.openingBalance,
    fdBreaks: input.brokenFdRupees,
    goalBreaks: input.brokenGoalsRupees,
    investmentSales: input.investmentSales,
  }
  const inflows = money(Object.values(sources).reduce((s, v) => s + v, 0))
  return {
    inflows,
    sources,
    deductions: input.deductions,
    balance: money(inflows - input.deductions),
  }
}
