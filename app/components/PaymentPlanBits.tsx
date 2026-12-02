'use client'

/**
 * Small shared pieces of the payment-plan UI (dialog, list, detail): month
 * picker, state badge, progress bar and the month-by-month strip. Pure UI — no
 * server imports.
 */
import { addMonthsYm, monthLabel, ymIndex, type PlanState, type ScheduleMonth } from '@/app/lib/payment-plans'
import { formatCurrency } from '@/app/lib/format'

/** Month picker as a native <select> — keyboard-friendly and identical on every browser. */
export function MonthSelect({
  id,
  value,
  onChange,
  from,
  count,
  className = '',
  ariaLabel,
}: {
  id?: string
  value: string
  onChange: (ym: string) => void
  /** First month offered (YYYY-MM). */
  from: string
  /** How many months to offer. */
  count: number
  className?: string
  ariaLabel?: string
}) {
  const months = Array.from({ length: Math.max(1, count) }, (_, i) => addMonthsYm(from, i))
  // Keep an out-of-range current value selectable rather than silently changing it.
  if (value && !months.includes(value)) months.unshift(value)
  return (
    <select
      id={id}
      aria-label={ariaLabel}
      value={value}
      onChange={(e) => onChange(e.target.value)}
      className={`rounded-lg border border-[var(--border)] bg-[var(--surface)] px-2 py-1.5 text-sm tabular-nums outline-none focus:border-[var(--accent)] ${className}`}
    >
      {months.map((m) => (
        <option key={m} value={m}>
          {monthLabel(m)}
        </option>
      ))}
    </select>
  )
}

const STATE_STYLE: Record<PlanState, { label: string; color: string }> = {
  active: { label: 'Active', color: 'var(--accent)' },
  scheduled: { label: 'Starts soon', color: '#0ea5e9' },
  paused: { label: 'Paused', color: 'var(--warning)' },
  complete: { label: 'Paid off', color: 'var(--positive)' },
  empty: { label: 'No charges', color: 'var(--muted)' },
}

export function PlanStateBadge({ state, startMonth }: { state: PlanState; startMonth?: string }) {
  const s = STATE_STYLE[state]
  const label = state === 'scheduled' && startMonth ? `Starts ${monthLabel(startMonth)}` : s.label
  return (
    <span
      className="inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-semibold"
      style={{ color: s.color, background: `color-mix(in srgb, ${s.color} 14%, transparent)` }}
    >
      {state === 'complete' ? '✓ ' : state === 'paused' ? '⏸ ' : ''}
      {label}
    </span>
  )
}

/** Paid vs total, with the current month shown as its own lighter segment. */
export function PlanProgress({
  paid,
  total,
  color,
  thisMonth = 0,
  className = '',
}: {
  paid: number
  total: number
  color: string
  thisMonth?: number
  className?: string
}) {
  const pct = total > 0 ? Math.min(100, Math.max(0, (paid / total) * 100)) : 0
  const curPct = total > 0 ? Math.min(pct, Math.max(0, (thisMonth / total) * 100)) : 0
  return (
    <div
      className={`h-2 w-full overflow-hidden rounded-full bg-[var(--surface-2)] ${className}`}
      role="progressbar"
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={Math.round(pct)}
      aria-label={`${Math.round(pct)}% paid`}
    >
      <div className="flex h-full" style={{ width: `${pct}%` }}>
        <div className="h-full" style={{ width: `${pct > 0 ? ((pct - curPct) / pct) * 100 : 0}%`, background: color }} />
        <div
          className="h-full"
          style={{ width: `${pct > 0 ? (curPct / pct) * 100 : 0}%`, background: `color-mix(in srgb, ${color} 55%, transparent)` }}
        />
      </div>
    </div>
  )
}

/**
 * The schedule as a strip of month blocks (height = payment), so a plan reads
 * at a glance: solid = counted, outlined = coming. Months before `highlightFrom`
 * that carry no payment are skipped. Used by the dialog preview and the plan page.
 */
export function ScheduleStrip({
  months,
  color,
  curMonth,
  compact = false,
}: {
  months: { month: string; total: number; status?: ScheduleMonth['status'] }[]
  color: string
  curMonth: string
  compact?: boolean
}) {
  const shown = months.filter((m) => m.total !== 0)
  if (shown.length === 0) return null
  const max = Math.max(...shown.map((m) => Math.abs(m.total)))
  const curIdx = ymIndex(curMonth)
  const many = shown.length > 18
  return (
    <div className="w-full">
      <div className={`flex items-end gap-[3px] ${compact ? 'h-10' : 'h-14'}`} aria-hidden="true">
        {shown.map((m) => {
          const past = ymIndex(m.month) <= curIdx
          const h = Math.max(10, Math.round((Math.abs(m.total) / max) * 100))
          return (
            <div
              key={m.month}
              title={`${monthLabel(m.month)}: ${formatCurrency(m.total)}`}
              className="min-w-[4px] flex-1 rounded-t-[3px]"
              style={{
                height: `${h}%`,
                background: m.total < 0 ? 'var(--positive)' : past ? color : `color-mix(in srgb, ${color} 22%, transparent)`,
                boxShadow: past || m.total < 0 ? undefined : `inset 0 0 0 1px color-mix(in srgb, ${color} 60%, transparent)`,
              }}
            />
          )
        })}
      </div>
      <div className="mt-1 flex justify-between text-[10px] text-[var(--muted)] tabular-nums">
        <span>{monthLabel(shown[0].month)}</span>
        {!many && shown.length > 2 && <span>{shown.length} months</span>}
        <span>{monthLabel(shown[shown.length - 1].month)}</span>
      </div>
    </div>
  )
}

/** A category-ish emoji for a new plan's default icon. */
export function defaultPlanEmoji(categoryName: string | null | undefined): string {
  const n = (categoryName ?? '').toLowerCase()
  if (n.includes('travel')) return '✈️'
  if (n.includes('home')) return '🏠'
  if (n.includes('car')) return '🚗'
  if (n.includes('shop')) return '🛍️'
  if (n.includes('dental')) return '🦷'
  if (n.includes('health')) return '🩺'
  if (n.includes('kid')) return '🧸'
  if (n.includes('entertain')) return '🎟️'
  return '💳'
}
