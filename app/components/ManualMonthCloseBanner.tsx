'use client'

import { useState, useTransition } from 'react'
import { closeMonthManually } from '@/app/actions/budget'
import { formatMonth } from '@/app/lib/format'

/**
 * Days 1–3 of a month, while the data still ends in last month (no new-month row
 * imported yet): offer to close last month by hand so the monthly report and the
 * surplus split unlock without waiting for the first new-month charge to post.
 * Disappears on its own once a new-month transaction arrives (see app/lib/anchor.ts).
 */
export function ManualMonthCloseBanner({ month }: { month: string }) {
  const [pending, startTransition] = useTransition()
  const [error, setError] = useState<string | null>(null)
  const label = formatMonth(month)

  return (
    <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-[var(--border)] bg-[var(--surface)] px-4 py-3">
      <div className="min-w-0">
        <p className="text-sm font-medium text-[var(--foreground)]">{label} is over, but no new-month transactions have arrived yet.</p>
        <p className="text-xs text-[var(--muted)]">
          Close it now to see the {label} review and give the surplus a job. A late {label} charge may still land
          afterwards.
        </p>
        {error && <p className="mt-1 text-xs text-[var(--negative)]">{error}</p>}
      </div>
      <button
        onClick={() =>
          startTransition(async () => {
            setError(null)
            const res = await closeMonthManually(month)
            if (!res.ok) setError(res.error ?? 'Could not close the month.')
          })
        }
        disabled={pending}
        className="shrink-0 rounded-full bg-[var(--accent)] px-3.5 py-1.5 text-sm font-medium text-[var(--accent-fg)] transition-opacity hover:opacity-90 disabled:opacity-50"
      >
        {pending ? 'Closing…' : `Close ${label} now`}
      </button>
    </div>
  )
}
