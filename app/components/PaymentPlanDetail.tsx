'use client'

/**
 * One payment plan (BUSINESS_RULES.md §29): where it stands, its month-by-month
 * schedule, its charges, history, linked project — and every edit: terms,
 * pause/resume, pay off early, add/remove charges, delete. Edits preview their
 * effect live with the same engine the server uses; months already counted are
 * never touched.
 */
import { useEffect, useId, useMemo, useRef, useState, useTransition } from 'react'
import Link from 'next/link'
import { useRouter } from 'next/navigation'
import {
  addRefundToPlan,
  addToPaymentPlan,
  deletePaymentPlan,
  dismissRefundSuggestion,
  linkPaymentPlanProject,
  pausePaymentPlan,
  payOffPaymentPlan,
  removeFromPaymentPlan,
  resumePaymentPlan,
  searchPlanTransactions,
  updatePaymentPlan,
  type ActionResult,
  type PlanDetail,
  type PlanItemView,
  type PlanSearchHit,
} from '@/app/actions/payment-plans'
import {
  addMonthsYm,
  computeSchedule,
  describeChange,
  monthLabel,
  money,
  round2,
  withFrozen,
  type PlanMode,
  type PlanTerms,
} from '@/app/lib/payment-plans'
import { formatAgo, formatCurrency, formatLongDate } from '@/app/lib/format'
import { Card } from '@/app/components/AppShell'
import { MonthSelect, PlanProgress, PlanStateBadge, ScheduleStrip } from '@/app/components/PaymentPlanBits'
import { PlanNoticesBanner } from '@/app/components/PlanNoticesBanner'

type Panel = null | 'edit' | 'payoff' | 'pause'

export function PaymentPlanDetailView({
  detail,
  categories,
}: {
  detail: PlanDetail
  categories: { id: number; name: string; color: string }[]
}) {
  const router = useRouter()
  const [pending, startTransition] = useTransition()
  const [panel, setPanel] = useState<Panel>(null)
  const [deleting, setDeleting] = useState(false)
  const [flash, setFlash] = useState<{ tone: 'ok' | 'error'; text: string } | null>(null)
  const cur = detail.curMonth
  const color = detail.categoryColor
  const started = detail.startMonth < cur
  const canPause = detail.state === 'active' || detail.state === 'scheduled'

  /** Run an action, surface its message/error, refresh the server data. */
  const run = (fn: () => Promise<ActionResult<unknown>>, okText?: string, after?: () => void) =>
    startTransition(async () => {
      try {
        const res = await fn()
        if (!res.ok) {
          setFlash({ tone: 'error', text: res.error })
          return
        }
        setFlash(res.message || okText ? { tone: 'ok', text: res.message ?? okText! } : null)
        after?.()
        router.refresh()
      } catch (err) {
        setFlash({ tone: 'error', text: err instanceof Error ? err.message : 'Something went wrong.' })
      }
    })

  const notices = detail.events
    .filter((e) => e.notify && !e.seen)
    .map((e) => ({
      id: e.id,
      planId: detail.id,
      planName: detail.name,
      planEmoji: detail.emoji,
      message: e.message,
      createdAt: e.createdAt,
    }))

  const modeSentence =
    detail.state === 'paused'
      ? `Paused after ${monthLabel(detail.pausedAfter!)} — nothing counts until you resume.`
      : detail.mode === 'amount'
        ? `Fixed at ${money(detail.monthlyAmountSetting ?? 0)} a month — adding charges moves the end date, removing them brings it closer.`
        : `Finishes by ${detail.endMonthSetting ? monthLabel(detail.endMonthSetting) : '—'} — adding charges raises the monthly payment, removing them lowers it.`

  return (
    <div className={`flex flex-col gap-4 ${pending ? 'opacity-75 transition-opacity' : ''}`} aria-busy={pending}>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <Link href="/plans" className="text-sm text-[var(--muted)] hover:text-[var(--foreground)]">
          ← Payment plans
        </Link>
        <div className="flex flex-wrap items-center gap-2">
          <ToolbarButton active={panel === 'edit'} onClick={() => setPanel(panel === 'edit' ? null : 'edit')}>
            Edit plan
          </ToolbarButton>
          {detail.state === 'paused' ? (
            <ToolbarButton onClick={() => run(() => resumePaymentPlan(detail.id), 'Resumed.')}>▶ Resume</ToolbarButton>
          ) : (
            canPause && (
              <ToolbarButton active={panel === 'pause'} onClick={() => setPanel(panel === 'pause' ? null : 'pause')}>
                ⏸ Pause
              </ToolbarButton>
            )
          )}
          {detail.remaining > 0.004 && (
            <ToolbarButton active={panel === 'payoff'} onClick={() => setPanel(panel === 'payoff' ? null : 'payoff')}>
              Pay off early
            </ToolbarButton>
          )}
          <button
            onClick={() => setDeleting(true)}
            className="rounded-lg px-3 py-1.5 text-sm font-medium text-[var(--negative)] hover:bg-[color-mix(in_srgb,var(--negative)_10%,transparent)]"
          >
            Delete
          </button>
        </div>
      </div>

      {flash && (
        <div
          role={flash.tone === 'error' ? 'alert' : 'status'}
          className={`animate-in flex items-start gap-3 rounded-xl border px-4 py-2.5 text-sm ${
            flash.tone === 'error'
              ? 'border-[color-mix(in_srgb,var(--negative)_40%,var(--border))] bg-[color-mix(in_srgb,var(--negative)_8%,var(--surface))]'
              : 'border-[color-mix(in_srgb,var(--accent)_40%,var(--border))] bg-[color-mix(in_srgb,var(--accent)_8%,var(--surface))]'
          }`}
        >
          <span className="flex-1">{flash.text}</span>
          <button onClick={() => setFlash(null)} aria-label="Dismiss" className="text-xs text-[var(--muted)] hover:text-[var(--foreground)]">
            ✕
          </button>
        </div>
      )}

      {notices.length > 0 && <PlanNoticesBanner notices={notices} compact />}

      {/* Hero */}
      <section className="card overflow-hidden">
        <div className="h-1.5" style={{ background: color }} aria-hidden="true" />
        <div className="flex flex-col gap-4 p-4 sm:p-5">
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div className="flex min-w-0 items-center gap-3">
              <span
                className="grid h-12 w-12 shrink-0 place-items-center rounded-2xl text-2xl"
                style={{ background: `color-mix(in srgb, ${color} 18%, transparent)` }}
                aria-hidden="true"
              >
                {detail.emoji}
              </span>
              <div className="min-w-0">
                <h1 className="text-xl font-bold leading-tight tracking-tight [overflow-wrap:anywhere]">{detail.name}</h1>
                <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-[var(--muted)]">
                  <span className="inline-flex items-center gap-1">
                    <span className="h-2 w-2 rounded-full" style={{ background: color }} aria-hidden="true" />
                    counts as {detail.categoryName}
                  </span>
                  {detail.projectName && <span>· 🔗 linked to {detail.projectName}</span>}
                  <span>· {detail.itemCount} charge{detail.itemCount === 1 ? '' : 's'}</span>
                </div>
              </div>
            </div>
            <PlanStateBadge state={detail.state} startMonth={detail.startMonth} />
          </div>

          <div>
            <div className="flex flex-wrap items-baseline justify-between gap-2">
              <div>
                <div className="text-xs font-medium text-[var(--muted)]">Left to count</div>
                <div className="font-display text-3xl font-bold tabular-nums">{formatCurrency(Math.max(0, detail.remaining))}</div>
              </div>
              <div className="text-right text-sm text-[var(--muted)]">
                <span className="font-semibold tabular-nums text-[var(--foreground)]">{formatCurrency(detail.paidToDate)}</span> of{' '}
                <span className="tabular-nums">{formatCurrency(detail.principal)}</span> counted
              </div>
            </div>
            <PlanProgress className="mt-2" paid={detail.paidToDate} total={detail.principal} color={color} thisMonth={detail.thisMonth} />
          </div>

          <dl className="grid grid-cols-2 gap-2 sm:grid-cols-4">
            <HeroStat label="Monthly" value={detail.regularPayment != null ? money(detail.regularPayment) : '—'} />
            <HeroStat label="First payment" value={monthLabel(detail.startMonth)} />
            <HeroStat label="Last payment" value={detail.endMonth ? monthLabel(detail.endMonth) : '—'} />
            <HeroStat label="Payments left" value={String(detail.monthsLeft)} />
          </dl>

          <div className="flex flex-col gap-1 text-sm">
            <p>{modeSentence}</p>
            {detail.suggestionNote && (
              <p className="text-xs text-[var(--muted)]">
                <span aria-hidden="true">💡 </span>Amount from the app’s suggestion: {detail.suggestionNote}
              </p>
            )}
            {detail.coverage.length > 0 && (
              <p className="text-xs text-[var(--muted)]">
                {detail.coverage.map((c, i) => (
                  <span key={c.goalId}>
                    {i > 0 && ' · '}
                    <span style={{ color: c.goalColor }}>
                      ◆ {c.goalEmoji} {c.goalName}
                    </span>{' '}
                    covered {formatCurrency(c.amount)}
                  </span>
                ))}{' '}
                — that part stays in the charges’ own months, netted by the goal.
              </p>
            )}
            {detail.note && <p className="text-xs text-[var(--muted)]">{detail.note}</p>}
          </div>
        </div>
      </section>

      {panel === 'edit' && (
        <EditPanel
          detail={detail}
          categories={categories}
          onCancel={() => setPanel(null)}
          onSave={(patch) => run(() => updatePaymentPlan(detail.id, patch), 'Saved.', () => setPanel(null))}
        />
      )}
      {panel === 'payoff' && (
        <PayoffPanel
          detail={detail}
          onCancel={() => setPanel(null)}
          onPay={(amount) => run(() => payOffPaymentPlan(detail.id, amount), undefined, () => setPanel(null))}
        />
      )}
      {panel === 'pause' && (
        <Card title="Pause payments">
          <p className="text-sm">
            Nothing counts from <strong>{monthLabel(addMonthsYm(cur, 1))}</strong> until you resume.{' '}
            {started || detail.startMonth === cur ? `${monthLabel(cur)} stays counted.` : ''} The plan simply runs longer —
            {detail.mode === 'end' ? ' on resume, the finish month moves by the months skipped, so the payment doesn’t jump.' : ' the monthly amount stays the same.'}
          </p>
          <div className="mt-3 flex gap-2">
            <button
              onClick={() => run(() => pausePaymentPlan(detail.id), 'Paused.', () => setPanel(null))}
              className="rounded-lg bg-[var(--warning)] px-3 py-1.5 text-sm font-semibold text-black"
            >
              Pause plan
            </button>
            <button onClick={() => setPanel(null)} className="rounded-lg px-3 py-1.5 text-sm text-[var(--muted)] hover:bg-[var(--surface-2)]">
              Cancel
            </button>
          </div>
        </Card>
      )}

      {/* Schedule */}
      <Card
        title="Schedule"
        action={<span className="text-xs text-[var(--muted)]">counted on the 1st of each month</span>}
      >
        {detail.schedule.length === 0 ? (
          <p className="py-4 text-center text-sm text-[var(--muted)]">
            {detail.state === 'empty' ? 'No charges in this plan — add some below, or delete it.' : 'Nothing scheduled.'}
          </p>
        ) : (
          <>
            <ScheduleStrip months={detail.schedule} color={color} curMonth={cur} />
            <ol className="mt-4 grid grid-cols-1 gap-x-6 sm:grid-cols-2">
              {detail.schedule.map((m) => (
                <li key={m.month} className="flex items-center gap-3 border-b border-[var(--border)] py-2 text-sm last:border-b-0 sm:[&:nth-last-child(2):nth-child(odd)]:border-b-0">
                  <span className="w-20 shrink-0 tabular-nums">{monthLabel(m.month)}</span>
                  <MonthStatus status={m.status} />
                  <span className="min-w-0 flex-1 truncate text-xs text-[var(--muted)]">
                    {m.extra > 0 && `incl. ${formatCurrency(m.extra)} paid early`}
                    {m.extra > 0 && m.credit < 0 && ' · '}
                    {m.credit < 0 && `${formatCurrency(m.credit)} credited back`}
                    {m.scheduled === 0 && m.extra === 0 && m.credit === 0 && 'skipped (paused)'}
                  </span>
                  <span className={`shrink-0 font-semibold tabular-nums ${m.total < 0 ? 'text-[var(--positive)]' : ''}`}>
                    {formatCurrency(m.total)}
                  </span>
                </li>
              ))}
            </ol>
          </>
        )}
      </Card>

      {/* Charges */}
      <Card
        title={`Charges (${detail.items.length})`}
        action={
          <span className="text-xs tabular-nums text-[var(--muted)]">
            {formatCurrency(detail.chargesTotal)}
            {detail.coveredByGoals > 0 && ` · ${formatCurrency(detail.principal)} spread`}
          </span>
        }
      >
        {detail.items.length === 0 ? (
          <p className="py-4 text-center text-sm text-[var(--muted)]">
            No charges. Search below, or select rows on{' '}
            <Link href="/transactions" className="text-[var(--accent)] underline">
              Activity
            </Link>{' '}
            → 💳 Move to payment plan.
          </p>
        ) : (
          <ul className="card divide-y divide-[var(--border)] overflow-hidden">
            {detail.items.map((i) => (
              <ChargeRow
                key={i.itemId}
                item={i}
                onRemove={() =>
                  run(() => removeFromPaymentPlan(detail.id, [i.itemId]))
                }
              />
            ))}
          </ul>
        )}
        <AddChargeSearch planId={detail.id} onAdd={(id) => run(() => addToPaymentPlan(detail.id, [id]))} />
      </Card>

      {detail.refundSuggestions.length > 0 && (
        <Card title="Possible refunds">
          <p className="mb-3 text-xs text-[var(--muted)]">
            Refunds from a merchant this plan paid, that couldn’t be matched for sure. Adding one lowers the plan
            (from next month); otherwise it simply counts in its own month.
          </p>
          <ul className="card divide-y divide-[var(--border)] overflow-hidden">
            {detail.refundSuggestions.map((r) => (
              <li key={r.transactionId} className="flex flex-wrap items-center gap-3 p-3 text-sm">
                <div className="min-w-0 flex-1">
                  <div className="font-medium">{r.merchantName}</div>
                  <div className="text-xs text-[var(--muted)]">
                    {formatLongDate(r.txnDate)} · {r.why}
                  </div>
                </div>
                <span className="font-semibold tabular-nums text-[var(--positive)]">+{formatCurrency(-r.amount)}</span>
                <div className="flex gap-1">
                  <button
                    onClick={() => run(() => addRefundToPlan(detail.id, r.transactionId))}
                    className="rounded-md bg-[var(--accent)] px-2.5 py-1 text-xs font-medium text-[var(--accent-fg)]"
                  >
                    Add to plan
                  </button>
                  <button
                    onClick={() => run(() => dismissRefundSuggestion(detail.id, r.transactionId))}
                    className="rounded-md px-2.5 py-1 text-xs font-medium text-[var(--muted)] hover:bg-[var(--surface-2)]"
                  >
                    Not related
                  </button>
                </div>
              </li>
            ))}
          </ul>
        </Card>
      )}

      <ProjectLinkCard
        detail={detail}
        onLink={(projectId, addExisting) => run(() => linkPaymentPlanProject(detail.id, projectId, addExisting), 'Linked.')}
        onUnlink={() => run(() => linkPaymentPlanProject(detail.id, null), 'Unlinked.')}
      />

      <Card title="History">
        {detail.events.length === 0 ? (
          <p className="text-sm text-[var(--muted)]">No changes yet.</p>
        ) : (
          <ol className="relative flex flex-col gap-3 border-l border-[var(--border)] pl-4">
            {detail.events.map((e) => (
              <li key={e.id} className="relative text-sm">
                <span
                  className="absolute -left-[21px] top-1.5 h-2.5 w-2.5 rounded-full border-2 border-[var(--surface)]"
                  style={{ background: e.automatic ? 'var(--warning)' : color }}
                  aria-hidden="true"
                />
                <div className="flex flex-wrap items-center gap-2 text-xs text-[var(--muted)]">
                  <time dateTime={e.createdAt} title={new Date(e.createdAt).toLocaleString()}>
                    {formatAgo(e.createdAt)}
                  </time>
                  {e.automatic && (
                    <span className="rounded-full bg-[color-mix(in_srgb,var(--warning)_16%,transparent)] px-1.5 py-0.5 text-[10px] font-semibold text-[var(--warning)]">
                      automatic
                    </span>
                  )}
                </div>
                <p className="leading-snug">{e.message}</p>
              </li>
            ))}
          </ol>
        )}
      </Card>

      {deleting && (
        <DeleteDialog
          detail={detail}
          onCancel={() => setDeleting(false)}
          onConfirm={(returnCoverage) =>
            startTransition(async () => {
              const res = await deletePaymentPlan(detail.id, { returnCoverage })
              if (!res.ok) {
                setDeleting(false)
                setFlash({ tone: 'error', text: res.error })
                return
              }
              router.push('/plans')
              router.refresh()
            })
          }
          pending={pending}
        />
      )}
    </div>
  )
}

function ToolbarButton({
  active = false,
  onClick,
  children,
}: {
  active?: boolean
  onClick: () => void
  children: React.ReactNode
}) {
  return (
    <button
      onClick={onClick}
      aria-pressed={active}
      className={`rounded-lg border px-3 py-1.5 text-sm font-medium transition-colors ${
        active
          ? 'border-[var(--accent)] bg-[color-mix(in_srgb,var(--accent)_12%,transparent)] text-[var(--accent)]'
          : 'border-[var(--border)] text-[var(--muted)] hover:text-[var(--foreground)]'
      }`}
    >
      {children}
    </button>
  )
}

function HeroStat({ label, value }: { label: string; value: string }) {
  return (
    <div className="rounded-xl bg-[var(--surface-2)] px-3 py-2">
      <dt className="text-[11px] text-[var(--muted)]">{label}</dt>
      <dd className="font-semibold tabular-nums">{value}</dd>
    </div>
  )
}

function MonthStatus({ status }: { status: 'paid' | 'current' | 'upcoming' }) {
  const s =
    status === 'paid'
      ? { label: 'Paid ✓', color: 'var(--positive)' }
      : status === 'current'
        ? { label: 'This month', color: 'var(--accent)' }
        : { label: 'Upcoming', color: 'var(--muted)' }
  return (
    <span
      className="shrink-0 rounded-full px-2 py-0.5 text-[10px] font-semibold"
      style={{ color: s.color, background: `color-mix(in srgb, ${s.color} 13%, transparent)` }}
    >
      {s.label}
    </span>
  )
}

const VIA_LABEL: Record<PlanItemView['addedVia'], string | null> = {
  manual: null,
  project: 'from project',
  refund: 'refund',
  split: 'split part',
}

function ChargeRow({ item, onRemove }: { item: PlanItemView; onRemove: () => void }) {
  const [confirming, setConfirming] = useState(false)
  const via = VIA_LABEL[item.addedVia]
  const original = item.txnDate ? monthLabel(item.txnDate.slice(0, 7)) : null
  return (
    <li className="flex flex-col gap-2 p-3">
      <div className="flex items-center gap-3">
        <span className="h-8 w-1 shrink-0 rounded-full" style={{ background: item.categoryColor }} aria-hidden="true" />
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-1.5">
            <span className="truncate text-sm font-medium">{item.merchantName}</span>
            {via && (
              <span className="shrink-0 rounded bg-[var(--surface-2)] px-1 text-[10px] text-[var(--muted)]">{via}</span>
            )}
          </div>
          <div className="text-xs text-[var(--muted)]">
            {item.txnDate ? formatLongDate(item.txnDate) : 'no longer exists'}
            {item.txnDate && ` · ${item.categoryName}`}
            {item.source && ` · ${item.source}`}
            {item.person && ` · ${item.person}`}
          </div>
          {item.goalPaid > 0 && item.amount != null && item.amount > 0 && (
            <div className="text-xs text-[var(--muted)]">
              {formatCurrency(item.goalPaid)} paid by a goal stays in {original}; {formatCurrency(item.movedAmount)} is in the plan
            </div>
          )}
        </div>
        <div className="flex shrink-0 flex-col items-end gap-0.5 sm:flex-row sm:items-center sm:gap-2">
          <span className={`text-sm font-semibold tabular-nums ${(item.amount ?? item.movedAmount) < 0 ? 'text-[var(--positive)]' : ''}`}>
            {(item.amount ?? item.movedAmount) < 0 ? '+' : ''}
            {formatCurrency(Math.abs(item.amount ?? item.movedAmount))}
          </span>
          {!confirming && (
            <button
              onClick={() => setConfirming(true)}
              className="rounded-md px-1.5 py-0.5 text-xs font-medium text-[var(--muted)] hover:bg-[var(--surface-2)] hover:text-[var(--foreground)] sm:px-2 sm:py-1"
              aria-label={`Remove ${item.merchantName} from the plan`}
            >
              ✕ Remove
            </button>
          )}
        </div>
      </div>
      {confirming && (
        <div className="animate-in flex flex-wrap items-center gap-2 rounded-lg bg-[var(--surface-2)] px-3 py-2 text-xs">
          <span className="flex-1">
            {original ? `Back to counting in ${original}.` : 'It leaves the plan.'} Coming payments are recalculated from next
            month; months already counted stay as they were.
          </span>
          <button
            onClick={() => {
              setConfirming(false)
              onRemove()
            }}
            className="rounded-md bg-[var(--negative)] px-2.5 py-1 font-medium text-white"
          >
            Remove
          </button>
          <button onClick={() => setConfirming(false)} className="rounded-md px-2.5 py-1 text-[var(--muted)] hover:bg-[var(--surface)]">
            Keep
          </button>
        </div>
      )}
    </li>
  )
}

/** Live search over the last 2 years — a hotel booked a month later joins here. */
function AddChargeSearch({ planId, onAdd }: { planId: number; onAdd: (txnId: number) => void }) {
  const [query, setQuery] = useState('')
  const [hits, setHits] = useState<PlanSearchHit[]>([])
  const [searching, setSearching] = useState(false)
  const [added, setAdded] = useState<number[]>([])
  const seq = useRef(0)
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const inputId = useId()

  useEffect(() => () => {
    if (timer.current) clearTimeout(timer.current)
  }, [])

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
      const rows = await searchPlanTransactions(planId, q)
      if (seq.current !== mine) return
      setHits(rows)
      setSearching(false)
    }, 250)
  }

  const typed = query.trim().length >= 2
  return (
    <div className="mt-4 border-t border-[var(--border)] pt-4">
      <label htmlFor={inputId} className="mb-1.5 block text-xs font-semibold uppercase tracking-wide text-[var(--muted)]">
        Add a charge
      </label>
      <input
        id={inputId}
        value={query}
        onChange={(e) => onQuery(e.target.value)}
        placeholder="Search merchant, description or amount…"
        className="w-full rounded-lg border border-[var(--border)] bg-[var(--surface)] px-3 py-2 text-sm outline-none focus:border-[var(--accent)]"
      />
      {typed && (
        <div className="mt-2">
          {searching && hits.length === 0 ? (
            <p className="py-3 text-center text-sm text-[var(--muted)]">Searching…</p>
          ) : hits.length === 0 ? (
            <p className="py-3 text-center text-sm text-[var(--muted)]">Nothing matches “{query.trim()}” in the last 2 years.</p>
          ) : (
            <ul className="card max-h-72 divide-y divide-[var(--border)] overflow-y-auto">
              {hits.map((h) => {
                const inThis = h.inPlan === 'this' || added.includes(h.id)
                const blocked = h.inPlan === 'other' ? 'in another plan' : h.blocked
                return (
                  <li key={h.id} className="flex items-center gap-3 p-3 text-sm">
                    <span className="h-7 w-1 shrink-0 rounded-full" style={{ background: h.categoryColor }} aria-hidden="true" />
                    <div className="min-w-0 flex-1">
                      <div className="truncate font-medium">{h.merchantName}</div>
                      <div className="text-xs text-[var(--muted)]">
                        {formatLongDate(h.txnDate)} · {h.categoryName} · {h.source}
                      </div>
                    </div>
                    <span className={`shrink-0 font-semibold tabular-nums ${h.amount < 0 ? 'text-[var(--positive)]' : ''}`}>
                      {h.amount < 0 ? '+' : ''}
                      {formatCurrency(Math.abs(h.amount))}
                    </span>
                    <button
                      disabled={inThis || !!blocked}
                      onClick={() => {
                        setAdded((a) => [...a, h.id])
                        onAdd(h.id)
                      }}
                      className="shrink-0 rounded-md px-2 py-1 text-xs font-medium text-[var(--accent)] hover:bg-[var(--surface-2)] disabled:text-[var(--muted)] disabled:hover:bg-transparent"
                    >
                      {inThis ? '✓ In plan' : blocked ? blocked : '+ Add'}
                    </button>
                  </li>
                )
              })}
            </ul>
          )}
        </div>
      )}
    </div>
  )
}

function EditPanel({
  detail,
  categories,
  onCancel,
  onSave,
}: {
  detail: PlanDetail
  categories: { id: number; name: string; color: string }[]
  onCancel: () => void
  onSave: (patch: Parameters<typeof updatePaymentPlan>[1]) => void
}) {
  const uid = useId()
  const cur = detail.curMonth
  const reshapeAll = detail.startMonth >= cur
  const [name, setName] = useState(detail.name)
  const [emoji, setEmoji] = useState(detail.emoji)
  const [categoryId, setCategoryId] = useState<number | null>(detail.categoryId)
  const [note, setNote] = useState(detail.note ?? '')
  const [mode, setMode] = useState<PlanMode>(detail.mode)
  const [amountInput, setAmountInput] = useState(
    String(detail.monthlyAmountSetting ?? detail.regularPayment ?? '')
  )
  const [startMonth, setStartMonth] = useState(detail.startMonth)
  const firstOpen = reshapeAll ? startMonth : addMonthsYm(cur, 1)
  const [endMonth, setEndMonth] = useState(
    detail.endMonthSetting && detail.endMonthSetting >= firstOpen ? detail.endMonthSetting : (detail.endMonth ?? addMonthsYm(firstOpen, 11))
  )

  const amount = round2(Number(amountInput.replace(/[$,\s]/g, '')) || 0)
  const termsValid = mode === 'amount' ? amount >= 1 : endMonth >= firstOpen && endMonth >= startMonth
  const newTerms: PlanTerms = {
    mode,
    monthlyAmount: mode === 'amount' ? amount : null,
    endMonth: mode === 'end' ? endMonth : null,
    startMonth: reshapeAll ? startMonth : detail.startMonth,
    pausedAfter: detail.pausedAfter,
  }
  const preview = useMemo(() => {
    if (!termsValid) return null
    const hasItems = detail.itemCount > 0
    const before = computeSchedule(detail.principal, detail.terms, detail.entries, cur, { hasItems })
    const base = reshapeAll
      ? detail.entries.filter((e) => !(e.kind === 'scheduled' && e.month >= cur))
      : withFrozen(detail.principal, detail.terms, detail.entries, cur)
    const after = computeSchedule(detail.principal, newTerms, base, cur, { hasItems })
    return { before, after, text: describeChange(before, after, cur) }
    // newTerms is rebuilt each render from the inputs listed here.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [termsValid, mode, amount, endMonth, startMonth, detail, cur, reshapeAll])

  const termsChanged =
    mode !== detail.mode ||
    (mode === 'amount' && amount !== (detail.monthlyAmountSetting ?? -1)) ||
    (mode === 'end' && endMonth !== detail.endMonthSetting) ||
    (reshapeAll && startMonth !== detail.startMonth)

  const save = (e: React.FormEvent) => {
    e.preventDefault()
    if (!name.trim()) return
    if (termsChanged && !termsValid) return
    onSave({
      name,
      emoji,
      categoryId,
      note,
      ...(termsChanged
        ? {
            mode,
            monthlyAmount: mode === 'amount' ? amount : null,
            endMonth: mode === 'end' ? endMonth : null,
            ...(reshapeAll && startMonth !== detail.startMonth ? { startMonth } : {}),
          }
        : {}),
    })
  }

  return (
    <Card title="Edit plan">
      <form onSubmit={save} className="flex flex-col gap-4">
        <div className="flex flex-col gap-2 sm:flex-row">
          <input
            value={emoji}
            onChange={(e) => setEmoji(e.target.value)}
            aria-label="Icon"
            className="w-14 rounded-lg border border-[var(--border)] bg-[var(--surface)] px-2 py-2 text-center text-lg"
          />
          <input
            value={name}
            onChange={(e) => setName(e.target.value)}
            aria-label="Plan name"
            maxLength={80}
            className="min-w-0 flex-1 rounded-lg border border-[var(--border)] bg-[var(--surface)] px-3 py-2 text-sm outline-none focus:border-[var(--accent)]"
          />
          <select
            value={categoryId ?? ''}
            onChange={(e) => setCategoryId(e.target.value ? Number(e.target.value) : null)}
            aria-label="Category the payments count under"
            className="rounded-lg border border-[var(--border)] bg-[var(--surface)] px-2 py-2 text-sm sm:w-44"
          >
            <option value="">Uncategorized</option>
            {categories.map((c) => (
              <option key={c.id} value={c.id}>
                {c.name}
              </option>
            ))}
          </select>
        </div>

        <fieldset className="flex flex-col gap-3">
          <legend className="mb-2 text-xs font-semibold uppercase tracking-wide text-[var(--muted)]">How to pay</legend>
          <div className="grid grid-cols-2 gap-1 rounded-xl bg-[var(--surface-2)] p-1 text-sm font-medium" role="radiogroup" aria-label="How to pay">
            {(['amount', 'end'] as const).map((k) => (
              <label
                key={k}
                className={`cursor-pointer rounded-lg px-3 py-1.5 text-center has-[:focus-visible]:ring-2 has-[:focus-visible]:ring-[var(--accent)] ${
                  mode === k ? 'bg-[var(--surface)] shadow-sm' : 'text-[var(--muted)]'
                }`}
              >
                <input type="radio" name={`${uid}-mode`} checked={mode === k} onChange={() => setMode(k)} className="sr-only" />
                {k === 'amount' ? 'Fixed monthly amount' : 'Finish by'}
              </label>
            ))}
          </div>
          {mode === 'amount' ? (
            <label className="flex items-center gap-2 text-sm">
              <span className="relative">
                <span className="pointer-events-none absolute left-2 top-1/2 -translate-y-1/2 text-[var(--muted)]">$</span>
                <input
                  inputMode="decimal"
                  value={amountInput}
                  onChange={(e) => setAmountInput(e.target.value)}
                  aria-label="Monthly amount"
                  className="w-32 rounded-lg border border-[var(--border)] bg-[var(--surface)] py-1.5 pl-5 pr-2 tabular-nums outline-none focus:border-[var(--accent)]"
                />
              </span>
              <span className="text-[var(--muted)]">a month</span>
            </label>
          ) : (
            <label className="flex items-center gap-2 text-sm">
              <span className="text-[var(--muted)]">Last payment in</span>
              <MonthSelect value={endMonth} onChange={setEndMonth} from={firstOpen} count={73} ariaLabel="Last payment month" />
            </label>
          )}
          <label className="flex flex-wrap items-center gap-2 text-sm">
            <span className="text-[var(--muted)]">First payment</span>
            {reshapeAll ? (
              <MonthSelect value={startMonth} onChange={setStartMonth} from={cur} count={25} ariaLabel="First payment month" />
            ) : (
              <span className="font-medium">{monthLabel(detail.startMonth)}</span>
            )}
            <span className="text-xs text-[var(--muted)]">
              {reshapeAll
                ? 'can move while nothing before this month has been counted'
                : 'fixed — payments have been counted since then'}
            </span>
          </label>
          <p className="text-xs text-[var(--muted)]">
            {reshapeAll
              ? `Nothing before ${monthLabel(cur)} has been counted yet, so new terms reshape the whole schedule — ${monthLabel(cur)} included.`
              : `Changes apply from ${monthLabel(addMonthsYm(cur, 1))}. ${monthLabel(cur)} and earlier keep what they counted.`}
          </p>
        </fieldset>

        <textarea
          value={note}
          onChange={(e) => setNote(e.target.value)}
          placeholder="Note (optional)"
          rows={2}
          className="rounded-lg border border-[var(--border)] bg-[var(--surface)] px-3 py-2 text-sm outline-none focus:border-[var(--accent)]"
        />

        {termsChanged && (
          <div aria-live="polite" className="rounded-xl bg-[var(--surface-2)] p-3 text-sm">
            {preview ? (
              <>
                <p>
                  <span className="font-semibold">Preview:</span> {preview.text}.
                </p>
                <div className="mt-2">
                  <ScheduleStrip months={preview.after.months} color={detail.categoryColor} curMonth={cur} compact />
                </div>
              </>
            ) : (
              <p className="text-[var(--muted)]">
                {mode === 'amount' ? 'Enter a monthly amount of at least $1.' : 'Pick a finish month.'}
              </p>
            )}
          </div>
        )}

        <div className="flex gap-2">
          <button
            type="submit"
            disabled={!name.trim() || (termsChanged && !termsValid)}
            className="rounded-lg bg-[var(--accent)] px-4 py-2 text-sm font-semibold text-[var(--accent-fg)] disabled:opacity-40"
          >
            Save
          </button>
          <button type="button" onClick={onCancel} className="rounded-lg px-4 py-2 text-sm text-[var(--muted)] hover:bg-[var(--surface-2)]">
            Cancel
          </button>
        </div>
      </form>
    </Card>
  )
}

function PayoffPanel({
  detail,
  onCancel,
  onPay,
}: {
  detail: PlanDetail
  onCancel: () => void
  onPay: (amount: number) => void
}) {
  const cur = detail.curMonth
  const hasItems = detail.itemCount > 0
  const frozen = useMemo(
    () => withFrozen(detail.principal, detail.terms, detail.entries, cur),
    [detail.principal, detail.terms, detail.entries, cur]
  )
  const before = useMemo(
    () => computeSchedule(detail.principal, detail.terms, frozen, cur, { hasItems }),
    [detail.principal, detail.terms, frozen, cur, hasItems]
  )
  const left = Math.max(0, before.remaining)
  const [input, setInput] = useState(left.toFixed(2))
  const amount = round2(Math.min(left, Number(input.replace(/[$,\s]/g, '')) || 0))
  const after =
    amount > 0
      ? computeSchedule(detail.principal, detail.terms, [...frozen, { month: cur, kind: 'extra', amount }], cur, { hasItems })
      : null

  return (
    <Card title="Pay off early">
      <form
        onSubmit={(e) => {
          e.preventDefault()
          if (amount > 0) onPay(amount)
        }}
        className="flex flex-col gap-3"
      >
        <p className="text-sm">
          A lump sum counts as spending in <strong>{monthLabel(cur)}</strong> and comes off what’s left (
          {formatCurrency(left)} after this month’s payment).
        </p>
        <div className="flex flex-wrap items-center gap-2">
          <span className="relative">
            <span className="pointer-events-none absolute left-2 top-1/2 -translate-y-1/2 text-sm text-[var(--muted)]">$</span>
            <input
              inputMode="decimal"
              value={input}
              onChange={(e) => setInput(e.target.value)}
              aria-label="Amount to pay now"
              className="w-36 rounded-lg border border-[var(--border)] bg-[var(--surface)] py-1.5 pl-5 pr-2 text-sm tabular-nums outline-none focus:border-[var(--accent)]"
            />
          </span>
          <button
            type="button"
            onClick={() => setInput(left.toFixed(2))}
            className="rounded-full border border-[var(--border)] px-2.5 py-1 text-xs text-[var(--muted)] hover:border-[var(--accent)] hover:text-[var(--foreground)]"
          >
            All of it ({formatCurrency(left)})
          </button>
        </div>
        {after && (
          <p aria-live="polite" className="rounded-xl bg-[var(--surface-2)] p-3 text-sm">
            <span className="font-semibold">Preview:</span> {describeChange(before, after, cur)}.
          </p>
        )}
        <div className="flex gap-2">
          <button
            type="submit"
            disabled={amount <= 0}
            className="rounded-lg bg-[var(--accent)] px-4 py-2 text-sm font-semibold text-[var(--accent-fg)] disabled:opacity-40"
          >
            Pay {amount > 0 ? formatCurrency(amount) : ''} now
          </button>
          <button type="button" onClick={onCancel} className="rounded-lg px-4 py-2 text-sm text-[var(--muted)] hover:bg-[var(--surface-2)]">
            Cancel
          </button>
        </div>
      </form>
    </Card>
  )
}

function ProjectLinkCard({
  detail,
  onLink,
  onUnlink,
}: {
  detail: PlanDetail
  onLink: (projectId: number, addExisting: boolean) => void
  onUnlink: () => void
}) {
  const [projectId, setProjectId] = useState<string>('')
  const [addExisting, setAddExisting] = useState(false)
  const chosen = detail.projectOptions.find((p) => String(p.id) === projectId)
  return (
    <Card title="Linked project">
      {detail.projectId ? (
        <div className="flex flex-wrap items-center gap-3 text-sm">
          <p className="flex-1">
            🔗 Linked to{' '}
            <Link href={`/projects/${detail.projectId}`} className="font-semibold hover:underline">
              {detail.projectName}
            </Link>
            . Anything added to that project from now on joins this plan automatically — you’ll see a notice when the
            payment changes.
          </p>
          <button
            onClick={onUnlink}
            className="rounded-lg border border-[var(--border)] px-3 py-1.5 text-sm font-medium text-[var(--muted)] hover:text-[var(--foreground)]"
          >
            Unlink
          </button>
        </div>
      ) : detail.projectOptions.length === 0 ? (
        <p className="text-sm text-[var(--muted)]">
          No projects yet. Group a trip’s transactions on{' '}
          <Link href="/manage/projects" className="underline">
            Projects
          </Link>{' '}
          and link it here so new bookings join the plan by themselves.
        </p>
      ) : (
        <form
          onSubmit={(e) => {
            e.preventDefault()
            if (chosen) onLink(chosen.id, addExisting)
          }}
          className="flex flex-col gap-3"
        >
          <p className="text-sm text-[var(--muted)]">
            Link a project (e.g. the trip) and every transaction added to it later moves into this plan, which
            recalculates from next month with a notice.
          </p>
          <div className="flex flex-wrap items-center gap-2">
            <select
              value={projectId}
              onChange={(e) => setProjectId(e.target.value)}
              aria-label="Project"
              className="min-w-0 flex-1 rounded-lg border border-[var(--border)] bg-[var(--surface)] px-2 py-1.5 text-sm"
            >
              <option value="">Choose a project…</option>
              {detail.projectOptions.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.emoji} {p.name} ({p.memberCount})
                </option>
              ))}
            </select>
            <button
              type="submit"
              disabled={!chosen}
              className="rounded-lg bg-[var(--accent)] px-3 py-1.5 text-sm font-semibold text-[var(--accent-fg)] disabled:opacity-40"
            >
              Link
            </button>
          </div>
          {chosen && chosen.memberCount > 0 && (
            <label className="flex items-center gap-2 text-sm">
              <input
                type="checkbox"
                checked={addExisting}
                onChange={(e) => setAddExisting(e.target.checked)}
                className="h-4 w-4 accent-[var(--accent)]"
              />
              Also move the charges already in {chosen.name} into this plan now
            </label>
          )}
        </form>
      )}
    </Card>
  )
}

function DeleteDialog({
  detail,
  onCancel,
  onConfirm,
  pending,
}: {
  detail: PlanDetail
  onCancel: () => void
  onConfirm: (returnCoverage: boolean) => void
  pending: boolean
}) {
  const titleId = useId()
  const fromPlan = detail.coverage.reduce((s, c) => s + c.fromPlan, 0)
  const [giveBack, setGiveBack] = useState(fromPlan > 0)
  const cancelRef = useRef<HTMLButtonElement>(null)
  const counted = detail.schedule.filter((m) => m.status !== 'upcoming' && m.total !== 0)
  const months = [...new Set(detail.items.filter((i) => i.txnDate).map((i) => i.txnDate!.slice(0, 7)))].sort()

  // Latest callbacks via a ref so focus moves to "Keep plan" once, on open.
  const live = useRef({ onCancel, pending })
  useEffect(() => {
    live.current = { onCancel, pending }
  }, [onCancel, pending])
  useEffect(() => {
    cancelRef.current?.focus()
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !live.current.pending) live.current.onCancel()
    }
    document.addEventListener('keydown', onKey)
    return () => document.removeEventListener('keydown', onKey)
  }, [])

  return (
    <div
      className="fixed inset-0 z-[60] flex items-end justify-center bg-black/55 sm:items-center sm:p-6"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget && !pending) onCancel()
      }}
    >
      <div
        role="alertdialog"
        aria-modal="true"
        aria-labelledby={titleId}
        className="animate-in w-full max-w-md rounded-t-2xl border border-[var(--border)] bg-[var(--surface)] p-5 shadow-2xl sm:rounded-2xl"
      >
        <h2 id={titleId} className="text-base font-semibold">
          Delete “{detail.name}”?
        </h2>
        <ul className="mt-3 flex flex-col gap-2 text-sm">
          <li>
            The {detail.items.length} charge{detail.items.length === 1 ? '' : 's'} ({formatCurrency(detail.chargesTotal)}) go back to
            counting in {months.length ? months.map(monthLabel).join(', ') : 'their original months'}.
          </li>
          {counted.length > 0 && (
            <li>
              The {counted.length} payment{counted.length === 1 ? '' : 's'} already counted (
              {monthLabel(counted[0].month)}
              {counted.length > 1 ? `–${monthLabel(counted[counted.length - 1].month)}` : ''},{' '}
              {formatCurrency(counted.reduce((s, m) => s + m.total, 0))}) {counted.length === 1 ? 'disappears from that month' : 'disappear from those months'}.
            </li>
          )}
          <li className="text-[var(--muted)]">The transactions themselves are untouched. This can’t be undone.</li>
        </ul>
        {fromPlan > 0 && (
          <label className="mt-3 flex items-start gap-2 rounded-xl bg-[var(--surface-2)] p-3 text-sm">
            <input
              type="checkbox"
              checked={giveBack}
              onChange={(e) => setGiveBack(e.target.checked)}
              className="mt-0.5 h-4 w-4 accent-[var(--accent)]"
            />
            <span>
              Also give the {formatCurrency(fromPlan)} back to{' '}
              {detail.coverage.filter((c) => c.fromPlan > 0).map((c) => `${c.goalEmoji} ${c.goalName}`).join(', ')} (undo the goal
              payment this plan made). Leave unticked to keep it paid from the goal.
            </span>
          </label>
        )}
        <div className="mt-4 flex justify-end gap-2">
          <button
            ref={cancelRef}
            onClick={onCancel}
            disabled={pending}
            className="rounded-lg border border-[var(--border)] px-4 py-2 text-sm font-medium text-[var(--muted)] hover:text-[var(--foreground)]"
          >
            Keep plan
          </button>
          <button
            onClick={() => onConfirm(giveBack)}
            disabled={pending}
            className="rounded-lg bg-[var(--negative)] px-4 py-2 text-sm font-semibold text-white disabled:opacity-50"
          >
            {pending ? 'Deleting…' : 'Delete plan'}
          </button>
        </div>
      </div>
    </div>
  )
}
