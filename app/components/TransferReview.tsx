'use client'

import Link from 'next/link'
import { useMemo, useState, useTransition } from 'react'
import { useRouter } from 'next/navigation'
import { formatCurrency, formatLongDate } from '@/app/lib/format'
import { resolveTransferReview, type PendingReview, type ReviewAllocation } from '@/app/actions/goals'
import { tagFundTransaction } from '@/app/actions/funds'

/** Active funds (BUSINESS_RULES.md §30) a deposit or an e-transfer out can belong to. */
export type ReviewFund = { id: number; name: string; emoji: string }

// Bank labels whose outbound rows are real expenses a fund can pay for (an
// e-transfer to a therapist). Investment transfers never are.
const FUNDABLE_OUTBOUND = ['E-Transfer Out', 'Bank Withdrawal', 'Cheque Withdrawal']

type Treatment =
  | 'expense'
  | 'real-expense'
  | 'neutral'
  | 'mortgage'
  | 'goal'
  | 'income'
  | 'ignore'
  | 'transfer'
  | 'dismiss'
  | 'fund'

const OUTBOUND_TREATMENTS: { value: Treatment; label: string; hint: string }[] = [
  { value: 'expense', label: 'Count as expense', hint: 'Investment spend (default)' },
  { value: 'real-expense', label: 'Real expense', hint: 'pick a category' },
  { value: 'transfer', label: 'Internal transfer', hint: 'moved between my accounts' },
  { value: 'neutral', label: "Don't count", hint: 'just a better-interest move' },
  { value: 'mortgage', label: 'Extra mortgage', hint: 'pay down the house' },
  { value: 'dismiss', label: 'Leave as-is', hint: 'decide later' },
]

const INBOUND_TREATMENTS: { value: Treatment; label: string; hint: string }[] = [
  { value: 'goal', label: 'Spend from a goal', hint: 'income — offsets a purchase' },
  { value: 'transfer', label: 'Internal transfer', hint: 'moved between my accounts' },
  { value: 'income', label: 'Other income', hint: 'not tied to a goal' },
  { value: 'ignore', label: "Don't count", hint: 'just an investment move' },
  { value: 'dismiss', label: 'Leave as-is', hint: 'decide later' },
]

const SELECT_CLASS =
  'rounded-lg border border-[var(--border)] bg-[var(--surface)] px-2 py-1 text-sm text-[var(--foreground)] focus:outline-none focus:ring-1 focus:ring-[var(--accent)]'

/**
 * Big, friendly dashboard prompt for every investment transfer awaiting a
 * decision. Stays at the top of the dashboard until the owner says what each
 * transfer was for (allocate to goals, neutral move, extra mortgage, or skip).
 */
export function TransferReview({ reviews, funds = [] }: { reviews: PendingReview[]; funds?: ReviewFund[] }) {
  if (reviews.length === 0) return null
  return (
    <section className="card animate-in border-l-4 border-l-[var(--warning)] p-4 sm:p-5">
      <div className="mb-3 flex items-center gap-2">
        <span className="text-lg">💸</span>
        <h2 className="text-sm font-semibold">
          {reviews.length === 1 ? 'A transfer needs a quick decision' : `${reviews.length} transfers need a quick decision`}
        </h2>
      </div>
      <div className="flex flex-col gap-4">
        {reviews.map((r) => (
          <ReviewRow key={r.id} review={r} funds={funds} />
        ))}
      </div>
    </section>
  )
}

function ReviewRow({ review, funds }: { review: PendingReview; funds: ReviewFund[] }) {
  const router = useRouter()
  const [pending, startTransition] = useTransition()
  const inbound = review.direction === 'in'
  const treatments = inbound ? INBOUND_TREATMENTS : OUTBOUND_TREATMENTS
  // Fund money in, or a fund-paid e-transfer out (§30): out of income/spend entirely.
  const fundable = inbound || FUNDABLE_OUTBOUND.includes(review.merchant)
  const [fundId, setFundId] = useState<number>(0)
  const [error, setError] = useState<string | null>(null)
  // An outsized "Mb-Transfer" lump is already classified as extra principal — the
  // review only asks the owner to confirm it wasn't an investment move, so start
  // on the answer that keeps what the importer decided.
  const preclassifiedMortgage = !inbound && review.merchant === 'Mortgage'
  const [treatment, setTreatment] = useState<Treatment>(
    inbound ? 'goal' : preclassifiedMortgage ? 'mortgage' : 'expense'
  )

  const defaultAllocations = (t: Treatment): ReviewAllocation[] => {
    if (!review.goals.length) return []
    // neutral = better-interest move, default to no goal assigned
    if (t === 'neutral') return [{ goalId: 0, amount: review.amount }]
    return [{ goalId: review.suggestedGoalId ?? review.goals[0].id, amount: review.amount }]
  }

  const [allocations, setAllocations] = useState<ReviewAllocation[]>(() =>
    defaultAllocations(inbound ? 'goal' : preclassifiedMortgage ? 'mortgage' : 'expense')
  )
  const [registeredAccountId, setRegisteredAccountId] = useState<number>(0)
  const [categoryId, setCategoryId] = useState<number>(0)
  const [note, setNote] = useState('')

  const allocatable = inbound ? treatment === 'goal' : treatment === 'expense' || treatment === 'neutral'
  // "Real expense" = not an investment move at all (an e-transfer to a person, a
  // cash withdrawal). Keeps the merchant; only asks which category it belongs to.
  const categorizable = !inbound && treatment === 'real-expense'
  // Outbound money going to investments can be tagged to a TFSA/RESP so its room
  // recalculates. Offered for the two "money still went to investments" options.
  const taggable = !inbound && (treatment === 'expense' || treatment === 'neutral') && review.registeredAccounts.length > 0
  const allocated = useMemo(() => allocations.filter((a) => a.goalId !== 0).reduce((s, a) => s + (a.amount || 0), 0), [allocations])
  const remainder = Math.round((review.amount - allocated) * 100) / 100

  const setAlloc = (i: number, patch: Partial<ReviewAllocation>) =>
    setAllocations((prev) => prev.map((a, idx) => (idx === i ? { ...a, ...patch } : a)))
  const addAlloc = () =>
    setAllocations((prev) => [...prev, { goalId: review.goals[0]?.id ?? 0, amount: Math.max(0, remainder) }])
  const removeAlloc = (i: number) => setAllocations((prev) => prev.filter((_, idx) => idx !== i))

  const confirm = () =>
    startTransition(async () => {
      setError(null)
      if (treatment === 'fund') {
        try {
          await tagFundTransaction({ txnId: review.transactionId, fundId })
          router.refresh()
        } catch (e) {
          setError(e instanceof Error ? e.message : 'Could not tag it.')
        }
        return
      }
      await resolveTransferReview({
        reviewId: review.id,
        treatment,
        allocations: allocatable ? allocations.filter((a) => a.amount > 0 && a.goalId !== 0) : [],
        registeredAccountId: taggable && registeredAccountId !== 0 ? registeredAccountId : null,
        categoryId: categorizable && categoryId !== 0 ? categoryId : null,
        note: categorizable ? note : null,
      })
      router.refresh()
    })

  return (
    <div className={`rounded-xl border border-[var(--border)] bg-[var(--surface-2)] p-3 ${pending ? 'opacity-60' : ''}`}>
      <div className="mb-2 flex items-baseline justify-between gap-3">
        <span className="text-sm font-medium">{review.merchant}</span>
        <span className="tabular-nums text-lg font-bold">{formatCurrency(review.amount)}</span>
      </div>
      <p className="mb-3 text-xs text-[var(--muted)]">
        {formatLongDate(review.date)} ·{' '}
        {inbound
          ? 'money landed in chequing — what for?'
          : preclassifiedMortgage
            ? 'bigger than your usual top-up — still extra principal?'
            : 'what was this for?'}
      </p>

      {/* Treatment */}
      <div className="mb-3 grid grid-cols-2 gap-1.5 sm:grid-cols-4">
        {treatments.map((t) => (
          <button
            key={t.value}
            type="button"
            onClick={() => { setTreatment(t.value); setFundId(0); setAllocations(defaultAllocations(t.value)) }}
            className={`flex flex-col items-start rounded-lg border px-2.5 py-1.5 text-left text-xs transition-colors ${
              treatment === t.value
                ? 'border-[var(--accent)] bg-[var(--surface)] text-[var(--foreground)]'
                : 'border-[var(--border)] text-[var(--muted)] hover:text-[var(--foreground)]'
            }`}
          >
            <span className="font-medium">{t.label}</span>
            <span className="text-[10px] opacity-80">{t.hint}</span>
          </button>
        ))}
        {fundable &&
          funds.map((f) => (
            <button
              key={`fund-${f.id}`}
              type="button"
              onClick={() => {
                setTreatment('fund')
                setFundId(f.id)
              }}
              className={`flex flex-col items-start rounded-lg border px-2.5 py-1.5 text-left text-xs transition-colors ${
                treatment === 'fund' && fundId === f.id
                  ? 'border-[var(--accent)] bg-[var(--surface)] text-[var(--foreground)]'
                  : 'border-[var(--border)] text-[var(--muted)] hover:text-[var(--foreground)]'
              }`}
            >
              <span className="font-medium">
                {f.emoji} {inbound ? `${f.name} money` : `Paid by ${f.name}`}
              </span>
              <span className="text-[10px] opacity-80">{inbound ? 'funding — not my income' : 'fund spending — add receipt'}</span>
            </button>
          ))}
        {inbound && funds.length === 0 && (
          <Link
            href={`/funding?new=1&txn=${review.transactionId}`}
            className="flex flex-col items-start rounded-lg border border-dashed border-[var(--border)] px-2.5 py-1.5 text-left text-xs text-[var(--muted)] hover:text-[var(--foreground)]"
          >
            <span className="font-medium">💙 Program funding…</span>
            <span className="text-[10px] opacity-80">money for one purpose — start a fund</span>
          </Link>
        )}
      </div>

      {/* Goal allocations (split one transfer across goals) */}
      {allocatable &&
        (review.goals.length === 0 ? (
          <p className="mb-3 rounded-lg bg-[var(--surface)] px-2.5 py-2 text-xs text-[var(--muted)]">
            No savings goals yet — create one on the Goals tab to attribute this, or just confirm to record it.
          </p>
        ) : (
          <div className="mb-3 flex flex-col gap-2">
            {allocations.map((a, i) => (
              <div key={i} className="flex items-center gap-2">
                <select
                  value={a.goalId}
                  onChange={(e) => setAlloc(i, { goalId: Number(e.target.value) })}
                  className={`${SELECT_CLASS} min-w-0 flex-1`}
                >
                  <option value={0}>— no goal —</option>
                  {review.goals.map((g) => (
                    <option key={g.id} value={g.id}>
                      {g.emoji} {g.name}
                    </option>
                  ))}
                </select>
                <input
                  type="number"
                  min={0}
                  step="0.01"
                  value={a.amount}
                  onChange={(e) => setAlloc(i, { amount: Number(e.target.value) })}
                  className="w-28 rounded-lg border border-[var(--border)] bg-[var(--surface)] px-2 py-1 text-right text-sm tabular-nums"
                />
                {allocations.length > 1 && (
                  <button
                    type="button"
                    onClick={() => removeAlloc(i)}
                    className="px-1 text-[var(--muted)] hover:text-[var(--negative)]"
                    aria-label="Remove allocation"
                  >
                    ✕
                  </button>
                )}
              </div>
            ))}
            <div className="flex items-center justify-between text-xs text-[var(--muted)]">
              <button type="button" onClick={addAlloc} className="font-medium text-[var(--accent)]">
                + split across another goal
              </button>
              <span className={remainder < -0.005 ? 'text-[var(--negative)]' : ''}>
                {remainder > 0.005
                  ? `${formatCurrency(remainder)} left unallocated`
                  : remainder < -0.005
                    ? `${formatCurrency(-remainder)} over`
                    : 'fully allocated'}
              </span>
            </div>
          </div>
        ))}

      {/* Category (real expense) — the row keeps its merchant and expense flow */}
      {categorizable && (
        <div className="mb-3 flex flex-wrap items-center gap-2 rounded-lg bg-[var(--surface)] px-2.5 py-2">
          <span className="text-xs text-[var(--muted)]">Category</span>
          <select
            value={categoryId}
            onChange={(e) => setCategoryId(Number(e.target.value))}
            className={`${SELECT_CLASS} min-w-0 flex-1`}
          >
            <option value={0}>— pick a category —</option>
            {review.categories.map((c) => (
              <option key={c.id} value={c.id}>
                {c.name}
              </option>
            ))}
          </select>
          <input
            type="text"
            value={note}
            onChange={(e) => setNote(e.target.value)}
            placeholder="What was it for? (optional)"
            className="min-w-0 flex-1 rounded-lg border border-[var(--border)] bg-[var(--surface)] px-2 py-1 text-sm text-[var(--foreground)] placeholder:text-[var(--muted)] focus:outline-none focus:ring-1 focus:ring-[var(--accent)]"
          />
        </div>
      )}

      {/* Registered account (TFSA/RESP) — recalculates contribution room/grant */}
      {taggable && (
        <div className="mb-3 flex items-center gap-2 rounded-lg bg-[var(--surface)] px-2.5 py-2">
          <span className="text-xs text-[var(--muted)]">Registered account?</span>
          <select
            value={registeredAccountId}
            onChange={(e) => setRegisteredAccountId(Number(e.target.value))}
            className={`${SELECT_CLASS} min-w-0 flex-1`}
          >
            <option value={0}>— none / not registered —</option>
            {review.registeredAccounts.map((a) => (
              <option key={a.id} value={a.id}>
                {a.name} ({a.kind.toUpperCase()} · {a.ownerName})
              </option>
            ))}
          </select>
        </div>
      )}

      {treatment === 'fund' && (
        <p className="mb-3 rounded-lg bg-[var(--surface)] px-2.5 py-2 text-xs text-[var(--muted)]">
          {inbound
            ? 'Recorded as fund money: it leaves your income and stays held back from your emergency fund until spent.'
            : 'Recorded as paid by the fund: it leaves your spending. Attach the receipt from the Funding card.'}
        </p>
      )}
      {error && <p className="mb-2 text-xs text-[var(--negative)]">{error}</p>}

      <div className="flex justify-end">
        <button
          type="button"
          disabled={pending || (allocatable && remainder < -0.005) || (categorizable && categoryId === 0) || (treatment === 'fund' && fundId === 0)}
          onClick={confirm}
          className="rounded-lg bg-[var(--accent)] px-3.5 py-1.5 text-sm font-medium text-[var(--accent-fg)] disabled:opacity-40"
        >
          Confirm
        </button>
      </div>
    </div>
  )
}
