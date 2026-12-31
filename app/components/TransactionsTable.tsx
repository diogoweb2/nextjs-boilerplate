'use client'

import { useMemo, useState, useTransition } from 'react'
import { useRouter } from 'next/navigation'
import {
  setTxnCategory,
  setTxnFlags,
  setTxnFlow,
  setTxnNote,
  upsertAmountRule,
  deleteAmountRule,
  splitTransaction,
  unsplitTransaction,
  type SplitPart,
} from '@/app/actions/transactions'
import { setMerchantFlags } from '@/app/actions/merchants'
import {
  addTransactionsToProject,
  createProject,
  type ProjectPickerItem,
} from '@/app/actions/projects'
import {
  payTransactionFromGoal,
  undoGoalPayment,
  loadGiftCard,
  undoGiftCardLoad,
  type GoalPickerItem,
  type GoalPayment,
  type GiftCardOption,
  type GiftCardLoad,
} from '@/app/actions/goals'
import { formatCurrency, formatLongDate } from '@/app/lib/format'
import type { CategoryOption } from '@/app/components/MerchantsManager'
import { SuggestNameButton } from '@/app/components/MerchantNameAi'
import type { PlanPickerItem } from '@/app/actions/payment-plans'
import { PaymentPlanDialog, type PlanDialogDone } from '@/app/components/PaymentPlanDialog'
import { FundBadge, FundTagForm, FundTaggedActions, type FundOption, type FundTag } from '@/app/components/FundTagForm'

/**
 * Row label. Goal moves all share one payee ("Goal Funding" / "Goal Withdrawal")
 * so they don't pollute the real investment payee's history — which leaves seven
 * identical rows after a surplus allocation. The goal's own name lives in
 * `rawDescription` (`Goal contribution — Camping`, written by `addContribution`),
 * so surface it on the row: "Goal Funding — Camping".
 */
export function displayName(t: { merchantName: string; rawDescription: string }): string {
  const m = /^Goal (?:contribution|spend) — (.+)$/.exec(t.rawDescription)
  return m ? `${t.merchantName} — ${m[1]}` : t.merchantName
}

export type TxnRow = {
  id: number
  merchantId: number
  txnDate: string
  merchantName: string
  rawDescription: string
  note: string | null
  amount: number
  categoryId: number | null
  categoryName: string
  categoryColor: string
  isRecurring: boolean
  // Merchant-level "bills once a year" declaration (merchants.recurringAnnual).
  recurringAnnual: boolean
  isSpecial: boolean
  isPayment: boolean
  source: 'master' | 'amex' | 'tangerine' | 'scotia' | 'manual'
  flow: 'expense' | 'income' | 'transfer'
  person: string
  // A peeled-off part of another transaction.
  isSplitPart: boolean
  // Has had parts peeled off it (so it can be unsplit).
  isSplitParent: boolean
  // A merchant+amount rule exists — future imports of this amount will auto-fill.
  hasAmountRule: boolean
}

export function TransactionsTable({
  transactions,
  categories,
  initialCategoryFilter = '',
  initialQuery = '',
  projects = [],
  membershipsByTxn = {},
  goalOptions = [],
  goalPaymentsByTxn = {},
  giftCardOptions = [],
  giftCardLoadsByTxn = {},
  goalFilterOptions = [],
  activeGoalFilter = null,
  aiNames = false,
  planByTxn = {},
  fundOptions = [],
  fundByTxn = {},
}: {
  transactions: TxnRow[]
  categories: CategoryOption[]
  /** OPENROUTER_API_KEY is set, so the row editor may offer an AI name suggestion. */
  aiNames?: boolean
  initialCategoryFilter?: string
  initialQuery?: string
  projects?: ProjectPickerItem[]
  membershipsByTxn?: Record<number, ProjectPickerItem[]>
  goalOptions?: GoalPickerItem[]
  goalPaymentsByTxn?: Record<number, GoalPayment[]>
  /** Gift cards a purchase can be loaded onto (see BUSINESS_RULES.md §10c). */
  giftCardOptions?: GiftCardOption[]
  /** Purchases already booked as a gift-card load, keyed by transaction id. */
  giftCardLoadsByTxn?: Record<number, GiftCardLoad[]>
  /** Goals that have paid for at least one purchase (the goal dropdown). */
  goalFilterOptions?: { id: number; name: string; emoji: string; count: number }[]
  /** The goal currently filtered on via ?goal=, or null for "All goals". */
  activeGoalFilter?: number | null
  /** Transactions moved into a payment plan (§29), keyed by transaction id. */
  planByTxn?: Record<number, PlanPickerItem>
  /** Active funds for "Mark as <fund>" (BUSINESS_RULES.md §30). */
  fundOptions?: FundOption[]
  /** Fund tag per transaction id (badge + receipt status). */
  fundByTxn?: Record<number, FundTag>
}) {
  const router = useRouter()
  const [pending, startTransition] = useTransition()
  const [selectMode, setSelectMode] = useState(false)
  const [selected, setSelected] = useState<Set<number>>(new Set())
  const [query, setQuery] = useState(initialQuery)
  const [categoryFilter, setCategoryFilter] = useState<string>(initialCategoryFilter)
  const [hidePayments, setHidePayments] = useState(true)
  const [hideSpecial, setHideSpecial] = useState(false)
  const [recurringOnly, setRecurringOnly] = useState(false)
  const [personFilter, setPersonFilter] = useState<string>('')
  const [sourceFilter, setSourceFilter] = useState<string>('')
  const [sortBy, setSortBy] = useState<'date' | 'amount'>(
    initialCategoryFilter === 'uncategorized' ? 'amount' : 'date'
  )
  // "Move to payment plan" dialog (the selected ids) + the confirmation after it.
  const [planDialogIds, setPlanDialogIds] = useState<number[] | null>(null)
  const [planDone, setPlanDone] = useState<PlanDialogDone | null>(null)

  // "Uncategorized" is a synthetic dropdown option (value 'uncategorized') rather
  // than a real category row; selecting it filters to txns with no category and
  // shows the inline category picker for quick triage.
  const uncategorizedOnly = categoryFilter === 'uncategorized'

  const run = (fn: () => Promise<void>) =>
    startTransition(async () => {
      await fn()
      router.refresh()
    })

  const toggleSelect = (id: number) =>
    setSelected((cur) => {
      const next = new Set(cur)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })

  const exitSelect = () => {
    setSelectMode(false)
    setSelected(new Set())
  }

  const people = useMemo(
    () => [...new Set(transactions.map((t) => t.person))].sort(),
    [transactions]
  )

  const sources = useMemo(
    () => [...new Set(transactions.map((t) => t.source))].sort(),
    [transactions]
  )

  const rows = useMemo(() => {
    const q = query.trim().toLowerCase()
    return transactions
      .filter((t) => {
        if (hidePayments && t.isPayment) return false
        if (hideSpecial && t.isSpecial) return false
        if (recurringOnly && !t.isRecurring) return false
        if (personFilter && t.person !== personFilter) return false
        if (sourceFilter && t.source !== sourceFilter) return false
        if (categoryFilter === 'uncategorized') {
          if (t.categoryId !== null) return false
        } else if (categoryFilter && String(t.categoryId ?? '') !== categoryFilter) {
          return false
        }
        if (q && !t.merchantName.toLowerCase().includes(q) && !t.rawDescription.toLowerCase().includes(q) && !(t.note ?? '').toLowerCase().includes(q))
          return false
        return true
      })
      .sort((a, b) =>
        sortBy === 'amount'
          ? Math.abs(b.amount) - Math.abs(a.amount)
          : a.txnDate < b.txnDate ? 1 : -1
      )
  }, [transactions, query, categoryFilter, hidePayments, hideSpecial, recurringOnly, personFilter, sourceFilter, sortBy])

  const total = rows.filter((r) => !r.isPayment).reduce((s, r) => s + r.amount, 0)
  // How much of that total now counts later, through a payment plan (§29).
  const plannedTotal = rows
    .filter((r) => !r.isPayment && planByTxn[r.id])
    .reduce((s, r) => s + r.amount, 0)
  const selectedTotal = transactions
    .filter((t) => selected.has(t.id) && !t.isPayment)
    .reduce((s, t) => s + t.amount, 0)

  return (
    <div className={pending ? 'opacity-70 transition-opacity' : ''}>
      <div className="mb-3 flex flex-col gap-2">
        <input
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder="Search transactions…"
          className="min-w-0 flex-1 rounded-lg border border-[var(--border)] bg-[var(--surface)] px-3 py-2 text-sm outline-none focus:border-[var(--accent)]"
        />
        <div className="flex flex-wrap items-center gap-2">
          <select
            value={categoryFilter}
            onChange={(e) => {
              const v = e.target.value
              setCategoryFilter(v)
              // Sorting uncategorized txns by amount surfaces the ones worth triaging first.
              if (v === 'uncategorized') setSortBy('amount')
            }}
            className="rounded-lg border border-[var(--border)] bg-[var(--surface)] px-2 py-1.5 text-sm"
          >
            <option value="">All categories</option>
            <option value="uncategorized">Uncategorized</option>
            {categories.map((c) => (
              <option key={c.id} value={c.id}>
                {c.name}
              </option>
            ))}
          </select>
          {goalFilterOptions.length > 0 && (
            <select
              value={activeGoalFilter ?? ''}
              // Server-side filter (it spans all months), so switching goals is a
              // navigation, not local state. Empty = don't filter by goal at all.
              onChange={(e) => {
                const v = e.target.value
                router.push(v ? `/transactions?goal=${v}` : '/transactions')
              }}
              title="Show only purchases paid with a goal's money"
              className={`rounded-lg border px-2 py-1.5 text-sm ${
                activeGoalFilter
                  ? 'border-[var(--accent)] bg-[color-mix(in_srgb,var(--accent)_12%,transparent)] text-[var(--accent)]'
                  : 'border-[var(--border)] bg-[var(--surface)]'
              }`}
            >
              <option value="">◆ All goals</option>
              {goalFilterOptions.map((g) => (
                <option key={g.id} value={g.id}>
                  {g.emoji} {g.name} ({g.count})
                </option>
              ))}
            </select>
          )}
          {sources.length > 1 && (
            <select
              value={sourceFilter}
              onChange={(e) => setSourceFilter(e.target.value)}
              className="rounded-lg border border-[var(--border)] bg-[var(--surface)] px-2 py-1.5 text-sm capitalize"
            >
              <option value="">All banks/cards</option>
              {sources.map((s) => (
                <option key={s} value={s} className="capitalize">
                  {s}
                </option>
              ))}
            </select>
          )}
          <FilterChip active={hidePayments} onClick={() => setHidePayments((v) => !v)}>
            Hide payments
          </FilterChip>
          <FilterChip active={hideSpecial} onClick={() => setHideSpecial((v) => !v)}>
            Hide special
          </FilterChip>
          <FilterChip active={recurringOnly} onClick={() => setRecurringOnly((v) => !v)}>
            Subscriptions only
          </FilterChip>
          <FilterChip active={sortBy === 'amount'} onClick={() => setSortBy((v) => v === 'amount' ? 'date' : 'amount')}>
            Sort by amount
          </FilterChip>
          <FilterChip
            active={selectMode}
            onClick={() => (selectMode ? exitSelect() : setSelectMode(true))}
          >
            Select
          </FilterChip>
          {people.length > 1 &&
            people.map((p) => (
              <FilterChip
                key={p}
                active={personFilter === p}
                onClick={() => setPersonFilter((cur) => (cur === p ? '' : p))}
              >
                {p}
              </FilterChip>
            ))}
        </div>
        <p className="text-xs text-[var(--muted)]">
          {rows.length} transactions · {formatCurrency(total)}
          {Math.abs(plannedTotal) >= 0.005 && (
            <>
              {' '}
              · <span title="Moved into a payment plan — counted later, in parts">{formatCurrency(plannedTotal)} in payment plans</span>
            </>
          )}
        </p>
      </div>

      {planDone && (
        <div
          role="status"
          className="animate-in mb-3 flex flex-wrap items-center gap-x-3 gap-y-1 rounded-xl border border-[color-mix(in_srgb,var(--accent)_40%,var(--border))] bg-[color-mix(in_srgb,var(--accent)_9%,var(--surface))] px-4 py-2.5 text-sm"
        >
          <span>
            ✓ Moved to <strong>{planDone.planName}</strong>. {planDone.message}
          </span>
          <a href={`/plans/${planDone.planId}`} className="font-medium text-[var(--accent)] hover:underline">
            View plan →
          </a>
          <button
            onClick={() => setPlanDone(null)}
            aria-label="Dismiss"
            className="ml-auto text-xs text-[var(--muted)] hover:text-[var(--foreground)]"
          >
            ✕
          </button>
        </div>
      )}

      <div className={`card divide-y divide-[var(--border)] overflow-hidden ${selectMode && selected.size > 0 ? 'mb-20' : ''}`}>
        {rows.map((t) => (
          <TxnRowView
            key={t.id}
            t={t}
            categories={categories}
            inlineCategory={uncategorizedOnly}
            aiNames={aiNames}
            selectMode={selectMode}
            selected={selected.has(t.id)}
            onToggleSelect={() => toggleSelect(t.id)}
            memberships={membershipsByTxn[t.id] ?? []}
            plan={planByTxn[t.id] ?? null}
            fund={fundByTxn[t.id] ?? null}
            fundOptions={fundOptions}
            goalOptions={goalOptions}
            goalPayments={goalPaymentsByTxn[t.id] ?? []}
            giftCardOptions={giftCardOptions}
            giftCardLoads={giftCardLoadsByTxn[t.id] ?? []}
            onLoadGiftCard={(goalId) => run(() => loadGiftCard({ transactionId: t.id, goalId }))}
            onUndoGiftCardLoad={(entryId) => run(() => undoGiftCardLoad(t.id, entryId))}
            onPayWithGoal={(goalId, amount) =>
              run(() => payTransactionFromGoal({ transactionId: t.id, goalId, amount }))
            }
            onUndoGoalPayment={(entryId) => run(() => undoGoalPayment(t.id, entryId))}
            onCategory={(cid) => run(() => setTxnCategory(t.id, t.merchantId, cid))}
            onFlags={(flags) => run(() => setTxnFlags(t.id, t.merchantId, flags))}
            onAnnual={(annual) => run(() => setMerchantFlags(t.merchantId, { recurringAnnual: annual }))}
            onFlow={(flow) => run(() => setTxnFlow(t.id, flow))}
            onNote={(note) => run(() => setTxnNote(t.id, note))}
            onAmountRule={(enable, note) =>
              run(() => enable ? upsertAmountRule(t.id, note) : deleteAmountRule(t.id))
            }
            onSplit={(parts) => run(() => splitTransaction(t.id, parts))}
            onUnsplit={() => run(() => unsplitTransaction(t.id))}
          />
        ))}
        {rows.length === 0 && (
          <p className="p-6 text-center text-sm text-[var(--muted)]">No transactions match.</p>
        )}
      </div>

      {selectMode && selected.size > 0 && (
        <AddToProjectBar
          count={selected.size}
          total={selectedTotal}
          onMoveToPlan={() => setPlanDialogIds([...selected])}
          projects={projects}
          onAdd={async (projectId) => {
            await addTransactionsToProject(projectId, [...selected])
            exitSelect()
            router.refresh()
          }}
          onCreateAndAdd={async (name) => {
            const id = await createProject({ name })
            await addTransactionsToProject(id, [...selected])
            exitSelect()
            router.refresh()
          }}
          onClear={exitSelect}
        />
      )}

      {planDialogIds && (
        <PaymentPlanDialog
          txnIds={planDialogIds}
          onClose={() => setPlanDialogIds(null)}
          onDone={(r) => {
            setPlanDialogIds(null)
            setPlanDone(r)
            exitSelect()
            router.refresh()
          }}
        />
      )}
    </div>
  )
}

/**
 * Sticky bar shown while rows are selected on the Activity page: pick an existing
 * project (or type a new name) and add the selected transactions to it. Projects
 * are a pure overlay — this never recategorizes or alters the transactions.
 */
function AddToProjectBar({
  count,
  total,
  onMoveToPlan,
  projects,
  onAdd,
  onCreateAndAdd,
  onClear,
}: {
  count: number
  total: number
  onMoveToPlan: () => void
  projects: ProjectPickerItem[]
  onAdd: (projectId: number) => Promise<void>
  onCreateAndAdd: (name: string) => Promise<void>
  onClear: () => void
}) {
  const [pending, startTransition] = useTransition()
  const [value, setValue] = useState('')
  const [newName, setNewName] = useState('')

  const go = () => {
    if (value === '__new__') {
      if (!newName.trim()) return
      startTransition(() => onCreateAndAdd(newName.trim()))
    } else if (value) {
      startTransition(() => onAdd(Number(value)))
    }
  }

  return (
    <div className="fixed inset-x-0 bottom-16 z-40 px-4 sm:bottom-4">
      <div className="mx-auto flex max-w-3xl flex-wrap items-center gap-2 rounded-xl border border-[var(--border)] bg-[var(--surface)] p-3 shadow-lg">
        <span className="text-sm font-medium">
          {count} selected <span className="font-normal text-[var(--muted)] tabular-nums">· {formatCurrency(total)}</span>
        </span>
        <button
          type="button"
          onClick={onMoveToPlan}
          title="Count these charges later, in equal monthly parts"
          className="rounded-lg border border-[color-mix(in_srgb,var(--accent)_45%,var(--border))] px-3 py-1.5 text-sm font-medium text-[var(--accent)] hover:bg-[color-mix(in_srgb,var(--accent)_10%,transparent)]"
        >
          💳 Move to payment plan
        </button>
        <select
          value={value}
          onChange={(e) => setValue(e.target.value)}
          className="rounded-lg border border-[var(--border)] bg-[var(--surface)] px-2 py-1.5 text-sm"
        >
          <option value="">Add to project…</option>
          {projects.map((p) => (
            <option key={p.id} value={p.id}>
              {p.emoji} {p.name}
            </option>
          ))}
          <option value="__new__">+ New project…</option>
        </select>
        {value === '__new__' && (
          <input
            value={newName}
            onChange={(e) => setNewName(e.target.value)}
            placeholder="New project name"
            className="min-w-0 flex-1 rounded-lg border border-[var(--border)] bg-[var(--surface)] px-2 py-1.5 text-sm"
          />
        )}
        <button
          disabled={pending || !value || (value === '__new__' && !newName.trim())}
          onClick={go}
          className="rounded-lg bg-[var(--accent)] px-3 py-1.5 text-sm font-medium text-[var(--accent-fg)] disabled:opacity-40"
        >
          Add
        </button>
        <button
          onClick={onClear}
          className="ml-auto rounded-lg px-2 py-1.5 text-sm font-medium text-[var(--muted)] hover:text-[var(--foreground)]"
        >
          Clear
        </button>
      </div>
    </div>
  )
}

function FilterChip({
  active,
  onClick,
  children,
}: {
  active: boolean
  onClick: () => void
  children: React.ReactNode
}) {
  return (
    <button
      onClick={onClick}
      className={`rounded-lg border px-2.5 py-1.5 text-xs font-medium transition-colors ${
        active
          ? 'border-[var(--accent)] bg-[color-mix(in_srgb,var(--accent)_12%,transparent)] text-[var(--accent)]'
          : 'border-[var(--border)] text-[var(--muted)] hover:text-[var(--foreground)]'
      }`}
    >
      {active ? '✓ ' : ''}
      {children}
    </button>
  )
}

/**
 * Stable per-person avatar color. Names live only in env (public repo), so we
 * hash the name into a small palette instead of hardcoding name->color.
 */
const PERSON_COLORS = ['#f59e0b', '#38bdf8', '#22c55e', '#f43f5e', '#a855f7']
function personColor(name: string): string {
  let h = 0
  for (let i = 0; i < name.length; i++) h = (h * 33 + name.charCodeAt(i)) >>> 0
  return PERSON_COLORS[h % PERSON_COLORS.length]
}

function TxnRowView({
  t,
  categories,
  inlineCategory,
  aiNames,
  selectMode,
  selected,
  onToggleSelect,
  memberships,
  plan,
  fund,
  fundOptions,
  onCategory,
  onFlags,
  onAnnual,
  onFlow,
  onNote,
  onAmountRule,
  onSplit,
  onUnsplit,
  goalOptions,
  goalPayments,
  onPayWithGoal,
  onUndoGoalPayment,
  giftCardOptions,
  giftCardLoads,
  onLoadGiftCard,
  onUndoGiftCardLoad,
}: {
  t: TxnRow
  categories: CategoryOption[]
  inlineCategory: boolean
  aiNames: boolean
  selectMode: boolean
  selected: boolean
  onToggleSelect: () => void
  memberships: ProjectPickerItem[]
  plan: PlanPickerItem | null
  fund: FundTag | null
  fundOptions: FundOption[]
  onCategory: (categoryId: number | null) => void
  onFlags: (flags: { isRecurring?: boolean | null; isSpecial?: boolean | null }) => void
  /** Toggle the merchant's yearly-billing declaration (applies to all its txns). */
  onAnnual: (annual: boolean) => void
  onFlow: (flow: TxnRow['flow']) => void
  onNote: (note: string | null) => void
  onAmountRule: (enable: boolean, note: string | null) => void
  onSplit: (parts: SplitPart[]) => void
  onUnsplit: () => void
  goalOptions: GoalPickerItem[]
  goalPayments: GoalPayment[]
  onPayWithGoal: (goalId: number, amount: number) => void
  onUndoGoalPayment: (entryId: number) => void
  giftCardOptions: GiftCardOption[]
  giftCardLoads: GiftCardLoad[]
  onLoadGiftCard: (goalId: number) => void
  onUndoGiftCardLoad: (entryId: number) => void
}) {
  const [expanded, setExpanded] = useState(false)
  const [splitting, setSplitting] = useState(false)
  const [payingWithGoal, setPayingWithGoal] = useState(false)
  const [loadingGiftCard, setLoadingGiftCard] = useState(false)
  const [taggingFund, setTaggingFund] = useState(false)
  const [noteValue, setNoteValue] = useState(t.note ?? '')
  // Fund money in, or a charge a fund pays for (§30). Never a card payment, a
  // goal row, an internal transfer out, or a row already in a payment plan.
  const fundTaggable =
    fundOptions.length > 0 &&
    !fund &&
    !plan &&
    !t.isPayment &&
    t.source !== 'manual' &&
    Math.abs(t.amount) > 0.004 &&
    (t.flow === 'expense' || t.amount < 0)

  // Goal money can only cover a real expense — never income, an internal
  // transfer, a card payment, or one of the synthetic goal rows themselves.
  const goalPayable = t.flow === 'expense' && !t.isPayment
  const goalPaid = goalPayments.reduce((s, p) => s + p.amount, 0)
  const goalUnpaid = Math.round((Math.abs(t.amount) - goalPaid) * 100) / 100
  // Buying stored value (a gift card) isn't spending yet — it can be moved onto a
  // gift-card balance, which flips this row to a transfer. Not for income, card
  // payments or the synthetic goal rows.
  const giftLoadable =
    giftCardOptions.length > 0 &&
    giftCardLoads.length === 0 &&
    t.flow !== 'income' &&
    !t.isPayment &&
    Math.abs(t.amount) > 0

  return (
    <div className={`flex flex-col gap-2 p-3 ${selected ? 'bg-[color-mix(in_srgb,var(--accent)_8%,transparent)]' : ''}`}>
      <div className="flex items-center gap-3">
        {selectMode && (
          <input
            type="checkbox"
            checked={selected}
            onChange={onToggleSelect}
            className="h-4 w-4 shrink-0 accent-[var(--accent)]"
            aria-label="Select transaction"
          />
        )}
        <span
          className="h-8 w-1 shrink-0 rounded-full"
          style={{ background: t.categoryColor }}
        />
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-1.5">
            <span className="truncate text-sm font-medium">{displayName(t)}</span>
            {t.note && (
              <span className="truncate text-sm text-[var(--muted)]">({t.note})</span>
            )}
            {t.isSplitPart && (
              <span
                title="Split off from another transaction"
                className="rounded bg-[var(--surface-2)] px-1 text-[10px] text-[var(--muted)]"
              >
                ⑂ split
              </span>
            )}
            {t.isSplitParent && (
              <span
                title="This transaction has parts split off"
                className="rounded bg-[var(--surface-2)] px-1 text-[10px] text-[var(--muted)]"
              >
                ⑂ split origin
              </span>
            )}
            {t.isRecurring && (
              <span
                title={t.recurringAnnual ? 'Subscription — bills once a year' : 'Subscription'}
                className="text-xs text-[var(--accent)]"
              >
                ↻{t.recurringAnnual && <span className="ml-0.5 align-middle rounded bg-[color-mix(in_srgb,var(--accent)_16%,transparent)] px-1 text-[9px] font-semibold">1y</span>}
              </span>
            )}
            {t.isSpecial && <span title="Special" className="text-xs text-amber-500">★</span>}
            {t.isPayment && (
              <span className="rounded bg-[var(--surface-2)] px-1 text-[10px] text-[var(--muted)]">
                payment
              </span>
            )}
            {goalPayments.map((p) => (
              <span
                key={p.entryId}
                title={`Paid from goal: ${p.goalName} — ${formatCurrency(p.amount)}`}
                className="rounded px-1 text-[10px] font-medium"
                style={{
                  background: `color-mix(in srgb, ${p.goalColor} 20%, transparent)`,
                  color: p.goalColor,
                }}
              >
                ◆ {p.goalEmoji} {p.goalName}
                {p.amount < Math.abs(t.amount) - 0.004 && ` ${formatCurrency(p.amount)}`}
              </span>
            ))}
            {memberships.map((m) => (
              <span
                key={m.id}
                title={`In project: ${m.name}`}
                className="rounded bg-[var(--surface-2)] px-1 text-[10px] text-[var(--muted)]"
              >
                {m.emoji} {m.name}
              </span>
            ))}
            {plan && (
              <a
                href={`/plans/${plan.id}`}
                onClick={(e) => e.stopPropagation()}
                title={`Moved into the payment plan “${plan.name}” — it counts later, in monthly parts, not in this month`}
                className="shrink-0 rounded px-1 text-[10px] font-semibold text-[var(--accent)] hover:underline"
                style={{ background: 'color-mix(in srgb, var(--accent) 14%, transparent)' }}
              >
                {plan.emoji} In plan: {plan.name}
              </a>
            )}
            {fund && <FundBadge tag={fund} />}
          </div>
          <span className="flex flex-wrap items-center gap-1.5 text-xs text-[var(--muted)]">
            <span
              className="inline-flex items-center gap-1 rounded-full px-1.5 py-0.5 font-medium text-[var(--foreground)]"
              style={{ background: `color-mix(in srgb, ${t.categoryColor} 18%, transparent)` }}
            >
              <span
                className="h-2 w-2 shrink-0 rounded-full"
                style={{ background: t.categoryColor }}
                aria-hidden
              />
              {t.categoryName || 'Uncategorized'}
            </span>
            <span className="inline-flex items-center gap-1 rounded-full bg-[var(--surface-2)] px-1.5 py-0.5 font-medium text-[var(--foreground)]">
              <span
                className="grid h-3.5 w-3.5 place-items-center rounded-full text-[8px] font-bold text-black"
                style={{ background: personColor(t.person) }}
                aria-hidden
              >
                {t.person.charAt(0).toUpperCase()}
              </span>
              {t.person}
            </span>
            {formatLongDate(t.txnDate)} · {t.source}
          </span>
        </div>
        {inlineCategory && (
          <select
            value={t.categoryId ?? ''}
            onChange={(e) => onCategory(e.target.value ? Number(e.target.value) : null)}
            className="shrink-0 max-w-[140px] rounded-lg border border-[var(--border)] bg-[var(--surface)] px-2 py-1 text-xs"
          >
            <option value="">Uncategorized</option>
            {categories.map((c) => (
              <option key={c.id} value={c.id}>{c.name}</option>
            ))}
          </select>
        )}
        <span
          className={`shrink-0 text-sm font-semibold tabular-nums ${
            t.amount < 0 ? 'text-[var(--positive)]' : ''
          }`}
        >
          {t.amount < 0 ? '+' : ''}
          {formatCurrency(Math.abs(t.amount))}
        </span>
        <button
          onClick={() => setExpanded((v) => !v)}
          className="shrink-0 rounded-md px-1.5 py-1 text-xs text-[var(--muted)] hover:bg-[var(--surface-2)]"
          aria-label="Edit"
        >
          {expanded ? '▲' : '⋯'}
        </button>
      </div>

      {expanded && (
        <div className="animate-in flex flex-wrap items-center gap-2 pl-4">
          {/* Renames the MERCHANT, not this row — so every past and future charge
              from it gets the cleaner name (BUSINESS_RULES §3). */}
          {aiNames && <SuggestNameButton merchantId={t.merchantId} currentName={t.merchantName} />}
          {!inlineCategory && (
            <select
              value={t.categoryId ?? ''}
              onChange={(e) => onCategory(e.target.value ? Number(e.target.value) : null)}
              className="rounded-lg border border-[var(--border)] bg-[var(--surface)] px-2 py-1 text-xs"
            >
              <option value="">Inherit ({t.categoryName})</option>
              {categories.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.name}
                </option>
              ))}
            </select>
          )}
          <label
            className="flex items-center gap-1 text-xs text-[var(--muted)]"
            title="Fix the money-flow — e.g. mark an internal transfer between your own accounts so it drops out of spend, income, runway and safe-to-move (the Emergency Fund still moves)."
          >
            Flow
            <select
              value={t.flow}
              onChange={(e) => onFlow(e.target.value as TxnRow['flow'])}
              className="rounded-lg border border-[var(--border)] bg-[var(--surface)] px-2 py-1 text-xs"
            >
              <option value="expense">Expense</option>
              <option value="income">Income</option>
              <option value="transfer">Transfer (internal)</option>
            </select>
          </label>
          <button
            onClick={() => onFlags({ isRecurring: !t.isRecurring })}
            className={`rounded-md px-2 py-1 text-xs font-medium ${
              t.isRecurring
                ? 'bg-[color-mix(in_srgb,var(--accent)_16%,transparent)] text-[var(--accent)]'
                : 'text-[var(--muted)] hover:bg-[var(--surface-2)]'
            }`}
          >
            ↻ Subscription
          </button>
          {t.isRecurring && (
            <button
              onClick={() => onAnnual(!t.recurringAnnual)}
              title={t.recurringAnnual
                ? 'Marked as a yearly bill — click if it actually bills more often'
                : 'Bills once a year? Mark it so a quiet year doesn\'t look like a cancelled subscription'}
              className={`rounded-md px-2 py-1 text-xs font-medium ${
                t.recurringAnnual
                  ? 'bg-[color-mix(in_srgb,var(--accent)_16%,transparent)] text-[var(--accent)]'
                  : 'text-[var(--muted)] hover:bg-[var(--surface-2)]'
              }`}
            >
              1y yearly
            </button>
          )}
          <button
            onClick={() => onFlags({ isSpecial: !t.isSpecial })}
            className={`rounded-md px-2 py-1 text-xs font-medium ${
              t.isSpecial ? 'bg-amber-500/15 text-amber-500' : 'text-[var(--muted)] hover:bg-[var(--surface-2)]'
            }`}
          >
            ★ Special
          </button>
          <button
            onClick={() => onAmountRule(!t.hasAmountRule, noteValue || null)}
            title={t.hasAmountRule
              ? `Remove rule — future ${formatCurrency(Math.abs(t.amount))} imports from this merchant will no longer be auto-filled`
              : `Remember — future ${formatCurrency(Math.abs(t.amount))} imports from this merchant will auto-get this category and note`}
            className={`rounded-md px-2 py-1 text-xs font-medium ${
              t.hasAmountRule
                ? 'bg-emerald-500/15 text-emerald-500'
                : 'text-[var(--muted)] hover:bg-[var(--surface-2)]'
            }`}
          >
            {t.hasAmountRule ? '✓ ' : ''}Remember {formatCurrency(Math.abs(t.amount))}
          </button>
          {!t.isSplitPart && !t.isPayment && (
            <button
              onClick={() => setSplitting((v) => !v)}
              className={`rounded-md px-2 py-1 text-xs font-medium ${
                splitting
                  ? 'bg-[color-mix(in_srgb,var(--accent)_16%,transparent)] text-[var(--accent)]'
                  : 'text-[var(--muted)] hover:bg-[var(--surface-2)]'
              }`}
            >
              ⑂ Split
            </button>
          )}
          {goalPayable && goalOptions.length > 0 && goalUnpaid > 0.004 && (
            <button
              onClick={() => setPayingWithGoal((v) => !v)}
              title={`Cover ${formatCurrency(goalUnpaid)} of this purchase with money you already saved in a goal`}
              className={`rounded-md px-2 py-1 text-xs font-medium ${
                payingWithGoal
                  ? 'bg-[color-mix(in_srgb,var(--accent)_16%,transparent)] text-[var(--accent)]'
                  : 'text-[var(--muted)] hover:bg-[var(--surface-2)]'
              }`}
            >
              ◆ Pay with goal
            </button>
          )}
          {giftLoadable && (
            <button
              onClick={() => setLoadingGiftCard((v) => !v)}
              title="This purchase bought stored value — move it onto a gift card instead of counting it as spending now"
              className={`rounded-md px-2 py-1 text-xs font-medium ${
                loadingGiftCard
                  ? 'bg-[color-mix(in_srgb,var(--accent)_16%,transparent)] text-[var(--accent)]'
                  : 'text-[var(--muted)] hover:bg-[var(--surface-2)]'
              }`}
            >
              🎁 Load gift card
            </button>
          )}
          {giftCardLoads.map((l) => (
            <button
              key={l.entryId}
              onClick={() => onUndoGiftCardLoad(l.entryId)}
              title={`Undo — take ${formatCurrency(l.amount)} off ${l.goalName} and count this as a normal expense again`}
              className="rounded-md px-2 py-1 text-xs font-medium text-[var(--muted)] hover:bg-[var(--surface-2)]"
            >
              ↩ Undo {l.goalEmoji} {l.goalName} load
            </button>
          ))}
          {goalPayments.map((p) => (
            <button
              key={p.entryId}
              onClick={() => onUndoGoalPayment(p.entryId)}
              title={`Undo — return ${formatCurrency(p.amount)} to ${p.goalName} and remove the offsetting income row`}
              className="rounded-md px-2 py-1 text-xs font-medium text-[var(--muted)] hover:bg-[var(--surface-2)]"
            >
              ↩ Undo {p.goalEmoji} {p.goalName}
            </button>
          ))}
          {fund && <FundTaggedActions tag={fund} />}
          {fundTaggable && (
            <button
              onClick={() => setTaggingFund((v) => !v)}
              title="Money from a program for one purpose: it leaves your income/spending and needs a receipt"
              className={`rounded-md px-2 py-1 text-xs font-medium ${
                taggingFund ? 'bg-blue-500/15 text-blue-500' : 'text-blue-500 hover:bg-blue-500/10'
              }`}
            >
              {fundOptions.length === 1
                ? `${fundOptions[0].emoji} Mark as ${fundOptions[0].name}`
                : '💙 Mark as fund'}
            </button>
          )}
          {t.isSplitParent && (
            <button
              onClick={onUnsplit}
              className="rounded-md px-2 py-1 text-xs font-medium text-[var(--muted)] hover:bg-[var(--surface-2)]"
            >
              ↩ Unsplit
            </button>
          )}
          <input
            value={noteValue}
            onChange={(e) => setNoteValue(e.target.value)}
            onBlur={() => onNote(noteValue || null)}
            onKeyDown={(e) => { if (e.key === 'Enter') { e.currentTarget.blur() } }}
            placeholder="Add a note…"
            className="min-w-[180px] flex-1 rounded-lg border border-[var(--border)] bg-[var(--surface)] px-2 py-1 text-xs placeholder:text-[var(--muted)]"
          />
          <span className="text-[11px] text-[var(--muted)]" title={t.rawDescription}>
            {t.rawDescription}
          </span>
        </div>
      )}

      {expanded && taggingFund && !fund && (
        <FundTagForm txnId={t.id} funds={fundOptions} onCancel={() => setTaggingFund(false)} />
      )}

      {expanded && payingWithGoal && (
        <PayWithGoalForm
          goals={goalOptions}
          max={goalUnpaid}
          date={t.txnDate}
          onCancel={() => setPayingWithGoal(false)}
          onSubmit={(goalId, amount) => {
            setPayingWithGoal(false)
            onPayWithGoal(goalId, amount)
          }}
        />
      )}

      {expanded && loadingGiftCard && (
        <LoadGiftCardForm
          cards={giftCardOptions}
          amount={Math.abs(t.amount)}
          onCancel={() => setLoadingGiftCard(false)}
          onSubmit={(goalId) => {
            setLoadingGiftCard(false)
            onLoadGiftCard(goalId)
          }}
        />
      )}

      {expanded && splitting && (
        <SplitForm
          t={t}
          categories={categories}
          onCancel={() => setSplitting(false)}
          onSubmit={(parts) => {
            setSplitting(false)
            onSplit(parts)
          }}
        />
      )}
    </div>
  )
}

/**
 * Pay a purchase with money already saved in a goal. Picks the goal and (optionally)
 * a partial amount — the offsetting income is booked on the *purchase's* date, so
 * paying for something from a past month stays in that month.
 *
 * Goals holding less than the full amount stay selectable: the server caps the
 * spend at the goal's value, and the rest of the purchase can be paid from another
 * goal or left as a normal expense.
 */
function PayWithGoalForm({
  goals,
  max,
  date,
  onCancel,
  onSubmit,
}: {
  goals: GoalPickerItem[]
  max: number
  date: string
  onCancel: () => void
  onSubmit: (goalId: number, amount: number) => void
}) {
  const funded = goals.filter((g) => g.value > 0)
  const [goalId, setGoalId] = useState<string>(String(funded[0]?.id ?? ''))
  const [amount, setAmount] = useState<string>(max.toFixed(2))

  const chosen = funded.find((g) => String(g.id) === goalId)
  const value = Number(amount)
  const valid = Boolean(chosen) && value > 0 && value <= max + 0.004

  if (funded.length === 0) {
    return (
      <p className="rounded-lg bg-[var(--surface-2)] p-3 text-xs text-[var(--muted)]">
        No savings goal has money in it yet.
      </p>
    )
  }

  return (
    <div className="flex flex-col gap-2 rounded-lg bg-[var(--surface-2)] p-3">
      <div className="flex flex-wrap items-center gap-2">
        <select
          value={goalId}
          onChange={(e) => setGoalId(e.target.value)}
          className="rounded-lg border border-[var(--border)] bg-[var(--surface)] px-2 py-1 text-xs"
        >
          {funded.map((g) => (
            <option key={g.id} value={g.id}>
              {g.emoji} {g.name} — {formatCurrency(g.value)} available
            </option>
          ))}
        </select>
        <input
          type="number"
          step="0.01"
          min="0"
          max={max}
          value={amount}
          onChange={(e) => setAmount(e.target.value)}
          className="w-28 rounded-lg border border-[var(--border)] bg-[var(--surface)] px-2 py-1 text-xs"
        />
        <button
          disabled={!valid}
          onClick={() => onSubmit(Number(goalId), value)}
          className="rounded-lg bg-[var(--accent)] px-3 py-1 text-xs font-medium text-[var(--accent-fg)] disabled:opacity-40"
        >
          Pay from goal
        </button>
        <button
          onClick={onCancel}
          className="rounded-lg px-2 py-1 text-xs text-[var(--muted)] hover:bg-[var(--surface)]"
        >
          Cancel
        </button>
      </div>
      <p className="text-[11px] text-[var(--muted)]">
        Lowers the goal by this amount and books a matching{' '}
        <strong>Goal Spend</strong> income on {formatLongDate(date)} — the same day as
        the purchase — so the month nets out instead of counting twice.
        {chosen && chosen.value < Number(amount) - 0.004 && (
          <> Only {formatCurrency(chosen.value)} is available, so that&apos;s all that will be used.</>
        )}
      </p>
    </div>
  )
}

/**
 * Move a purchase onto a gift-card balance. The whole charge moves (split the row
 * first if only part of it bought stored value): the transaction becomes an
 * internal transfer, so it leaves spend analytics, and the card is credited. The
 * spending gets counted later, when you log what the card actually paid for.
 */
function LoadGiftCardForm({
  cards,
  amount,
  onCancel,
  onSubmit,
}: {
  cards: GiftCardOption[]
  amount: number
  onCancel: () => void
  onSubmit: (goalId: number) => void
}) {
  const [goalId, setGoalId] = useState<string>(String(cards[0]?.id ?? ''))
  return (
    <div className="flex flex-col gap-2 rounded-lg bg-[var(--surface-2)] p-3">
      <div className="flex flex-wrap items-center gap-2">
        <select
          value={goalId}
          onChange={(e) => setGoalId(e.target.value)}
          className="rounded-lg border border-[var(--border)] bg-[var(--surface)] px-2 py-1 text-xs"
        >
          {cards.map((c) => (
            <option key={c.id} value={c.id}>
              {c.emoji} {c.name} — {formatCurrency(c.value)} on it
            </option>
          ))}
        </select>
        <button
          disabled={!goalId}
          onClick={() => onSubmit(Number(goalId))}
          className="rounded-lg bg-[var(--accent)] px-3 py-1 text-xs font-medium text-[var(--accent-fg)] disabled:opacity-40"
        >
          Load {formatCurrency(amount)}
        </button>
        <button
          onClick={onCancel}
          className="rounded-lg px-2 py-1 text-xs text-[var(--muted)] hover:bg-[var(--surface)]"
        >
          Cancel
        </button>
      </div>
      <p className="text-[11px] text-[var(--muted)]">
        Marks this charge as an internal transfer (out of your spending) and adds{' '}
        {formatCurrency(amount)} to the card. Log purchases against the card as you
        use it so the spending lands in the right category and month.
      </p>
    </div>
  )
}

/**
 * Peel one or more parts off a transaction. The remainder stays on the original
 * row; each part gets its own amount, category, and merchant label (defaulting
 * to the same merchant). The remainder is shown live and must stay positive.
 */
function SplitForm({
  t,
  categories,
  onCancel,
  onSubmit,
}: {
  t: TxnRow
  categories: CategoryOption[]
  onCancel: () => void
  onSubmit: (parts: SplitPart[]) => void
}) {
  const total = Math.abs(t.amount)
  const [parts, setParts] = useState<
    { amount: string; categoryId: string; label: string }[]
  >([{ amount: '', categoryId: '', label: t.merchantName }])

  const update = (i: number, patch: Partial<(typeof parts)[number]>) =>
    setParts((ps) => ps.map((p, j) => (j === i ? { ...p, ...patch } : p)))

  const peeledOff = parts.reduce((s, p) => s + (Number(p.amount) || 0), 0)
  const remainder = total - peeledOff
  const valid =
    parts.every((p) => Number(p.amount) > 0 && p.label.trim()) &&
    remainder > 0.0049

  return (
    <div className="animate-in mt-1 flex flex-col gap-2 rounded-lg border border-[var(--border)] bg-[var(--surface-2)] p-3">
      <p className="text-[11px] text-[var(--muted)]">
        Split {formatCurrency(total)} — the rest stays on {t.merchantName}.
      </p>
      {parts.map((p, i) => (
        <div key={i} className="flex flex-wrap items-center gap-2">
          <input
            type="number"
            inputMode="decimal"
            step="0.01"
            min="0"
            value={p.amount}
            onChange={(e) => update(i, { amount: e.target.value })}
            placeholder="0.00"
            className="w-24 rounded-lg border border-[var(--border)] bg-[var(--surface)] px-2 py-1 text-xs tabular-nums"
          />
          <input
            value={p.label}
            onChange={(e) => update(i, { label: e.target.value })}
            placeholder="Merchant label"
            className="min-w-0 flex-1 rounded-lg border border-[var(--border)] bg-[var(--surface)] px-2 py-1 text-xs"
          />
          <select
            value={p.categoryId}
            onChange={(e) => update(i, { categoryId: e.target.value })}
            className="rounded-lg border border-[var(--border)] bg-[var(--surface)] px-2 py-1 text-xs"
          >
            <option value="">Uncategorized</option>
            {categories.map((c) => (
              <option key={c.id} value={c.id}>
                {c.name}
              </option>
            ))}
          </select>
          {parts.length > 1 && (
            <button
              onClick={() => setParts((ps) => ps.filter((_, j) => j !== i))}
              className="rounded-md px-1.5 py-1 text-xs text-[var(--muted)] hover:bg-[var(--surface)]"
              aria-label="Remove part"
            >
              ✕
            </button>
          )}
        </div>
      ))}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <button
          onClick={() =>
            setParts((ps) => [...ps, { amount: '', categoryId: '', label: t.merchantName }])
          }
          className="rounded-md px-2 py-1 text-xs font-medium text-[var(--accent)] hover:bg-[var(--surface)]"
        >
          + Add part
        </button>
        <span
          className={`text-[11px] tabular-nums ${
            remainder > 0.0049 ? 'text-[var(--muted)]' : 'text-red-500'
          }`}
        >
          Remainder on {t.merchantName}: {formatCurrency(remainder)}
        </span>
      </div>
      <div className="flex items-center gap-2">
        <button
          disabled={!valid}
          onClick={() =>
            onSubmit(
              parts.map((p) => ({
                amount: Number(p.amount),
                categoryId: p.categoryId ? Number(p.categoryId) : null,
                label: p.label.trim(),
              }))
            )
          }
          className="rounded-md bg-[var(--accent)] px-3 py-1 text-xs font-medium text-[var(--accent-fg)] disabled:opacity-40"
        >
          Save split
        </button>
        <button
          onClick={onCancel}
          className="rounded-md px-3 py-1 text-xs font-medium text-[var(--muted)] hover:bg-[var(--surface)]"
        >
          Cancel
        </button>
      </div>
    </div>
  )
}
