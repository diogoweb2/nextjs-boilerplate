'use client'

/**
 * "How did the month go?" — the look-back that replaces the live pace panels
 * once a calendar month is over. Three separate answers, each coloured on its
 * own so one miss doesn't paint the whole month red:
 *
 *   · Surplus      — did we earn more than we spent?   (red only if we didn't)
 *   · Year target  — how much closer to Dec 31's target? (green if the year improved)
 *   · Discretionary— spent vs the goal in force that month, and what drove it
 *
 * The year target and discretionary goal use the plan as it stood that month
 * (see computeMonthRecap), not today's cap. BUSINESS_RULES.md §Month recap.
 */

import { useState } from 'react'
import { formatCurrency, formatCurrencyCompact, formatShortDate } from '@/app/lib/format'
import type { MonthRecap } from '@/app/lib/budget'
import type { BurndownData } from '@/app/lib/projection'
import { UnavoidableModal } from './UnavoidableModal'

type Tone = 'good' | 'warn' | 'bad'
const TONE: Record<Tone, { color: string; glyph: string }> = {
  good: { color: 'var(--positive)', glyph: '✓' },
  warn: { color: 'var(--warning)', glyph: '⚠' },
  bad: { color: 'var(--negative)', glyph: '✗' },
}

const signed = (n: number) => `${n >= 0 ? '+' : '−'}${formatCurrencyCompact(Math.abs(n))}`

function Chip({ tone, children }: { tone: Tone; children: React.ReactNode }) {
  const t = TONE[tone]
  return (
    <span
      className="inline-flex w-fit items-center gap-1 rounded-full px-2.5 py-1 text-xs font-semibold"
      style={{ color: t.color, background: `color-mix(in srgb, ${t.color} 12%, transparent)` }}
    >
      <span aria-hidden>{t.glyph}</span>
      {children}
    </span>
  )
}

function Bar({ frac, tone }: { frac: number; tone: Tone }) {
  return (
    <div className="h-2.5 w-full overflow-hidden rounded-full" style={{ background: 'var(--surface-2)' }}>
      <div
        className="h-full rounded-full"
        style={{ width: `${Math.max(0, Math.min(1, frac)) * 100}%`, background: TONE[tone].color }}
      />
    </div>
  )
}

export function MonthRecapCard({
  recap,
  data,
  monthIso,
  periodLabel,
  topCategories,
  unavoidableTotal,
}: {
  recap: MonthRecap
  data: BurndownData
  monthIso: string
  periodLabel: string
  topCategories: { name: string; amount: number }[]
  unavoidableTotal: number
}) {
  const [showUnavoidable, setShowUnavoidable] = useState(false)
  const monthName = formatShortDate(`${monthIso}-01`).split(' ')[0]

  // --- Surplus
  const surplusTone: Tone = recap.net >= 0 ? 'good' : 'bad'

  // --- Year target: lead with what the month did for the year (progress), and
  // keep "what staying on track needed" as the small print.
  const metTarget = recap.net >= recap.neededNet
  const short = recap.neededNet - recap.net
  const improved = recap.net > 0
  const yearTone: Tone = improved ? 'good' : 'bad'
  const aheadAlready = recap.ytdBefore >= recap.targetNet
  const yearBig = improved
    ? `${formatCurrencyCompact(recap.net)} ${aheadAlready ? 'further ahead' : 'closer'}`
    : `${formatCurrencyCompact(-recap.net)} further away`

  // --- Discretionary
  const goal = data.budget
  const spent = data.spentToDate
  const over = spent - goal
  const discTone: Tone = over <= 0 ? 'good' : recap.net >= 0 ? 'warn' : 'bad'
  const ranOutIdx = data.remaining.findIndex((r) => r !== null && r < 0)
  const ranOutOn =
    over > 0 && ranOutIdx >= 0 ? formatShortDate(`${monthIso}-${String(ranOutIdx + 1).padStart(2, '0')}`) : null

  // --- Headline: the month's effect on the year, plus the streak.
  const nth = (n: number) => {
    const v = n % 100
    return `${n}${v >= 11 && v <= 13 ? 'th' : (['th', 'st', 'nd', 'rd'][n % 10] ?? 'th')}`
  }
  const streak = recap.improvingStreak
  const face = metTarget ? '😌' : improved ? '🙂' : '😰'
  const verdict = improved
    ? `${monthName} moved you ${formatCurrencyCompact(recap.net)} ${aheadAlready ? 'further past' : 'closer to'} ${formatCurrencyCompact(recap.targetNet)}` +
      (streak >= 2 ? `, the ${nth(streak)} month in a row the year improved.` : '.')
    : `${monthName} set the year back ${formatCurrencyCompact(-recap.net)}.`

  const cell = 'flex flex-col gap-3 rounded-lg border border-[var(--border)] p-4'
  const big = 'text-3xl font-bold tabular-nums'

  return (
    <div className="flex flex-col gap-3">
      <div className="flex items-center gap-3">
        <span className="text-3xl leading-none" aria-hidden>
          {face}
        </span>
        <div>
          <div className="text-base font-semibold text-[var(--foreground)]">{verdict}</div>
          <div className="text-xs text-[var(--muted)]">{periodLabel} · finished month</div>
        </div>
      </div>

      <div className="grid grid-cols-1 gap-4 md:grid-cols-3">
        {/* Surplus */}
        <div className={cell}>
          <div className="text-xs text-[var(--muted)]">Money in − money out</div>
          <div className={big} style={{ color: TONE[surplusTone].color }}>
            {signed(recap.net)}
          </div>
          <div className="text-xs text-[var(--muted)]">
            earned <span className="font-semibold text-[var(--foreground)]">{formatCurrencyCompact(recap.income)}</span> ·
            spent <span className="font-semibold text-[var(--foreground)]">{formatCurrencyCompact(recap.spend)}</span>
          </div>
          <div className="mt-auto">
            <Chip tone={surplusTone}>{recap.net >= 0 ? 'Surplus' : 'Deficit'}</Chip>
          </div>
        </div>

        {/* Year target */}
        <div className={cell}>
          <div className="text-xs text-[var(--muted)]">
            Year target · {formatCurrencyCompact(recap.targetNet)} by Dec 31
          </div>
          <div className={big} style={{ color: TONE[yearTone].color }}>
            {yearBig}
          </div>
          <div className="text-xs text-[var(--muted)]">
            needed <span className="font-semibold text-[var(--foreground)]">{signed(recap.neededNet)}</span> to stay on
            track{!metTarget && <> · {formatCurrencyCompact(short)} to go</>}
          </div>
          <div className="mt-auto flex flex-col gap-1 text-xs text-[var(--muted)]">
            <Chip tone={metTarget ? 'good' : improved ? 'warn' : 'bad'}>
              {metTarget ? 'On track' : improved ? 'Improving, not on track yet' : 'Lost ground'}
            </Chip>
            <span>
              Year now <span className="font-semibold text-[var(--foreground)]">{signed(recap.ytdAfter)}</span>
            </span>
          </div>
        </div>

        {/* Discretionary */}
        <div className={cell}>
          <div className="text-xs text-[var(--muted)]">Discretionary vs goal</div>
          <div className={big} style={{ color: TONE[discTone].color }}>
            {goal <= 0
              ? formatCurrencyCompact(spent)
              : `${formatCurrencyCompact(Math.abs(over))} ${over > 0 ? 'over' : 'under'}`}
          </div>
          <div className="text-xs text-[var(--muted)]">
            spent <span className="font-semibold text-[var(--foreground)]">{formatCurrencyCompact(spent)}</span>
            {goal > 0 ? (
              <>
                {' '}of {formatCurrencyCompact(goal)} goal{ranOutOn && <> · ran out {ranOutOn}</>}
              </>
            ) : (
              ' · no room left after bills that month'
            )}
          </div>
          {goal > 0 && <Bar frac={spent / goal} tone={discTone} />}
          {topCategories.length > 0 && (
            <ul className="mt-auto flex flex-col gap-0.5 text-xs">
              {topCategories.map((c) => (
                <li key={c.name} className="flex justify-between gap-2">
                  <a
                    href={`/transactions?category=${encodeURIComponent(c.name)}&month=${monthIso}`}
                    className="text-[var(--muted)] hover:text-[var(--foreground)]"
                  >
                    {c.name}
                  </a>
                  <span className="tabular-nums">{formatCurrencyCompact(c.amount)}</span>
                </li>
              ))}
            </ul>
          )}
        </div>
      </div>

      <div className="flex text-xs text-[var(--muted)]">
        <button
          type="button"
          onClick={() => setShowUnavoidable(true)}
          className="ml-auto underline decoration-dotted underline-offset-2 hover:text-[var(--foreground)]"
        >
          {formatCurrency(unavoidableTotal)} unavoidable excluded →
        </button>
      </div>
      {showUnavoidable && <UnavoidableModal onClose={() => setShowUnavoidable(false)} />}
    </div>
  )
}
