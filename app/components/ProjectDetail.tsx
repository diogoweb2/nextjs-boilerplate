'use client'

import { useEffect, useRef, useState, useTransition } from 'react'
import Link from 'next/link'
import { useRouter } from 'next/navigation'
import {
  updateProject,
  deleteProject,
  addTransactionsToProject,
  removeTransactionsFromProject,
  dismissCandidates,
  approveAutoFillReview,
  runProjectAutoFill,
  searchProjectTransactions,
  setProjectCover,
  removeProjectCover,
  type ProjectDetail,
  type ProjectSearchHit,
  type ProjectTxn,
} from '@/app/actions/projects'
import { type AutoFill } from '@/db/schema'
import { formatCurrency, formatLongDate } from '@/app/lib/format'
import { Card } from '@/app/components/AppShell'
import { PaymentPlanDialog, type PlanDialogDone } from '@/app/components/PaymentPlanDialog'

export function ProjectDetailView({
  detail,
  candidates,
  autoFillReviews,
  selfName,
  partnerName,
  linkedPlans = [],
}: {
  detail: ProjectDetail
  candidates: ProjectTxn[]
  autoFillReviews: ProjectTxn[]
  selfName: string
  partnerName: string
  /** Payment plans linked to this project — new members join them automatically (§29). */
  linkedPlans?: { id: number; name: string; emoji: string }[]
}) {
  const router = useRouter()
  const [pending, startTransition] = useTransition()
  const [editing, setEditing] = useState(false)
  const [refreshResult, setRefreshResult] = useState<{ added: number; review: number } | null>(null)
  // "Spread this trip over months" (§29): the plan dialog, and its confirmation.
  const [planOpen, setPlanOpen] = useState(false)
  const [planDone, setPlanDone] = useState<PlanDialogDone | null>(null)
  const fileRef = useRef<HTMLInputElement>(null)

  const refresh = () => router.refresh()
  const run = (fn: () => Promise<void>) =>
    startTransition(async () => {
      await fn()
      refresh()
    })

  const handleRefreshAutoFill = () => {
    startTransition(async () => {
      const result = await runProjectAutoFill(detail.id)
      setRefreshResult(result)
      refresh()
    })
  }

  const range =
    detail.startDate && detail.endDate
      ? `${formatLongDate(detail.startDate)} – ${formatLongDate(detail.endDate)}`
      : detail.startDate
        ? `from ${formatLongDate(detail.startDate)}`
        : null

  const maxCat = Math.max(1, ...detail.byCategory.map((c) => Math.abs(c.total)))

  const onCoverPicked = (file: File | null) => {
    if (!file) return
    const fd = new FormData()
    fd.set('projectId', String(detail.id))
    fd.set('file', file)
    run(() => setProjectCover(fd))
  }

  const autoFillLabel =
    detail.autoFill === 'self'
      ? `${selfName}'s cards`
      : detail.autoFill === 'partner'
        ? `${partnerName}'s cards`
        : detail.autoFill === 'both'
          ? 'both cards'
          : null

  // The plan entry point sits next to Edit; on a phone it drops to its own
  // full-width row under the header (order-last + w-full) so nothing squeezes.
  const planEntryClass =
    'order-last inline-flex w-full min-w-0 items-center justify-center gap-1.5 rounded-lg border border-[color-mix(in_srgb,var(--accent)_40%,var(--border))] bg-[color-mix(in_srgb,var(--accent)_9%,var(--surface))] px-3 py-1.5 text-sm font-medium text-[var(--foreground)] transition-colors hover:border-[var(--accent)] hover:bg-[color-mix(in_srgb,var(--accent)_14%,var(--surface))] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent)] disabled:opacity-40 sm:order-none sm:w-auto'
  const linkedPlan = linkedPlans[0] ?? null

  return (
    <div className={`flex flex-col gap-4 ${pending ? 'opacity-70 transition-opacity' : ''}`}>
      <div className="flex flex-wrap items-center gap-2">
        <Link href="/manage/projects" className="mr-auto text-sm text-[var(--muted)] hover:text-[var(--foreground)]">
          ← Projects
        </Link>
        {detail.autoFill && detail.startDate && detail.endDate && (
          <button
            onClick={handleRefreshAutoFill}
            disabled={pending}
            className="rounded-lg border border-[var(--border)] px-3 py-1.5 text-sm font-medium text-[var(--muted)] hover:text-[var(--foreground)] disabled:opacity-40"
          >
            Refresh auto-fill
          </button>
        )}
        {linkedPlan ? (
          <Link
            href={`/plans/${linkedPlan.id}`}
            className={planEntryClass}
            title="Charges added to this project join the plan automatically"
          >
            <span aria-hidden="true">💳</span>
            <span className="truncate">
              In payment plan:{' '}
              <span className="font-semibold">
                {linkedPlan.emoji} {linkedPlan.name}
              </span>
            </span>
            {linkedPlans.length > 1 && (
              <span className="shrink-0 text-xs text-[var(--muted)]">+{linkedPlans.length - 1} more</span>
            )}
            <span aria-hidden="true" className="shrink-0 text-[var(--muted)]">
              →
            </span>
          </Link>
        ) : (
          detail.members.length > 0 && (
            <button
              type="button"
              onClick={() => setPlanOpen(true)}
              disabled={pending}
              className={planEntryClass}
              aria-haspopup="dialog"
            >
              <span aria-hidden="true">💳</span>
              Spread this trip over months
            </button>
          )
        )}
        <button
          onClick={() => setEditing((v) => !v)}
          className="rounded-lg border border-[var(--border)] px-3 py-1.5 text-sm font-medium text-[var(--muted)] hover:text-[var(--foreground)]"
        >
          {editing ? 'Done' : 'Edit'}
        </button>
      </div>

      {planDone && (
        <div
          role="status"
          className="animate-in flex flex-wrap items-center gap-x-3 gap-y-1 rounded-xl border border-[color-mix(in_srgb,var(--accent)_40%,var(--border))] bg-[color-mix(in_srgb,var(--accent)_9%,var(--surface))] px-4 py-2.5 text-sm"
        >
          <span>
            ✓ {planDone.created ? 'Created' : 'Added to'} <strong>{planDone.planName}</strong>. {planDone.message}
          </span>
          <Link href={`/plans/${planDone.planId}`} className="font-medium text-[var(--accent)] hover:underline">
            View plan →
          </Link>
          <button
            onClick={() => setPlanDone(null)}
            aria-label="Dismiss"
            className="ml-auto text-xs text-[var(--muted)] hover:text-[var(--foreground)]"
          >
            ✕
          </button>
        </div>
      )}

      {planOpen && (
        <PaymentPlanDialog
          project={{ id: detail.id, name: detail.name, emoji: detail.emoji, memberCount: detail.members.length }}
          onClose={() => setPlanOpen(false)}
          onDone={(r) => {
            setPlanOpen(false)
            setPlanDone(r)
            router.refresh()
          }}
        />
      )}

      {/* Refresh result banner */}
      {refreshResult && (
        <div className="rounded-lg border border-[var(--border)] bg-[var(--surface-2)] px-4 py-2.5 text-sm">
          Auto-fill complete: <span className="font-medium">{refreshResult.added}</span> added
          {refreshResult.review > 0 && (
            <>, <span className="font-medium">{refreshResult.review}</span> sent to review</>
          )}
          {refreshResult.added === 0 && refreshResult.review === 0 && ' — no new transactions found'}
          <button
            onClick={() => setRefreshResult(null)}
            className="ml-3 text-xs text-[var(--muted)] hover:text-[var(--foreground)]"
          >
            ✕
          </button>
        </div>
      )}

      {/* Cover + header */}
      <div className="card overflow-hidden">
        <div
          className="relative flex h-40 items-center justify-center"
          style={{ background: `color-mix(in srgb, ${detail.color} 18%, var(--surface))` }}
        >
          {detail.coverImageUrl ? (
            // eslint-disable-next-line @next/next/no-img-element
            <img src={detail.coverImageUrl} alt="" className="h-full w-full object-cover" />
          ) : (
            <span className="text-6xl">{detail.emoji}</span>
          )}
          <div className="absolute bottom-2 right-2 flex gap-2">
            <input
              ref={fileRef}
              type="file"
              accept="image/*"
              className="hidden"
              onChange={(e) => onCoverPicked(e.target.files?.[0] ?? null)}
            />
            <button
              onClick={() => fileRef.current?.click()}
              className="rounded-lg bg-black/50 px-2.5 py-1 text-xs font-medium text-white backdrop-blur"
            >
              {detail.coverImageUrl ? 'Replace photo' : '+ Cover photo'}
            </button>
            {detail.coverImageUrl && (
              <button
                onClick={() => run(() => removeProjectCover(detail.id))}
                className="rounded-lg bg-black/50 px-2.5 py-1 text-xs font-medium text-white backdrop-blur"
              >
                Remove
              </button>
            )}
          </div>
        </div>
        <div className="p-4">
          <div className="flex items-center gap-2">
            <span className="text-2xl">{detail.emoji}</span>
            <h1 className="text-xl font-bold tracking-tight">{detail.name}</h1>
          </div>
          {range && <p className="mt-0.5 text-sm text-[var(--muted)]">{range}</p>}
          {autoFillLabel && (
            <p className="mt-0.5 text-xs text-[var(--muted)]">
              Auto-filling {autoFillLabel}
            </p>
          )}
          {detail.notes && <p className="mt-2 text-sm text-[var(--foreground)]">{detail.notes}</p>}
          {linkedPlans.map((p) => (
            <p key={p.id} className="mt-1 text-xs text-[var(--muted)]">
              💳 Linked to payment plan{' '}
              <Link href={`/plans/${p.id}`} className="font-medium text-[var(--accent)] hover:underline">
                {p.emoji} {p.name}
              </Link>{' '}
              — transactions added here join it automatically.
            </p>
          ))}
          <div className="mt-3 flex items-baseline gap-2">
            <span className="text-2xl font-bold tabular-nums">{formatCurrency(detail.total)}</span>
            <span className="text-sm text-[var(--muted)]">
              · {detail.members.length} {detail.members.length === 1 ? 'item' : 'items'}
            </span>
          </div>
        </div>
      </div>

      {editing && (
        <EditForm
          detail={detail}
          selfName={selfName}
          partnerName={partnerName}
          onSaved={refresh}
          onDeleted={() => router.push('/projects')}
        />
      )}

      {/* Breakdowns */}
      {detail.byCategory.length > 0 && (
        <Card title="By category">
          <div className="flex flex-col gap-2">
            {detail.byCategory.map((c) => (
              <div key={c.name} className="flex items-center gap-3">
                <span className="w-28 shrink-0 truncate text-sm">{c.name}</span>
                <div className="h-2 flex-1 overflow-hidden rounded-full bg-[var(--surface-2)]">
                  <div
                    className="h-full rounded-full"
                    style={{ width: `${(Math.abs(c.total) / maxCat) * 100}%`, background: c.color }}
                  />
                </div>
                <span className="w-20 shrink-0 text-right text-sm font-medium tabular-nums">
                  {formatCurrency(c.total)}
                </span>
              </div>
            ))}
          </div>
          {detail.byPerson.length > 1 && (
            <div className="mt-4 flex flex-wrap gap-4 border-t border-[var(--border)] pt-3 text-sm">
              {detail.byPerson.map((p) => (
                <span key={p.person} className="text-[var(--muted)]">
                  {p.person}:{' '}
                  <span className="font-medium text-[var(--foreground)] tabular-nums">
                    {formatCurrency(p.total)}
                  </span>
                </span>
              ))}
            </div>
          )}
        </Card>
      )}

      {/* Auto-fill review: recurring/bill-like transactions flagged during auto-fill */}
      {autoFillReviews.length > 0 && (
        <Card
          title={`Auto-filled — needs review (${autoFillReviews.length})`}
          action={
            <div className="flex gap-2">
              <button
                onClick={() =>
                  run(() => approveAutoFillReview(detail.id, autoFillReviews.map((t) => t.id)))
                }
                className="rounded-lg bg-[var(--accent)] px-2.5 py-1 text-xs font-medium text-[var(--accent-fg)]"
              >
                Add all
              </button>
              <button
                onClick={() =>
                  run(() => dismissCandidates(detail.id, autoFillReviews.map((t) => t.id)))
                }
                className="rounded-lg border border-[var(--border)] px-2.5 py-1 text-xs font-medium text-[var(--muted)] hover:text-[var(--foreground)]"
              >
                Dismiss all
              </button>
            </div>
          }
        >
          <p className="mb-3 text-xs text-[var(--muted)]">
            These look like recurring bills rather than trip expenses. Add the ones that
            belong, dismiss the ones that don’t — dismissed rows won’t reappear.
          </p>
          <div className="card divide-y divide-[var(--border)] overflow-hidden">
            {autoFillReviews.map((t) => (
              <MemberRow
                key={t.id}
                t={t}
                actionLabel="+ Add"
                onAction={() => run(() => approveAutoFillReview(detail.id, [t.id]))}
                secondaryLabel="Dismiss"
                onSecondary={() => run(() => dismissCandidates(detail.id, [t.id]))}
              />
            ))}
          </div>
        </Card>
      )}

      {/* Unknown-country candidates (existing "Suggested — review") */}
      {candidates.length > 0 && (
        <Card
          title={`Suggested — review (${candidates.length})`}
          action={
            <div className="flex gap-2">
              <button
                onClick={() => run(() => addTransactionsToProject(detail.id, candidates.map((c) => c.id)))}
                className="rounded-lg bg-[var(--accent)] px-2.5 py-1 text-xs font-medium text-[var(--accent-fg)]"
              >
                Add all
              </button>
              <button
                onClick={() => run(() => dismissCandidates(detail.id, candidates.map((c) => c.id)))}
                className="rounded-lg border border-[var(--border)] px-2.5 py-1 text-xs font-medium text-[var(--muted)] hover:text-[var(--foreground)]"
              >
                Dismiss all
              </button>
            </div>
          }
        >
          <p className="mb-3 text-xs text-[var(--muted)]">
            In the project’s dates but we can’t tell if they were abroad (Amex / bank
            rows carry no country). Add the ones that belong, dismiss the rest — dismissed
            rows won’t show up here again.
          </p>
          <div className="card divide-y divide-[var(--border)] overflow-hidden">
            {candidates.map((t) => (
              <MemberRow
                key={t.id}
                t={t}
                actionLabel="+ Add"
                onAction={() => run(() => addTransactionsToProject(detail.id, [t.id]))}
                secondaryLabel="Dismiss"
                onSecondary={() => run(() => dismissCandidates(detail.id, [t.id]))}
              />
            ))}
          </div>
        </Card>
      )}

      {/* Find any transaction from the last 2 years and add it (bookings are often
          paid a season ahead, so the project's own date window won't find them). */}
      <AddTransactionSearch
        projectId={detail.id}
        onAdd={(id) => run(() => addTransactionsToProject(detail.id, [id]))}
      />

      {/* Members */}
      <Card title={`Transactions (${detail.members.length})`}>
        {detail.members.length === 0 ? (
          <p className="py-6 text-center text-sm text-[var(--muted)]">
            No transactions yet. Add them from the{' '}
            <Link href="/transactions" className="text-[var(--accent)] underline">
              Activity page
            </Link>{' '}
            (select rows → “Add to project”).
          </p>
        ) : (
          <div className="card divide-y divide-[var(--border)] overflow-hidden">
            {detail.members.map((t) => (
              <MemberRow
                key={t.id}
                t={t}
                actionLabel="✕ Remove"
                onAction={() => run(() => removeTransactionsFromProject(detail.id, [t.id]))}
              />
            ))}
          </div>
        )}
      </Card>
    </div>
  )
}

/**
 * "Add a transaction" — live search over the last two years, so a campground
 * booked in December can be dropped into next summer's project. Debounced;
 * a stale response from an earlier keystroke is discarded (seq guard).
 */
function AddTransactionSearch({
  projectId,
  onAdd,
}: {
  projectId: number
  onAdd: (txnId: number) => void
}) {
  const [query, setQuery] = useState('')
  const [hits, setHits] = useState<ProjectSearchHit[]>([])
  const [searching, setSearching] = useState(false)
  const [added, setAdded] = useState<number[]>([])
  const seq = useRef(0)
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null)

  // Cancel a pending search if the page navigates away mid-keystroke.
  useEffect(() => () => { if (timer.current) clearTimeout(timer.current) }, [])

  const onQuery = (value: string) => {
    setQuery(value)
    if (timer.current) clearTimeout(timer.current)
    const q = value.trim()
    if (q.length < 2) {
      setHits([])
      setSearching(false)
      return
    }
    setSearching(true)
    const mine = ++seq.current
    timer.current = setTimeout(async () => {
      const rows = await searchProjectTransactions(projectId, q)
      if (seq.current !== mine) return // a newer keystroke owns the results now
      setHits(rows)
      setSearching(false)
    }, 250)
  }

  const add = (id: number) => {
    setAdded((prev) => (prev.includes(id) ? prev : [...prev, id]))
    onAdd(id)
  }

  const typed = query.trim().length >= 2

  return (
    <Card title="Add a transaction">
      <input
        value={query}
        onChange={(e) => onQuery(e.target.value)}
        placeholder="Search merchant, description or amount…"
        className="w-full rounded-lg border border-[var(--border)] bg-[var(--surface)] px-3 py-2 text-sm outline-none focus:border-[var(--accent)]"
      />
      <p className="mt-2 text-xs text-[var(--muted)]">
        Searches every transaction from the last 2 years — bookings paid a season
        ahead show up here even though they sit outside the project&apos;s dates.
      </p>
      {typed && (
        <div className="mt-3">
          {searching && hits.length === 0 ? (
            <p className="py-4 text-center text-sm text-[var(--muted)]">Searching…</p>
          ) : hits.length === 0 ? (
            <p className="py-4 text-center text-sm text-[var(--muted)]">
              Nothing matches “{query.trim()}” in the last 2 years.
            </p>
          ) : (
            <div className="card divide-y divide-[var(--border)] overflow-hidden">
              {hits.map((t) => {
                const inProject = t.inProject || added.includes(t.id)
                return (
                  <MemberRow
                    key={t.id}
                    t={t}
                    actionLabel={inProject ? '✓ Added' : '+ Add'}
                    onAction={() => {
                      if (!inProject) add(t.id)
                    }}
                  />
                )
              })}
            </div>
          )}
        </div>
      )}
    </Card>
  )
}

function MemberRow({
  t,
  actionLabel,
  onAction,
  secondaryLabel,
  onSecondary,
}: {
  t: ProjectTxn
  actionLabel: string
  onAction: () => void
  secondaryLabel?: string
  onSecondary?: () => void
}) {
  return (
    <div className="flex items-center gap-3 p-3">
      <span className="h-8 w-1 shrink-0 rounded-full" style={{ background: t.categoryColor }} />
      <div className="min-w-0 flex-1">
        <div className="truncate text-sm font-medium">{t.merchantName}</div>
        <div className="text-xs text-[var(--muted)]">
          {formatLongDate(t.txnDate)} · {t.categoryName} · {t.source}
          {t.country ? ` · ${t.country}` : ''} · {t.person}
        </div>
      </div>
      <span className={`shrink-0 text-sm font-semibold tabular-nums ${t.amount < 0 ? 'text-[var(--positive)]' : ''}`}>
        {t.amount < 0 ? '+' : ''}
        {formatCurrency(Math.abs(t.amount))}
      </span>
      <button
        onClick={onAction}
        className="shrink-0 rounded-md px-2 py-1 text-xs font-medium text-[var(--muted)] hover:bg-[var(--surface-2)] hover:text-[var(--foreground)]"
      >
        {actionLabel}
      </button>
      {secondaryLabel && onSecondary && (
        <button
          onClick={onSecondary}
          className="shrink-0 rounded-md px-2 py-1 text-xs font-medium text-[var(--muted)] hover:bg-[var(--surface-2)] hover:text-[var(--foreground)]"
        >
          {secondaryLabel}
        </button>
      )}
    </div>
  )
}

function EditForm({
  detail,
  selfName,
  partnerName,
  onSaved,
  onDeleted,
}: {
  detail: ProjectDetail
  selfName: string
  partnerName: string
  onSaved: () => void
  onDeleted: () => void
}) {
  const [pending, startTransition] = useTransition()
  const [name, setName] = useState(detail.name)
  const [emoji, setEmoji] = useState(detail.emoji)
  const [startDate, setStartDate] = useState(detail.startDate ?? '')
  const [endDate, setEndDate] = useState(detail.endDate ?? '')
  const [notes, setNotes] = useState(detail.notes ?? '')
  const [autoFill, setAutoFill] = useState<AutoFill | ''>(detail.autoFill ?? '')

  const save = () =>
    startTransition(async () => {
      await updateProject(detail.id, {
        name,
        emoji,
        startDate: startDate || null,
        endDate: endDate || null,
        notes,
        autoFill: (autoFill as AutoFill) || null,
      })
      onSaved()
    })

  const remove = () =>
    startTransition(async () => {
      await deleteProject(detail.id)
      onDeleted()
    })

  const autoFillOptions: { value: AutoFill | ''; label: string }[] = [
    { value: '', label: 'Off' },
    { value: 'self', label: `${selfName}'s cards` },
    { value: 'partner', label: `${partnerName}'s cards` },
    { value: 'both', label: 'Both' },
  ]

  return (
    <Card title="Edit project">
      <div className="flex flex-col gap-3">
        <div className="flex gap-2">
          <input
            value={emoji}
            onChange={(e) => setEmoji(e.target.value)}
            className="w-14 rounded-lg border border-[var(--border)] bg-[var(--surface)] px-2 py-2 text-center text-lg"
          />
          <input
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder="Project name"
            className="flex-1 rounded-lg border border-[var(--border)] bg-[var(--surface)] px-3 py-2 text-sm outline-none focus:border-[var(--accent)]"
          />
        </div>
        <div className="flex flex-wrap items-center gap-3">
          <label className="flex items-center gap-2 text-xs text-[var(--muted)]">
            Start
            <input
              type="date"
              value={startDate}
              onChange={(e) => setStartDate(e.target.value)}
              className="rounded-lg border border-[var(--border)] bg-[var(--surface)] px-2 py-1 text-sm"
            />
          </label>
          <label className="flex items-center gap-2 text-xs text-[var(--muted)]">
            End
            <input
              type="date"
              value={endDate}
              onChange={(e) => setEndDate(e.target.value)}
              className="rounded-lg border border-[var(--border)] bg-[var(--surface)] px-2 py-1 text-sm"
            />
          </label>
        </div>
        <div className="flex flex-col gap-1">
          <label className="text-xs font-medium text-[var(--muted)]">Auto-add card transactions</label>
          <div className="flex flex-wrap gap-2">
            {autoFillOptions.map((opt) => (
              <button
                key={opt.value}
                type="button"
                onClick={() => setAutoFill(opt.value)}
                className={`rounded-lg border px-2.5 py-1 text-xs font-medium transition-colors ${
                  autoFill === opt.value
                    ? 'border-[var(--accent)] bg-[var(--accent)] text-[var(--accent-fg)]'
                    : 'border-[var(--border)] text-[var(--muted)] hover:text-[var(--foreground)]'
                }`}
              >
                {opt.label}
              </button>
            ))}
          </div>
        </div>
        <textarea
          value={notes}
          onChange={(e) => setNotes(e.target.value)}
          placeholder="Notes (optional)"
          rows={2}
          className="rounded-lg border border-[var(--border)] bg-[var(--surface)] px-3 py-2 text-sm outline-none focus:border-[var(--accent)]"
        />
        <div className="flex items-center justify-between">
          <button
            disabled={pending}
            onClick={save}
            className="rounded-lg bg-[var(--accent)] px-3 py-1.5 text-sm font-medium text-[var(--accent-fg)] disabled:opacity-40"
          >
            Save
          </button>
          <button
            disabled={pending}
            onClick={() => {
              if (confirm(`Delete "${detail.name}"? Transactions are kept; only the project is removed.`)) remove()
            }}
            className="rounded-lg px-3 py-1.5 text-sm font-medium text-[var(--negative)] hover:bg-[var(--surface-2)]"
          >
            Delete project
          </button>
        </div>
      </div>
    </Card>
  )
}
