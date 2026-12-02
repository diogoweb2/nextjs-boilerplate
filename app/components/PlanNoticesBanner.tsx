'use client'

import { useState, useTransition } from 'react'
import { useRouter } from 'next/navigation'
import { dismissPlanNotice, type PlanNotice } from '@/app/actions/payment-plans'
import { formatAgo } from '@/app/lib/format'

/**
 * "Your plan's payment changed" — automatic changes (a charge added to a linked
 * project, a refund, a changed charge) the owner hasn't acknowledged. Shown on
 * the dashboard and the Plans page until dismissed (DB-backed, every device).
 */
export function PlanNoticesBanner({ notices, compact = false }: { notices: PlanNotice[]; compact?: boolean }) {
  const router = useRouter()
  const [hidden, setHidden] = useState<Set<number>>(new Set())
  const [pending, startTransition] = useTransition()
  const shown = notices.filter((n) => !hidden.has(n.id))
  if (shown.length === 0) return null

  const dismiss = (id: number | null) => {
    setHidden((cur) => new Set(id == null ? notices.map((n) => n.id) : [...cur, id]))
    startTransition(async () => {
      await dismissPlanNotice(id)
      router.refresh()
    })
  }

  return (
    <div
      role="status"
      className={`rounded-2xl border border-[color-mix(in_srgb,var(--accent)_35%,var(--border))] bg-[color-mix(in_srgb,var(--accent)_7%,var(--surface))] ${compact ? 'p-3' : 'p-4'} ${pending ? 'opacity-80' : ''}`}
    >
      <div className="mb-2 flex items-center justify-between gap-3">
        <div className="flex items-center gap-2 text-sm font-semibold">
          <span aria-hidden="true">💳</span>
          {shown.length === 1 ? 'A payment plan changed' : `${shown.length} payment plan changes`}
        </div>
        {shown.length > 1 && (
          <button
            onClick={() => dismiss(null)}
            className="text-xs font-medium text-[var(--muted)] hover:text-[var(--foreground)]"
          >
            Dismiss all
          </button>
        )}
      </div>
      <ul className="flex flex-col gap-2">
        {shown.map((n) => (
          <li key={n.id} className="flex items-start gap-3 text-sm">
            <div className="min-w-0 flex-1">
              <a href={`/plans/${n.planId}`} className="font-medium hover:underline">
                {n.planEmoji} {n.planName}
              </a>{' '}
              <span className="text-[var(--muted)]">· {formatAgo(n.createdAt)}</span>
              <p className="leading-snug">{n.message}</p>
            </div>
            <button
              onClick={() => dismiss(n.id)}
              aria-label={`Dismiss the change to ${n.planName}`}
              className="shrink-0 rounded-md px-2 py-1 text-xs font-medium text-[var(--muted)] hover:bg-[var(--surface-2)] hover:text-[var(--foreground)]"
            >
              Got it
            </button>
          </li>
        ))}
      </ul>
    </div>
  )
}
