/**
 * Persists each monthly plan's stash (income − all outflows) into plans.stash and zeroes the
 * retired plans.savings column. Idempotent. Usage: npx ts-node -r tsconfig-paths/register scripts/backfill-plan-stash.ts
 */
import { PrismaClient } from '@prisma/client'
import { planStash } from '../src/modules/monthly-plans/plan-aggregates'

const prisma = new PrismaClient()

const normalizeFd = (value: unknown) => {
  const row = (value ?? {}) as { amount?: unknown; quantity?: unknown }
  return { amount: Number(row.amount ?? 0), quantity: Number(row.quantity ?? 0) }
}

async function main() {
  const plans = await prisma.monthlyPlan.findMany()
  let total = 0
  for (const plan of plans) {
    const stash = planStash(plan as never, normalizeFd)
    total += stash
    await prisma.monthlyPlan.update({ where: { id: plan.id }, data: { stash, savings: 0 } })
    console.log(`${plan.year}-${String(plan.month).padStart(2, '0')} stash=${stash}`)
  }
  console.log(`plans=${plans.length} totalStash=${Math.round(total * 100) / 100}`)
}

main().finally(() => prisma.$disconnect())
