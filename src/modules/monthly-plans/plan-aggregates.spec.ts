import { aggregatePlans, computeStash, planStash } from '@/modules/monthly-plans/plan-aggregates'

const fd = (value: unknown) => {
  const row = (value ?? {}) as { amount?: number; quantity?: number }
  return { amount: Number(row.amount ?? 0), quantity: Number(row.quantity ?? 0) }
}

describe('planStash', () => {
  it('is income minus every outflow and can be negative', () => {
    expect(
      planStash(
        {
          salary: 10_000,
          otherSources: 500,
          rent: 3_000,
          sipMf: 1_000,
          goalPayments: [{ id: 'g1', name: 'Trip', amount: 2_000 }],
          loanPayments: [{ id: 'l1', name: 'Car', amount: 1_000 }],
          fd: { amount: 500, quantity: 2 },
        },
        fd,
      ),
    ).toBe(2_500)
    expect(planStash({ salary: 1_000, rent: 3_000 }, fd)).toBe(-2_000)
  })
})

describe('computeStash', () => {
  it('sums every inflow and subtracts deductions', () => {
    const result = computeStash({
      planStash: 1_000,
      openingBalance: 3_000,
      brokenFdRupees: 4_000,
      brokenGoalsRupees: 5_000,
      investmentSales: 6_000,
      deductions: 800,
    })

    expect(result.inflows).toBe(19_000)
    expect(result.balance).toBe(18_200)
    expect(result.sources.fdBreaks).toBe(4_000)
    expect(result.sources.goalBreaks).toBe(5_000)
  })

  it('can go negative so shortfalls stay visible', () => {
    const result = computeStash({
      planStash: -500,
      openingBalance: 0,
      brokenFdRupees: 0,
      brokenGoalsRupees: 0,
      investmentSales: 0,
      deductions: 0,
    })

    expect(result.balance).toBe(-500)
  })
})

describe('aggregatePlans', () => {
  it('totals stash remainders, goals and loan payments', () => {
    const totals = aggregatePlans(
      [
        {
          salary: 10_000,
          rent: 3_000,
          goalPayments: [{ id: 'g1', name: 'Trip', amount: 2_000 }],
          loanPayments: [{ id: 'l1', name: 'Car', amount: 1_000 }],
          fd: { amount: 0, quantity: 0 },
        },
        { salary: 1_000, fd: { amount: 500, quantity: 3 } },
      ],
      fd,
    )

    // plan 1: 10_000 − 3_000 − 1_000 − 2_000 = 4_000 ; plan 2: 1_000 − 1_500 = −500
    expect(totals.totalStash).toBe(3_500)
    expect(totals.goalsFunded).toBe(2_000)
    expect(totals.paidByLoanId).toEqual({ l1: 1_000 })
  })
})
