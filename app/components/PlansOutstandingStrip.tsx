import Link from 'next/link'
import type { PlanSummary } from '@/app/actions/payment-plans'
import { addMonthsYm, monthLabel, money } from '@/app/lib/payment-plans'
import { formatCurrency } from '@/app/lib/format'

/**
 * "Payment plans: $5,000 left" — the footer of the Net trajectory card
 * (BUSINESS_RULES.md §29). Money moved into a plan is already spent but only
 * counts as its instalments come due, so the net line above is honest only if
 * this sits right beside it. Hidden when no plan has anything left.
 */
export function PlansOutstandingStrip({ plans, curMonth }: { plans: PlanSummary[]; curMonth: string }) {
  const open = plans.filter((p) => p.remaining > 0.004)
  if (open.length === 0) return null
  const left = open.reduce((s, p) => s + p.remaining, 0)
  const next = addMonthsYm(curMonth, 1)
  const nextTotal = open.reduce((s, p) => s + (p.strip.find((m) => m.month === next)?.total ?? 0), 0)
  const lastEnd = open.map((p) => p.endMonth).filter((m): m is string => !!m).sort().at(-1)
  const label = open.length === 1 ? open[0].name : `${open.length} plans`
  return (
    <Link
      href={open.length === 1 ? `/plans/${open[0].id}` : '/plans'}
      className="mt-4 flex flex-col gap-1 rounded-xl border border-[color-mix(in_srgb,var(--accent)_30%,var(--border))] bg-[color-mix(in_srgb,var(--accent)_6%,transparent)] px-3 py-2.5 text-sm transition-colors hover:border-[var(--accent)]"
    >
      <span className="flex items-start gap-2">
        <span aria-hidden="true">💳</span>
        <span>
          <span className="font-semibold">Payment plans: {formatCurrency(left)} left</span>
          <span className="text-[var(--muted)]">
            {' '}
            · {label}
            {nextTotal > 0 && ` · ${money(nextTotal)} in ${monthLabel(next)}`}
            {lastEnd && ` · until ${monthLabel(lastEnd)}`}
          </span>
        </span>
      </span>
      <span className="pl-6 text-xs text-[var(--muted)]">
        Already spent, but only counted as each instalment comes due — so the net above doesn’t include it yet →
      </span>
    </Link>
  )
}
