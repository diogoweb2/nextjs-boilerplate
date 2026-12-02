'use client'

/**
 * "Move to payment plan" — the dialog behind the Activity select bar and the
 * project page's "Spread this trip over months" (BUSINESS_RULES.md §29). New
 * plan or add to an existing one, an optional amount already covered by a
 * savings goal, and three ways to pay (fixed monthly amount → end computed;
 * finish by a month / in N months → amount computed; the app's suggestion), all
 * previewed live with the same pure engine the server uses. From a project,
 * every eligible member starts ticked (untick what stays out, one by one or a
 * whole category at a time) and confirming also links the project to the plan.
 * Keyboard: Esc closes, Enter submits, Tab stays inside.
 */
import { useCallback, useEffect, useId, useMemo, useRef, useState, useTransition } from 'react'
import Link from 'next/link'
import {
  addProjectToPaymentPlan,
  addToPaymentPlan,
  createPaymentPlan,
  createProjectPaymentPlan,
  loadPlanDialogContext,
  loadProjectPlanDialogContext,
  type DialogTxn,
  type PlanDialogContext,
} from '@/app/actions/payment-plans'
import {
  addMonthsYm,
  computeSchedule,
  describeChange,
  monthLabel,
  money,
  monthsInclusive,
  round2,
  suggestPlan,
  withFrozen,
  type PlanSchedule,
  type PlanTerms,
} from '@/app/lib/payment-plans'
import { formatCurrency, formatCurrencyCompact, formatLongDate } from '@/app/lib/format'
import { MonthSelect, ScheduleStrip, defaultPlanEmoji } from '@/app/components/PaymentPlanBits'

export type PlanDialogDone = {
  planId: number
  planName: string
  message: string
  /** true = a new plan was created; false = charges joined an existing one. */
  created: boolean
}

/** Opened from a project page: its members are the charges, and the plan gets linked to it. */
export type PlanDialogProject = { id: number; name: string; emoji: string; memberCount: number }

type Mode = 'amount' | 'end' | 'suggested'

const FOCUSABLE = 'a[href],button:not([disabled]),input:not([disabled]),select:not([disabled]),textarea:not([disabled]),[tabindex]:not([tabindex="-1"])'

export function PaymentPlanDialog({
  txnIds = [],
  project,
  onClose,
  onDone,
}: {
  /** Activity: the selected rows. */
  txnIds?: number[]
  /** Project page: spread the project's members instead (and link it). */
  project?: PlanDialogProject
  onClose: () => void
  onDone: (r: PlanDialogDone) => void
}) {
  const [ctx, setCtx] = useState<PlanDialogContext | null>(null)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const panelRef = useRef<HTMLDivElement>(null)
  const titleId = useId()
  const idsKey = txnIds.join(',')
  const projectId = project?.id ?? null

  useEffect(() => {
    let alive = true
    const load =
      projectId != null
        ? loadProjectPlanDialogContext(projectId)
        : loadPlanDialogContext(idsKey ? idsKey.split(',').map(Number) : [])
    load
      .then((c) => alive && setCtx(c))
      .catch(() => alive && setLoadError('Couldn’t load your plans. Close this and try again.'))
    return () => {
      alive = false
    }
  }, [idsKey, projectId])

  const close = useCallback(() => {
    if (!busy) onClose()
  }, [busy, onClose])
  // The key handler reads the latest `close` through a ref, so the effect below
  // runs once per open — re-running it would bounce focus out of the dialog.
  const closeRef = useRef(close)
  useEffect(() => {
    closeRef.current = close
  }, [close])

  // Lock page scroll, trap Tab inside the dialog, close on Esc, and hand focus
  // back to whatever opened it.
  useEffect(() => {
    const opener = document.activeElement as HTMLElement | null
    const prevOverflow = document.body.style.overflow
    document.body.style.overflow = 'hidden'
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault()
        closeRef.current()
        return
      }
      if (e.key !== 'Tab' || !panelRef.current) return
      const nodes = [...panelRef.current.querySelectorAll<HTMLElement>(FOCUSABLE)].filter((n) => n.offsetParent !== null)
      if (nodes.length === 0) return
      const first = nodes[0]
      const last = nodes[nodes.length - 1]
      if (e.shiftKey && document.activeElement === first) {
        e.preventDefault()
        last.focus()
      } else if (!e.shiftKey && document.activeElement === last) {
        e.preventDefault()
        first.focus()
      }
    }
    document.addEventListener('keydown', onKey)
    return () => {
      document.removeEventListener('keydown', onKey)
      document.body.style.overflow = prevOverflow
      opener?.focus?.()
    }
  }, [])

  return (
    <div
      className="fixed inset-0 z-[60] flex items-end justify-center bg-black/55 backdrop-blur-[2px] sm:items-center sm:p-6"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) close()
      }}
    >
      <div
        ref={panelRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        className="animate-in flex max-h-[94dvh] w-full max-w-2xl flex-col overflow-hidden rounded-t-2xl border border-[var(--border)] bg-[var(--surface)] text-[var(--foreground)] shadow-2xl sm:rounded-2xl"
      >
        <div className="flex items-start justify-between gap-3 border-b border-[var(--border)] px-5 py-4">
          <div className="min-w-0">
            <h2 id={titleId} className="text-base font-semibold tracking-tight">
              {project ? (
                <>
                  Spread {project.emoji} {project.name} over months
                </>
              ) : (
                'Move to a payment plan'
              )}
            </h2>
            <p className="text-xs text-[var(--muted)]">
              {project
                ? 'Count it later, in equal parts, instead of in the months you paid — anything added to the project later joins the plan by itself.'
                : 'Count these charges later, in equal parts, instead of in the month you paid them.'}
            </p>
          </div>
          <button
            type="button"
            onClick={close}
            aria-label="Close"
            className="-mr-1 rounded-lg px-2 py-1 text-lg leading-none text-[var(--muted)] hover:bg-[var(--surface-2)] hover:text-[var(--foreground)]"
          >
            ×
          </button>
        </div>
        {loadError ? (
          <p className="p-6 text-sm text-[var(--negative)]">{loadError}</p>
        ) : ctx ? (
          <DialogBody ctx={ctx} project={project} onCancel={close} onBusy={setBusy} onDone={onDone} />
        ) : (
          <DialogSkeleton count={project ? project.memberCount : txnIds.length} />
        )}
      </div>
    </div>
  )
}

function DialogSkeleton({ count }: { count: number }) {
  return (
    <div className="flex flex-col gap-4 p-5" aria-busy="true" aria-live="polite">
      <p className="text-sm text-[var(--muted)]">
        Loading {count} charge{count === 1 ? '' : 's'}, your plans and goals…
      </p>
      {[0, 1, 2].map((i) => (
        <div key={i} className="h-16 animate-pulse rounded-xl bg-[var(--surface-2)]" />
      ))}
    </div>
  )
}

function parseMoney(v: string): number {
  const n = Number(v.replace(/[$,\s]/g, ''))
  return Number.isFinite(n) ? round2(n) : 0
}

function defaultName(txns: DialogTxn[]): string {
  if (txns.length === 0) return ''
  const biggest = [...txns].sort((a, b) => b.amount - a.amount)[0]
  return txns.length === 1 ? biggest.merchantName : `${biggest.merchantName} + ${txns.length - 1} more`
}

/** Mirrors the server's coverage: biggest charges first, capped at what each still owes. */
function allocateCoverage(txns: DialogTxn[], cover: number): Map<number, number> {
  const out = new Map<number, number>()
  let left = cover
  for (const t of [...txns].filter((x) => x.amount > 0).sort((a, b) => b.amount - a.amount)) {
    if (left <= 0.004) break
    const share = round2(Math.min(left, Math.max(0, t.amount - t.goalPaid)))
    if (share > 0) out.set(t.id, share)
    left = round2(left - share)
  }
  return out
}

function DialogBody({
  ctx,
  project,
  onCancel,
  onBusy,
  onDone,
}: {
  ctx: PlanDialogContext
  project?: PlanDialogProject
  onCancel: () => void
  onBusy: (b: boolean) => void
  onDone: (r: PlanDialogDone) => void
}) {
  const uid = useId()
  const cur = ctx.curMonth
  const usable = useMemo(() => ctx.txns.filter((t) => t.blocked == null), [ctx.txns])
  const blocked = ctx.txns.filter((t) => t.blocked != null)
  const openPlans = ctx.plans
  const defaultCat = ctx.categories.find((c) => c.id === ctx.defaultCategoryId)

  // From a project every eligible member starts ticked; the owner unticks what
  // stays out. From Activity the selection was already made — all usable rows go.
  const [picked, setPicked] = useState<Set<number>>(() => new Set(usable.map((t) => t.id)))
  const selected = useMemo(() => (project ? usable.filter((t) => picked.has(t.id)) : usable), [project, usable, picked])
  const leftOut = usable.length - selected.length

  const [target, setTarget] = useState<'new' | 'existing'>('new')
  const [planId, setPlanId] = useState<number | null>(
    (openPlans.find((p) => p.state !== 'complete') ?? openPlans[0])?.id ?? null
  )
  const [name, setName] = useState(() => project?.name ?? defaultName(usable))
  const [categoryId, setCategoryId] = useState<number | null>(ctx.defaultCategoryId)
  const [emoji, setEmoji] = useState(() => project?.emoji || defaultPlanEmoji(defaultCat?.name))
  // A project's own emoji counts as chosen: changing the category keeps it.
  const [emojiEdited, setEmojiEdited] = useState(!!project?.emoji)
  const [coverOn, setCoverOn] = useState(false)
  const [coverGoalId, setCoverGoalId] = useState<number | null>(ctx.goals[0]?.id ?? null)
  const [coverInput, setCoverInput] = useState('')
  const [mode, setMode] = useState<Mode>('suggested')
  const [startMonth, setStartMonth] = useState(ctx.defaultStartMonth)
  const [amountInput, setAmountInput] = useState('')
  const [endBy, setEndBy] = useState<'month' | 'count'>('month')
  const [endMonth, setEndMonth] = useState(addMonthsYm(ctx.defaultStartMonth, 11))
  const [countInput, setCountInput] = useState('12')
  const [showCharges, setShowCharges] = useState(!project && ctx.txns.length <= 4)
  const [error, setError] = useState<string | null>(null)
  const [pending, startTransition] = useTransition()

  // --- money (over the ticked charges) --------------------------------------
  const chargesTotal = round2(selected.reduce((s, t) => s + t.amount, 0))
  const alreadyCovered = round2(selected.reduce((s, t) => s + (t.amount > 0 ? Math.min(t.goalPaid, t.amount) : 0), 0))
  const movedTotal = round2(selected.reduce((s, t) => s + t.moved, 0))
  const unpaidPositive = round2(selected.reduce((s, t) => s + (t.amount > 0 ? Math.max(0, t.amount - t.goalPaid) : 0), 0))
  const goal = ctx.goals.find((g) => g.id === coverGoalId) ?? null
  const coverRequested = coverOn ? parseMoney(coverInput) : 0
  const coverEffective = coverOn && goal ? round2(Math.max(0, Math.min(coverRequested, goal.value, unpaidPositive))) : 0
  const spread = round2(movedTotal - coverEffective)
  const coverShares = useMemo(() => allocateCoverage(selected, coverEffective), [selected, coverEffective])

  // --- terms for a new plan ----------------------------------------------
  const suggestion = useMemo(() => suggestPlan(spread, startMonth, ctx.suggestion), [spread, startMonth, ctx.suggestion])
  const amountValue = parseMoney(amountInput)
  const endFromCount = addMonthsYm(startMonth, Math.max(1, Math.min(120, Math.floor(Number(countInput) || 0))) - 1)
  const chosenEnd = endBy === 'month' ? endMonth : endFromCount
  let terms: PlanTerms | null = null
  if (mode === 'suggested' && suggestion.monthlyAmount > 0) {
    terms = { mode: 'amount', monthlyAmount: suggestion.monthlyAmount, endMonth: null, startMonth, pausedAfter: null }
  } else if (mode === 'amount' && amountValue >= 1) {
    terms = { mode: 'amount', monthlyAmount: amountValue, endMonth: null, startMonth, pausedAfter: null }
  } else if (mode === 'end' && chosenEnd >= startMonth && (endBy === 'month' || Number(countInput) >= 1)) {
    terms = { mode: 'end', monthlyAmount: null, endMonth: chosenEnd, startMonth, pausedAfter: null }
  }
  const schedule: PlanSchedule | null =
    terms && spread > 0 ? computeSchedule(spread, terms, [], cur, { hasItems: true }) : null

  // --- adding to an existing plan ------------------------------------------
  const existing = openPlans.find((p) => p.id === planId) ?? null
  const existingState = ctx.planStates.find((p) => p.id === planId) ?? null
  const existingPreview = useMemo(() => {
    if (!existingState) return null
    const before = computeSchedule(existingState.principal, existingState.terms, existingState.entries, cur, {
      hasItems: existingState.itemCount > 0,
    })
    const frozen = withFrozen(existingState.principal, existingState.terms, existingState.entries, cur)
    const after = computeSchedule(existingState.principal + spread, existingState.terms, frozen, cur, { hasItems: true })
    return { before, after, text: describeChange(before, after, cur) }
  }, [existingState, spread, cur])

  // Original months that stop counting these charges.
  const releasedByMonth = useMemo(() => {
    const m = new Map<string, number>()
    for (const t of selected) {
      const moved = round2(t.moved - (coverShares.get(t.id) ?? 0))
      if (moved === 0) continue
      const ym = t.txnDate.slice(0, 7)
      m.set(ym, round2((m.get(ym) ?? 0) + moved))
    }
    return [...m.entries()].sort((a, b) => a[0].localeCompare(b[0]))
  }, [selected, coverShares])

  // What happens to the project link (project mode): a new plan or a plan with
  // no project gets linked; a plan that follows another project keeps its link.
  const linkedElsewhere =
    project && target === 'existing' && existing?.projectId != null && existing.projectId !== project.id
      ? existing.projectName ?? 'another project'
      : null
  const projectNotes: string[] = project
    ? [
        linkedElsewhere
          ? `${project.name} stays unlinked — this plan already follows ${linkedElsewhere}, so charges added to ${project.name} later won’t join it`
          : `Charges added to ${project.name} later join this plan automatically`,
        ...(leftOut > 0 && !linkedElsewhere
          ? [`${leftOut} unticked charge${leftOut === 1 ? '' : 's'} stay${leftOut === 1 ? 's' : ''} in ${leftOut === 1 ? 'its month' : 'their months'} and won’t be pulled in later`]
          : []),
      ]
    : []

  // Quick picks: spread over 6 / 12 / 18 months, rounded up to $10.
  const quickPicks = [6, 12, 18]
    .map((n) => ({ months: n, amount: Math.ceil(spread / n / 10) * 10 }))
    .filter((q) => q.amount >= 1 && spread > 0)

  const nameOk = name.trim().length > 0
  const canSubmit =
    !pending &&
    selected.length > 0 &&
    (target === 'new' ? nameOk && !!schedule && spread > 0 : !!existing && existing.id != null)

  const submit = (e?: React.FormEvent) => {
    e?.preventDefault()
    if (!canSubmit) return
    setError(null)
    onBusy(true)
    startTransition(async () => {
      const covered = coverEffective > 0 && goal ? { goalId: goal.id, amount: coverEffective } : null
      // From a project the server re-reads the members and takes all but the
      // unticked ones, so a charge that reached the project meanwhile still joins.
      const exclude = project ? usable.filter((t) => !picked.has(t.id)).map((t) => t.id) : []
      const linkNote = project && !linkedElsewhere ? ` Charges added to ${project.name} later join it automatically.` : ''
      try {
        if (target === 'new' && terms && schedule) {
          const fields = {
            name: name.trim(),
            emoji,
            categoryId,
            mode: terms.mode,
            monthlyAmount: terms.monthlyAmount,
            endMonth: terms.endMonth,
            startMonth,
            suggestionNote: mode === 'suggested' ? suggestion.reason : null,
            covered,
          }
          const res = project
            ? await createProjectPaymentPlan({ ...fields, projectId: project.id, excludeTransactionIds: exclude })
            : await createPaymentPlan({ ...fields, transactionIds: usable.map((t) => t.id) })
          if (!res.ok) {
            setError(res.error)
            return
          }
          onDone({
            planId: res.data!.id,
            planName: name.trim(),
            created: true,
            message:
              `${money(spread)} now counts as ${money(schedule.regularPayment ?? 0)}/mo from ${monthLabel(
                schedule.months[0].month
              )} to ${monthLabel(schedule.endMonth ?? schedule.months[0].month)}.` + linkNote,
          })
        } else if (existing) {
          const res = project
            ? await addProjectToPaymentPlan(existing.id, project.id, exclude, covered)
            : await addToPaymentPlan(existing.id, usable.map((t) => t.id), covered)
          if (!res.ok) {
            setError(res.error)
            return
          }
          const sentence = res.message ?? existingPreview?.text ?? ''
          onDone({
            planId: existing.id,
            planName: existing.name,
            created: false,
            message: `${sentence}${sentence && !/[.!]$/.test(sentence) ? '.' : ''}${linkNote}`.trim(),
          })
        }
      } catch (err) {
        setError(err instanceof Error ? err.message : 'Something went wrong — nothing was changed.')
      } finally {
        onBusy(false)
      }
    })
  }

  const category = ctx.categories.find((c) => c.id === categoryId) ?? null
  // The preview takes the colour of the plan the money lands in.
  const accent = (target === 'existing' ? existing?.categoryColor : category?.color) ?? 'var(--accent)'

  return (
    <form onSubmit={submit} className="flex min-h-0 flex-1 flex-col">
      <div className="flex min-h-0 flex-1 flex-col gap-5 overflow-y-auto px-5 py-4">
        {/* Selected charges */}
        {project ? (
          <ProjectCharges
            txns={ctx.txns}
            usable={usable}
            picked={picked}
            onPick={setPicked}
            chargesTotal={chargesTotal}
            alreadyCovered={alreadyCovered}
            open={showCharges}
            onToggleOpen={() => setShowCharges((v) => !v)}
          />
        ) : (
          <section aria-label="Selected charges">
            <button
              type="button"
              onClick={() => setShowCharges((v) => !v)}
              aria-expanded={showCharges}
              className="flex w-full items-center justify-between gap-3 rounded-xl bg-[var(--surface-2)] px-3 py-2.5 text-left"
            >
              <span className="text-sm">
                <span className="font-semibold">
                  {usable.length} charge{usable.length === 1 ? '' : 's'}
                </span>{' '}
                <span className="text-[var(--muted)]">·</span>{' '}
                <span className="font-semibold tabular-nums">{formatCurrency(chargesTotal)}</span>
                {alreadyCovered > 0 && (
                  <span className="text-[var(--muted)]"> · {formatCurrency(alreadyCovered)} already paid by goals</span>
                )}
                {blocked.length > 0 && (
                  <span className="text-[var(--warning)]"> · {blocked.length} can’t join</span>
                )}
              </span>
              <span className="text-xs text-[var(--muted)]">{showCharges ? 'Hide' : 'Show'}</span>
            </button>
            {showCharges && (
              <ul className="mt-2 flex max-h-48 flex-col divide-y divide-[var(--border)] overflow-y-auto rounded-xl border border-[var(--border)]">
                {ctx.txns.map((t) => (
                  <li key={t.id} className={`flex items-center gap-3 px-3 py-2 text-sm ${t.blocked ? 'opacity-55' : ''}`}>
                    <div className="min-w-0 flex-1">
                      <div className="truncate font-medium">{t.merchantName}</div>
                      <div className="text-xs text-[var(--muted)]">
                        {formatLongDate(t.txnDate)}
                        {t.blocked && (
                          <>
                            {' · '}
                            <span className="text-[var(--warning)]">
                              {t.planName ? `already in “${t.planName}”` : t.blocked}
                            </span>
                          </>
                        )}
                        {!t.blocked && t.goalPaid > 0 && ` · ${formatCurrency(t.goalPaid)} paid by a goal stays put`}
                        {!t.blocked && t.amount < 0 && ' · refund — lowers the plan'}
                      </div>
                    </div>
                    <span className={`shrink-0 tabular-nums font-semibold ${t.amount < 0 ? 'text-[var(--positive)]' : ''}`}>
                      {t.amount < 0 ? '+' : ''}
                      {formatCurrency(Math.abs(t.amount))}
                    </span>
                  </li>
                ))}
              </ul>
            )}
            {usable.length === 0 && (
              <p className="mt-2 rounded-lg border border-[color-mix(in_srgb,var(--warning)_40%,var(--border))] bg-[color-mix(in_srgb,var(--warning)_10%,transparent)] px-3 py-2 text-sm">
                None of these can go in a plan — card payments, income, transfers and charges already in a plan are
                left out.
              </p>
            )}
          </section>
        )}

        {/* Which plan */}
        <fieldset className="flex flex-col gap-3" disabled={usable.length === 0}>
          <legend className="mb-2 text-xs font-semibold uppercase tracking-wide text-[var(--muted)]">Plan</legend>
          <div className="grid grid-cols-2 gap-1 rounded-xl bg-[var(--surface-2)] p-1 text-sm font-medium" role="radiogroup" aria-label="Plan">
            {(['new', 'existing'] as const).map((k) => (
              <label
                key={k}
                className={`cursor-pointer rounded-lg px-3 py-1.5 text-center transition-colors has-[:focus-visible]:ring-2 has-[:focus-visible]:ring-[var(--accent)] ${
                  target === k ? 'bg-[var(--surface)] shadow-sm' : 'text-[var(--muted)] hover:text-[var(--foreground)]'
                } ${k === 'existing' && openPlans.length === 0 ? 'pointer-events-none opacity-40' : ''}`}
              >
                <input
                  type="radio"
                  name={`${uid}-target`}
                  value={k}
                  checked={target === k}
                  disabled={k === 'existing' && openPlans.length === 0}
                  onChange={() => setTarget(k)}
                  className="sr-only"
                />
                {k === 'new' ? 'New plan' : `Add to existing${openPlans.length ? ` (${openPlans.length})` : ''}`}
              </label>
            ))}
          </div>

          {target === 'new' ? (
            <div className="flex flex-col gap-2 sm:flex-row">
              <div className="flex min-w-0 flex-1 gap-2">
                <input
                  id={`${uid}-emoji`}
                  value={emoji}
                  onChange={(e) => {
                    setEmoji(e.target.value)
                    setEmojiEdited(true)
                  }}
                  className="w-12 shrink-0 rounded-lg border border-[var(--border)] bg-[var(--surface)] px-1 py-2 text-center text-lg"
                  aria-label="Icon"
                />
                <label htmlFor={`${uid}-name`} className="sr-only">
                  Plan name
                </label>
                <input
                  id={`${uid}-name`}
                  value={name}
                  autoFocus
                  onFocus={(e) => e.currentTarget.select()}
                  onChange={(e) => setName(e.target.value)}
                  placeholder="e.g. Trip to Lisbon 2027"
                  maxLength={80}
                  className="min-w-0 flex-1 rounded-lg border border-[var(--border)] bg-[var(--surface)] px-3 py-2 text-sm outline-none focus:border-[var(--accent)]"
                />
              </div>
              <label className="flex items-center gap-2 text-xs text-[var(--muted)]">
                <span className="sm:sr-only">Counts as</span>
                <select
                  value={categoryId ?? ''}
                  onChange={(e) => {
                    const v = e.target.value ? Number(e.target.value) : null
                    setCategoryId(v)
                    if (!emojiEdited) setEmoji(defaultPlanEmoji(ctx.categories.find((c) => c.id === v)?.name))
                  }}
                  aria-label="Category the payments count under"
                  className="min-w-0 flex-1 rounded-lg border border-[var(--border)] bg-[var(--surface)] px-2 py-2 text-sm text-[var(--foreground)] sm:w-40"
                >
                  <option value="">Uncategorized</option>
                  {ctx.categories.map((c) => (
                    <option key={c.id} value={c.id}>
                      {c.name}
                    </option>
                  ))}
                </select>
              </label>
            </div>
          ) : (
            <div className="flex flex-col gap-2">
              <label htmlFor={`${uid}-plan`} className="sr-only">
                Existing plan
              </label>
              <select
                id={`${uid}-plan`}
                value={planId ?? ''}
                onChange={(e) => setPlanId(Number(e.target.value))}
                autoFocus
                className="rounded-lg border border-[var(--border)] bg-[var(--surface)] px-2 py-2 text-sm"
              >
                {openPlans.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.emoji} {p.name} — {formatCurrency(p.remaining)} left
                    {p.mode === 'amount' ? ` · ${money(p.monthlyAmountSetting ?? 0)}/mo` : p.endMonthSetting ? ` · ends ${monthLabel(p.endMonthSetting)}` : ''}
                  </option>
                ))}
              </select>
              {existing && (
                <p className="text-xs text-[var(--muted)]">
                  {existing.mode === 'amount'
                    ? `Keeps its ${money(existing.monthlyAmountSetting ?? 0)} a month — the end date moves.`
                    : `Keeps its ${existing.endMonthSetting ? monthLabel(existing.endMonthSetting) : ''} finish — the monthly payment moves.`}{' '}
                  Months already counted (through {monthLabel(cur)}) never change.
                </p>
              )}
              {existing && project && (
                <p
                  className={`rounded-lg px-3 py-2 text-xs leading-relaxed ${
                    linkedElsewhere
                      ? 'border border-[color-mix(in_srgb,var(--warning)_40%,var(--border))] bg-[color-mix(in_srgb,var(--warning)_8%,transparent)]'
                      : 'bg-[var(--surface-2)]'
                  }`}
                >
                  {linkedElsewhere ? (
                    <>
                      This plan already follows <span className="font-semibold">{linkedElsewhere}</span> (a plan follows one
                      project), so these charges join it but later ones added to {project.name} won’t.
                    </>
                  ) : (
                    <>
                      🔗 {project.name} gets linked to this plan — charges added to it later join automatically.
                    </>
                  )}
                </p>
              )}
            </div>
          )}
        </fieldset>

        {/* Already covered */}
        <fieldset className="flex flex-col gap-2" disabled={usable.length === 0}>
          <legend className="mb-2 text-xs font-semibold uppercase tracking-wide text-[var(--muted)]">
            Already covered <span className="font-normal normal-case tracking-normal">(optional)</span>
          </legend>
          {ctx.goals.length === 0 ? (
            <p className="text-xs text-[var(--muted)]">
              No savings goal has money in it. Saved toward this already? Fund a goal on{' '}
              <Link href="/accounts" className="underline">
                Goals
              </Link>{' '}
              and pay part of it from there.
            </p>
          ) : (
            <>
              <label className="flex items-center gap-2 text-sm">
                <input
                  type="checkbox"
                  checked={coverOn}
                  onChange={(e) => {
                    setCoverOn(e.target.checked)
                    if (e.target.checked && !coverInput && goal) {
                      setCoverInput(String(Math.min(goal.value, unpaidPositive)))
                    }
                  }}
                  className="h-4 w-4 accent-[var(--accent)]"
                />
                Some of it is paid from a savings goal
              </label>
              {coverOn && (
                <div className="flex flex-col gap-2 rounded-xl border border-[var(--border)] p-3">
                  <div className="flex flex-wrap items-center gap-2">
                    <div className="relative">
                      <span className="pointer-events-none absolute left-2 top-1/2 -translate-y-1/2 text-sm text-[var(--muted)]">$</span>
                      <input
                        inputMode="decimal"
                        value={coverInput}
                        onChange={(e) => setCoverInput(e.target.value)}
                        aria-label="Amount already covered"
                        className="w-32 rounded-lg border border-[var(--border)] bg-[var(--surface)] py-1.5 pl-5 pr-2 text-sm tabular-nums outline-none focus:border-[var(--accent)]"
                      />
                    </div>
                    <span className="text-sm text-[var(--muted)]">from</span>
                    <select
                      value={coverGoalId ?? ''}
                      onChange={(e) => setCoverGoalId(Number(e.target.value))}
                      aria-label="Goal it comes from"
                      className="min-w-0 flex-1 rounded-lg border border-[var(--border)] bg-[var(--surface)] px-2 py-1.5 text-sm"
                    >
                      {ctx.goals.map((g) => (
                        <option key={g.id} value={g.id}>
                          {g.emoji} {g.name} — {formatCurrency(g.value)} available
                        </option>
                      ))}
                    </select>
                  </div>
                  <p className="text-[11px] leading-relaxed text-[var(--muted)]">
                    Same as “Pay with goal”: the goal goes down by this much and a matching Goal Spend income is booked on
                    each charge’s date, so that part nets out in the month it was paid. Only the rest is spread.
                    {coverRequested > coverEffective + 0.004 && (
                      <span className="text-[var(--warning)]">
                        {' '}
                        Capped at {formatCurrency(coverEffective)}
                        {goal && coverEffective >= goal.value - 0.004 ? ` (what ${goal.name} holds)` : ' (what the charges still owe)'}.
                      </span>
                    )}
                  </p>
                </div>
              )}
            </>
          )}
        </fieldset>

        {/* How to pay (new plan) */}
        {target === 'new' && (
          <fieldset className="flex flex-col gap-3" disabled={usable.length === 0}>
            <legend className="mb-2 text-xs font-semibold uppercase tracking-wide text-[var(--muted)]">How to pay</legend>
            <div className="grid grid-cols-1 gap-2 sm:grid-cols-3" role="radiogroup" aria-label="How to pay">
              <ModeCard
                name={`${uid}-mode`}
                value="amount"
                current={mode}
                onPick={setMode}
                title="Fixed monthly amount"
                detail={
                  mode === 'amount' && schedule
                    ? `ends ${monthLabel(schedule.endMonth ?? startMonth)}`
                    : 'you pick the amount, the end date follows'
                }
              />
              <ModeCard
                name={`${uid}-mode`}
                value="end"
                current={mode}
                onPick={setMode}
                title="Finish by"
                detail={
                  mode === 'end' && schedule
                    ? `${money(schedule.regularPayment ?? 0)}/mo`
                    : 'pick a month or a number of months'
                }
              />
              <ModeCard
                name={`${uid}-mode`}
                value="suggested"
                current={mode}
                onPick={setMode}
                title="App suggestion"
                detail={
                  suggestion.monthlyAmount > 0
                    ? `${money(suggestion.monthlyAmount)}/mo × ${suggestion.months}`
                    : 'based on your income & spending'
                }
              />
            </div>

            {mode === 'amount' && (
              <div className="flex flex-col gap-2">
                <div className="flex flex-wrap items-center gap-2">
                  <div className="relative">
                    <span className="pointer-events-none absolute left-2 top-1/2 -translate-y-1/2 text-sm text-[var(--muted)]">$</span>
                    <input
                      inputMode="decimal"
                      value={amountInput}
                      onChange={(e) => setAmountInput(e.target.value)}
                      placeholder={String(suggestion.monthlyAmount || '')}
                      aria-label="Monthly amount"
                      autoFocus
                      className="w-32 rounded-lg border border-[var(--border)] bg-[var(--surface)] py-1.5 pl-5 pr-2 text-sm tabular-nums outline-none focus:border-[var(--accent)]"
                    />
                  </div>
                  <span className="text-sm text-[var(--muted)]">a month</span>
                </div>
                {quickPicks.length > 0 && (
                  <div className="flex flex-wrap gap-1.5">
                    {quickPicks.map((q) => (
                      <button
                        key={q.months}
                        type="button"
                        onClick={() => setAmountInput(String(q.amount))}
                        className="rounded-full border border-[var(--border)] px-2.5 py-1 text-xs text-[var(--muted)] hover:border-[var(--accent)] hover:text-[var(--foreground)]"
                      >
                        {money(q.amount)}/mo ≈ {q.months} months
                      </button>
                    ))}
                  </div>
                )}
              </div>
            )}

            {mode === 'end' && (
              <div className="flex flex-wrap items-center gap-2">
                <div className="grid grid-cols-2 gap-1 rounded-lg bg-[var(--surface-2)] p-0.5 text-xs font-medium">
                  {(['month', 'count'] as const).map((k) => (
                    <button
                      key={k}
                      type="button"
                      aria-pressed={endBy === k}
                      onClick={() => setEndBy(k)}
                      className={`rounded-md px-2.5 py-1 ${endBy === k ? 'bg-[var(--surface)] shadow-sm' : 'text-[var(--muted)]'}`}
                    >
                      {k === 'month' ? 'By a month' : 'In N months'}
                    </button>
                  ))}
                </div>
                {endBy === 'month' ? (
                  <MonthSelect
                    value={endMonth < startMonth ? startMonth : endMonth}
                    onChange={setEndMonth}
                    from={startMonth}
                    count={61}
                    ariaLabel="Last payment month"
                  />
                ) : (
                  <span className="flex items-center gap-2 text-sm text-[var(--muted)]">
                    <input
                      type="number"
                      min={1}
                      max={120}
                      value={countInput}
                      onChange={(e) => setCountInput(e.target.value)}
                      aria-label="Number of months"
                      className="w-20 rounded-lg border border-[var(--border)] bg-[var(--surface)] px-2 py-1.5 text-sm tabular-nums text-[var(--foreground)] outline-none focus:border-[var(--accent)]"
                    />
                    months → ends {monthLabel(endFromCount)}
                  </span>
                )}
              </div>
            )}

            {mode === 'suggested' && (
              <p className="rounded-xl bg-[color-mix(in_srgb,var(--accent)_8%,transparent)] px-3 py-2 text-xs leading-relaxed">
                <span className="mr-1" aria-hidden="true">
                  💡
                </span>
                {suggestion.reason}
              </p>
            )}

            <label className="flex flex-wrap items-center gap-2 text-sm">
              <span className="text-[var(--muted)]">First payment</span>
              <MonthSelect value={startMonth} onChange={setStartMonth} from={cur} count={25} ariaLabel="First payment month" />
              <span className="text-xs text-[var(--muted)]">
                {startMonth === cur ? 'this month counts right away' : 'payments count on the 1st of each month'}
              </span>
            </label>
          </fieldset>
        )}

        {/* Preview */}
        <section
          aria-live="polite"
          className="rounded-2xl border p-4"
          style={{
            borderColor: `color-mix(in srgb, ${accent} 35%, var(--border))`,
            background: `color-mix(in srgb, ${accent} 6%, var(--surface))`,
          }}
        >
          <div className="mb-2 flex items-baseline justify-between gap-3">
            <span className="text-xs font-semibold uppercase tracking-wide text-[var(--muted)]">Preview</span>
            {selected.length > 0 && spread > 0 && (
              <span className="text-sm text-[var(--muted)]">
                <span className="font-semibold tabular-nums text-[var(--foreground)]">{formatCurrency(spread)}</span> to spread
              </span>
            )}
          </div>
          {usable.length === 0 ? (
            <p className="text-sm text-[var(--muted)]">Nothing to move.</p>
          ) : selected.length === 0 ? (
            <p className="text-sm text-[var(--muted)]">Tick at least one charge to spread.</p>
          ) : movedTotal <= 0 && target === 'new' ? (
            <p className="text-sm">{project ? 'The ticked charges' : 'These charges'} add up to $0 or less — nothing to spread.</p>
          ) : spread <= 0 && movedTotal > 0 ? (
            <p className="text-sm">
              The goal covers all of it — nothing is left to spread.{' '}
              {target === 'new' ? 'Lower the covered amount to make a plan.' : ''}
            </p>
          ) : target === 'new' ? (
            schedule ? (
              <div className="flex flex-col gap-3">
                <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
                  <span className="font-display text-2xl font-bold tabular-nums">
                    {money(schedule.regularPayment ?? 0)}
                    <span className="text-sm font-medium text-[var(--muted)]">/month</span>
                  </span>
                  <span className="text-sm text-[var(--muted)]">
                    {monthLabel(schedule.months[0].month)} → {monthLabel(schedule.endMonth ?? schedule.months[0].month)} ·{' '}
                    {schedule.months.length} payment{schedule.months.length === 1 ? '' : 's'}
                    {schedule.months.length > 1 &&
                      schedule.months[schedule.months.length - 1].total !== schedule.regularPayment &&
                      ` · last ${money(schedule.months[schedule.months.length - 1].total)}`}
                  </span>
                </div>
                <ScheduleStrip months={schedule.months} color={accent} curMonth={cur} compact />
                <Moves
                  released={releasedByMonth}
                  spread={spread}
                  schedule={schedule}
                  categoryName={category?.name ?? 'Uncategorized'}
                  covered={coverEffective}
                  goalName={goal?.name}
                  notes={projectNotes}
                />
              </div>
            ) : (
              <p className="text-sm text-[var(--muted)]">
                {mode === 'amount' ? 'Enter a monthly amount to see the schedule.' : 'Pick when to finish.'}
              </p>
            )
          ) : existingPreview && existing ? (
            <div className="flex flex-col gap-3">
              <p className="text-sm">
                <span className="font-semibold">
                  {existing.emoji} {existing.name}:
                </span>{' '}
                {existingPreview.text}.
              </p>
              <div className="grid grid-cols-2 gap-2 text-sm sm:grid-cols-4">
                <Stat label="Left before" value={formatCurrency(existingPreview.before.remaining)} />
                <Stat label="Left after" value={formatCurrency(existingPreview.after.remaining)} />
                <Stat label="Payment" value={existingPreview.after.regularPayment != null ? `${money(existingPreview.after.regularPayment)}/mo` : '—'} />
                <Stat label="Ends" value={existingPreview.after.endMonth ? monthLabel(existingPreview.after.endMonth) : '—'} />
              </div>
              <ScheduleStrip months={existingPreview.after.months} color={accent} curMonth={cur} compact />
              <Moves
                released={releasedByMonth}
                spread={spread}
                schedule={null}
                categoryName={existing.categoryName}
                covered={coverEffective}
                goalName={goal?.name}
                notes={projectNotes}
              />
            </div>
          ) : (
            <p className="text-sm text-[var(--muted)]">Pick a plan.</p>
          )}
        </section>
      </div>

      <div className="flex flex-col gap-2 border-t border-[var(--border)] px-5 py-3 sm:flex-row sm:items-center sm:justify-end">
        {error && (
          <p role="alert" className="text-sm text-[var(--negative)] sm:mr-auto">
            {error}
          </p>
        )}
        <div className="flex gap-2 sm:justify-end">
          <button
            type="button"
            onClick={onCancel}
            disabled={pending}
            className="flex-1 rounded-lg border border-[var(--border)] px-4 py-2 text-sm font-medium text-[var(--muted)] hover:text-[var(--foreground)] disabled:opacity-40 sm:flex-none"
          >
            Cancel
          </button>
          <button
            type="submit"
            disabled={!canSubmit}
            className="flex-1 rounded-lg bg-[var(--accent)] px-4 py-2 text-sm font-semibold text-[var(--accent-fg)] disabled:opacity-40 sm:flex-none"
          >
            {pending ? 'Saving…' : target === 'new' ? 'Create plan' : 'Add to plan'}
          </button>
        </div>
      </div>
    </form>
  )
}

/**
 * A project's charges, all ticked to start. Untick what stays out — a whole
 * category in one tap (the groceries bought during the trip) or row by row.
 * Rows that can't join (already in another plan, a card payment…) show greyed
 * with the reason and can't be ticked.
 */
function ProjectCharges({
  txns,
  usable,
  picked,
  onPick,
  chargesTotal,
  alreadyCovered,
  open,
  onToggleOpen,
}: {
  txns: DialogTxn[]
  usable: DialogTxn[]
  picked: Set<number>
  onPick: (next: Set<number>) => void
  chargesTotal: number
  alreadyCovered: number
  open: boolean
  onToggleOpen: () => void
}) {
  const blocked = txns.filter((t) => t.blocked != null)
  const count = usable.filter((t) => picked.has(t.id)).length
  const allIds = useMemo(() => usable.map((t) => t.id), [usable])
  const cats = useMemo(() => {
    const m = new Map<string, { name: string; color: string; ids: number[]; total: number }>()
    for (const t of usable) {
      const c = m.get(t.categoryName) ?? { name: t.categoryName, color: t.categoryColor, ids: [], total: 0 }
      c.ids.push(t.id)
      c.total = round2(c.total + t.amount)
      m.set(t.categoryName, c)
    }
    return [...m.values()].sort((a, b) => b.total - a.total)
  }, [usable])
  const reasons = [...new Set(blocked.map((t) => (t.planName ? 'already in another plan' : (t.blocked ?? ''))))]

  const set = (ids: number[], on: boolean) => {
    const next = new Set(picked)
    for (const id of ids) {
      if (on) next.add(id)
      else next.delete(id)
    }
    onPick(next)
  }

  return (
    <section aria-label="Charges to spread" className="flex flex-col gap-2">
      <div className="rounded-xl bg-[var(--surface-2)] px-3 py-2.5">
        <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
          <p className="text-sm" aria-live="polite">
            <span className="font-semibold">
              {count} of {usable.length} charge{usable.length === 1 ? '' : 's'}
            </span>{' '}
            <span className="text-[var(--muted)]">·</span>{' '}
            <span className="font-semibold tabular-nums">{formatCurrency(chargesTotal)}</span>
            {alreadyCovered > 0 && (
              <span className="text-[var(--muted)]"> · {formatCurrency(alreadyCovered)} already paid by goals</span>
            )}
          </p>
          {usable.length > 1 && (
            <div className="flex items-center text-xs">
              <button
                type="button"
                onClick={() => set(allIds, true)}
                disabled={count === usable.length}
                className="rounded px-1.5 py-0.5 font-medium text-[var(--accent)] hover:underline disabled:text-[var(--muted)] disabled:no-underline"
              >
                All
              </button>
              <span aria-hidden="true" className="text-[var(--muted)]">
                ·
              </span>
              <button
                type="button"
                onClick={() => set(allIds, false)}
                disabled={count === 0}
                className="rounded px-1.5 py-0.5 font-medium text-[var(--accent)] hover:underline disabled:text-[var(--muted)] disabled:no-underline"
              >
                None
              </button>
            </div>
          )}
        </div>
        {cats.length > 1 && (
          <div className="mt-2 flex flex-wrap gap-1.5" role="group" aria-label="Tick or untick a whole category">
            {cats.map((c) => {
              const on = c.ids.filter((id) => picked.has(id)).length
              const state = on === 0 ? 'none' : on === c.ids.length ? 'all' : 'some'
              return (
                <button
                  key={c.name}
                  type="button"
                  aria-pressed={state === 'all' ? 'true' : state === 'none' ? 'false' : 'mixed'}
                  onClick={() => set(c.ids, state !== 'all')}
                  title={state === 'all' ? `Leave out every ${c.name} charge` : `Spread every ${c.name} charge`}
                  className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-xs transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent)] ${
                    state === 'none'
                      ? 'border-dashed border-[var(--border)] text-[var(--muted)] hover:text-[var(--foreground)]'
                      : 'border-[color-mix(in_srgb,var(--accent)_40%,var(--border))] bg-[var(--surface)] text-[var(--foreground)]'
                  }`}
                >
                  <CheckMark state={state} />
                  <span aria-hidden="true" className="h-2 w-2 shrink-0 rounded-full" style={{ background: c.color }} />
                  <span className={state === 'none' ? 'line-through' : 'font-medium'}>{c.name}</span>
                  <span className="tabular-nums text-[var(--muted)]">
                    {state === 'some' ? `${on}/${c.ids.length}` : c.ids.length} · {formatCurrencyCompact(c.total)}
                  </span>
                </button>
              )
            })}
          </div>
        )}
        {blocked.length > 0 && (
          <p className="mt-2 text-xs text-[var(--warning)]">
            {blocked.length} can’t join — {reasons.join(', ')}.
          </p>
        )}
      </div>

      {txns.length > 0 && (
        <button
          type="button"
          onClick={onToggleOpen}
          aria-expanded={open}
          className="self-start rounded px-1 text-xs font-medium text-[var(--muted)] hover:text-[var(--foreground)]"
        >
          {open ? 'Hide the list ▴' : `Pick charges one by one (${txns.length}) ▾`}
        </button>
      )}
      {open && (
        <ul className="flex max-h-64 flex-col divide-y divide-[var(--border)] overflow-y-auto rounded-xl border border-[var(--border)]">
          {txns.map((t) => {
            const can = t.blocked == null
            const on = can && picked.has(t.id)
            return (
              <li key={t.id}>
                <label
                  className={`flex items-center gap-3 px-3 py-2 text-sm ${
                    can ? 'cursor-pointer hover:bg-[var(--surface-2)]' : 'cursor-not-allowed opacity-55'
                  }`}
                >
                  <input
                    type="checkbox"
                    checked={on}
                    disabled={!can}
                    onChange={(e) => set([t.id], e.target.checked)}
                    className="h-4 w-4 shrink-0 accent-[var(--accent)]"
                  />
                  <span aria-hidden="true" className="h-7 w-1 shrink-0 rounded-full" style={{ background: t.categoryColor }} />
                  <span className="min-w-0 flex-1">
                    <span className={`block truncate font-medium ${can && !on ? 'text-[var(--muted)] line-through' : ''}`}>
                      {t.merchantName}
                    </span>
                    <span className="block truncate text-xs text-[var(--muted)]">
                      {formatLongDate(t.txnDate)} · {t.categoryName}
                      {t.blocked && (
                        <>
                          {' · '}
                          <span className="text-[var(--warning)]">
                            {t.planName ? `already in “${t.planName}”` : t.blocked}
                          </span>
                        </>
                      )}
                      {can && t.goalPaid > 0 && ` · ${formatCurrency(t.goalPaid)} paid by a goal stays put`}
                      {can && t.amount < 0 && ' · refund — lowers the plan'}
                    </span>
                  </span>
                  <span
                    className={`shrink-0 tabular-nums font-semibold ${
                      can && !on ? 'text-[var(--muted)]' : t.amount < 0 ? 'text-[var(--positive)]' : ''
                    }`}
                  >
                    {t.amount < 0 ? '+' : ''}
                    {formatCurrency(Math.abs(t.amount))}
                  </span>
                </label>
              </li>
            )
          })}
        </ul>
      )}
      {usable.length === 0 && (
        <p className="rounded-lg border border-[color-mix(in_srgb,var(--warning)_40%,var(--border))] bg-[color-mix(in_srgb,var(--warning)_10%,transparent)] px-3 py-2 text-sm">
          None of this project’s charges can go in a plan — they’re already in one, or they’re card payments, income or
          transfers.
        </p>
      )}
    </section>
  )
}

/** The tri-state box on a category chip: all ticked / some / none. */
function CheckMark({ state }: { state: 'all' | 'some' | 'none' }) {
  return (
    <span
      aria-hidden="true"
      className={`grid h-3.5 w-3.5 shrink-0 place-items-center rounded-[4px] border text-[9px] font-bold leading-none ${
        state === 'none'
          ? 'border-[var(--muted)]'
          : 'border-[var(--accent)] bg-[var(--accent)] text-[var(--accent-fg)]'
      }`}
    >
      {state === 'all' ? '✓' : state === 'some' ? '–' : ''}
    </span>
  )
}

function ModeCard({
  name,
  value,
  current,
  onPick,
  title,
  detail,
}: {
  name: string
  value: Mode
  current: Mode
  onPick: (m: Mode) => void
  title: string
  detail: string
}) {
  const on = current === value
  return (
    <label
      className={`flex cursor-pointer flex-col gap-0.5 rounded-xl border px-3 py-2.5 transition-colors has-[:focus-visible]:ring-2 has-[:focus-visible]:ring-[var(--accent)] ${
        on
          ? 'border-[var(--accent)] bg-[color-mix(in_srgb,var(--accent)_10%,transparent)]'
          : 'border-[var(--border)] hover:border-[color-mix(in_srgb,var(--accent)_45%,var(--border))]'
      }`}
    >
      <input type="radio" name={name} value={value} checked={on} onChange={() => onPick(value)} className="sr-only" />
      <span className="flex items-center gap-1.5 text-sm font-semibold">
        <span
          aria-hidden="true"
          className={`grid h-3.5 w-3.5 place-items-center rounded-full border ${on ? 'border-[var(--accent)]' : 'border-[var(--muted)]'}`}
        >
          {on && <span className="h-1.5 w-1.5 rounded-full bg-[var(--accent)]" />}
        </span>
        {title}
      </span>
      <span className="text-xs text-[var(--muted)] tabular-nums">{detail}</span>
    </label>
  )
}

function Stat({ label, value }: { label: string; value: string }) {
  return (
    <div className="rounded-lg bg-[var(--surface)] px-2.5 py-1.5">
      <div className="text-[10px] uppercase tracking-wide text-[var(--muted)]">{label}</div>
      <div className="font-semibold tabular-nums">{value}</div>
    </div>
  )
}

/** "Where the money moves": the months that stop counting it, and the months that will. */
function Moves({
  released,
  spread,
  schedule,
  categoryName,
  covered,
  goalName,
  notes = [],
}: {
  released: [string, number][]
  spread: number
  schedule: PlanSchedule | null
  categoryName: string
  covered: number
  goalName?: string
  /** Extra lines (the project link, charges left out). */
  notes?: string[]
}) {
  return (
    <ul className="flex flex-col gap-1 text-xs leading-relaxed text-[var(--muted)]">
      {released.map(([ym, amt]) => (
        <li key={ym}>
          <span className="font-semibold text-[var(--positive)]">{monthLabel(ym)}</span> stops counting{' '}
          <span className="tabular-nums text-[var(--foreground)]">{formatCurrency(amt)}</span>
        </li>
      ))}
      {covered > 0 && (
        <li>
          <span className="tabular-nums text-[var(--foreground)]">{formatCurrency(covered)}</span> paid from {goalName ?? 'the goal'}{' '}
          nets out in the charges’ own months
        </li>
      )}
      <li>
        {schedule ? (
          <>
            Each month {monthLabel(schedule.months[0].month)}–{monthLabel(schedule.endMonth ?? schedule.months[0].month)} counts{' '}
            <span className="tabular-nums text-[var(--foreground)]">{money(schedule.regularPayment ?? 0)}</span> in {categoryName}
            {monthsInclusive(schedule.months[0].month, schedule.endMonth ?? schedule.months[0].month) > 0 && ' as a fixed commitment'}
          </>
        ) : (
          <>
            <span className="tabular-nums text-[var(--foreground)]">{formatCurrency(spread)}</span> joins the plan’s coming payments in{' '}
            {categoryName}
          </>
        )}
        . Total spending doesn’t change — only when it counts.
      </li>
      {notes.map((n) => (
        <li key={n}>{n}.</li>
      ))}
    </ul>
  )
}
