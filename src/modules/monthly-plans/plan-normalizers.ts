import { z } from 'zod'

export type PaymentRow = { id: string; name: string; amount: number }
export type CustomExpenseRow = { label: string; amount: number }

const loanPaymentSchema = z.object({
  id: z.string().trim().min(1),
  name: z.string().trim().min(1),
  amount: z.number().finite(),
})

const customExpenseSchema = z.object({
  label: z.string().trim().min(1),
  amount: z.number().finite(),
})

const loanPaymentsArraySchema = z.array(loanPaymentSchema)
const goalPaymentsArraySchema = z.array(loanPaymentSchema)
const customExpensesArraySchema = z.array(customExpenseSchema)

export function normalizeLoanPayments(items: unknown): PaymentRow[] {
  if (!Array.isArray(items)) return []
  return loanPaymentsArraySchema.safeParse(items).success ? (items as PaymentRow[]) : []
}

export function normalizeGoalPayments(items: unknown): PaymentRow[] {
  if (!Array.isArray(items)) return []
  const parsed = goalPaymentsArraySchema.safeParse(items)
  if (parsed.success) return parsed.data
  const coerced: PaymentRow[] = []
  for (const item of items) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue
    const row = item as Record<string, unknown>
    const id = String(row.id ?? '').trim()
    const name = String(row.name ?? '').trim()
    const amount = Number(row.amount ?? 0)
    if (!id || !Number.isFinite(amount)) continue
    coerced.push({ id, name: name || id, amount })
  }
  return coerced
}

export function normalizeCustomExpenses(items: unknown): CustomExpenseRow[] {
  if (!Array.isArray(items)) return []
  return customExpensesArraySchema.safeParse(items).success ? (items as CustomExpenseRow[]) : []
}
