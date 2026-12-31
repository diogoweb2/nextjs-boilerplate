/**
 * Payment plans — spread a big purchase over future months (BUSINESS_RULES.md §29).
 *
 * Pure & db-free (like budget.ts / projection.ts) so the accounting rule and the
 * recalculation logic are unit-tested (`app/lib/payment-plans.test.ts`) and the
 * dialog can preview a plan live on the client.
 *
 * The accounting rule, in one paragraph: every charge moved into a plan keeps
 * its row in its original month but its amount drops by the plan's share of it
 * (`movedAmount` — the charge minus any goal money already covering it), so the
 * month stops counting it. Each month the plan is active, a virtual instalment
 * row (never stored) carries that month's payment as an `expense` in the plan's
 * category. Σ instalments = Σ moved amounts = the plan's principal, so total
 * spend over time never changes — only its timing does.
 *
 * Payments are DERIVED, not stored, from the plan's terms + its frozen months:
 *  - months up to (and including) the month of the last change are FROZEN as
 *    `scheduled` entries, so a later change can never rewrite a month that was
 *    already counted;
 *  - every month after that is recomputed from the remaining balance by mode:
 *    'amount' keeps the monthly payment (the end date moves), 'end' keeps the
 *    end month (the payment moves). The last payment absorbs the cents.
 * All arithmetic is in integer cents.
 */
import type { EnrichedTxn } from '@/app/lib/analytics'

export type PlanMode = 'amount' | 'end'
export type PlanEntryKind = 'scheduled' | 'extra' | 'credit'

/** A stored `payment_plan_entries` row: a frozen month, a lump sum or a credit. */
export type PlanEntry = { month: string; kind: PlanEntryKind; amount: number }

export type PlanTerms = {
  mode: PlanMode
  /** 'amount' mode: the fixed monthly payment. */
  monthlyAmount: number | null
  /** 'end' mode: the last month (YYYY-MM) that carries a payment. */
  endMonth: string | null
  /** First month (YYYY-MM) that carries a payment. */
  startMonth: string
  /** Paused: months after this one carry no payment until resumed (YYYY-MM). */
  pausedAfter: string | null
}

export type ScheduleStatus = 'paid' | 'current' | 'upcoming'

export type ScheduleMonth = {
  month: string
  /** The regular instalment (frozen or computed). */
  scheduled: number
  /** Lump sums paid early in this month. */
  extra: number
  /** Overpayment handed back this month (≤ 0). */
  credit: number
  /** scheduled + extra + credit — what the month counts as spending. */
  total: number
  status: ScheduleStatus
  /** Locked by an earlier change (or past) — later changes never touch it. */
  frozen: boolean
}

export type PlanState = 'empty' | 'scheduled' | 'active' | 'paused' | 'complete'

export type PlanSchedule = {
  principal: number
  months: ScheduleMonth[]
  /** Σ totals for months up to and including the current month. */
  paidToDate: number
  /** principal − paidToDate. */
  remaining: number
  /** The recurring instalment for the coming months (null when nothing is left). */
  regularPayment: number | null
  /** First month after the current one that carries a payment. */
  nextPayment: { month: string; amount: number } | null
  /** Last month carrying a payment (null when there are none). */
  endMonth: string | null
  /** Months after the current one that still carry a payment. */
  monthsLeft: number
  /** Charged more than the principal (items removed after paying) — owed back as a credit. */
  overpaid: number
  state: PlanState
}

// ---------------------------------------------------------------------------
// Month + money helpers (duplicated, like budget.ts, to stay dependency-free)
// ---------------------------------------------------------------------------

export function ymIndex(ym: string): number {
  const [y, m] = ym.split('-').map(Number)
  return y * 12 + (m - 1)
}

export function ymFromIndex(i: number): string {
  const y = Math.floor(i / 12)
  const m = (i % 12) + 1
  return `${y}-${String(m).padStart(2, '0')}`
}

export function addMonthsYm(ym: string, delta: number): string {
  return ymFromIndex(ymIndex(ym) + delta)
}

/** Inclusive count of months from `a` to `b` (0 when b < a). */
export function monthsInclusive(a: string, b: string): number {
  return Math.max(0, ymIndex(b) - ymIndex(a) + 1)
}

export function isYm(v: unknown): v is string {
  return typeof v === 'string' && /^\d{4}-(0[1-9]|1[0-2])$/.test(v)
}

export function toCents(n: number): number {
  return Math.round(n * 100)
}

export function fromCents(c: number): number {
  return c / 100
}

export function round2(n: number): number {
  return Math.round(n * 100) / 100
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']

/** "2027-02" → "Feb 2027". */
export function monthLabel(ym: string): string {
  const [y, m] = ym.split('-').map(Number)
  return `${MONTHS[m - 1]} ${y}`
}

const cadWhole = new Intl.NumberFormat('en-CA', { style: 'currency', currency: 'CAD', maximumFractionDigits: 0 })
const cadCents = new Intl.NumberFormat('en-CA', {
  style: 'currency',
  currency: 'CAD',
  minimumFractionDigits: 2,
  maximumFractionDigits: 2,
})

/** "$500" for whole dollars, "$416.67" otherwise — how plan notices read. */
export function money(n: number): string {
  return toCents(n) % 100 === 0 ? cadWhole.format(n) : cadCents.format(n)
}

// ---------------------------------------------------------------------------
// The schedule
// ---------------------------------------------------------------------------

function sumMap(m: Map<number, number>): number {
  let s = 0
  for (const v of m.values()) s += v
  return s
}

/**
 * The plan's month-by-month schedule as of `curMonth` (the household's calendar
 * month, Toronto). Deterministic: the same principal, terms and entries always
 * give the same months, whenever it is computed — which is what lets payments
 * be derived instead of stored.
 *
 * `base` = the last frozen month (or the month before the start). Everything
 * after it is computed from `principal − Σ entries` by the plan's mode.
 */
export function computeSchedule(
  principal: number,
  terms: PlanTerms,
  entries: PlanEntry[],
  curMonth: string,
  opts: { hasItems?: boolean } = {}
): PlanSchedule {
  const P = toCents(principal)
  const curIdx = ymIndex(curMonth)
  const startIdx = ymIndex(terms.startMonth)

  const frozen = new Map<number, number>()
  const extras = new Map<number, number>()
  const credits = new Map<number, number>()
  for (const e of entries) {
    const idx = ymIndex(e.month)
    const target = e.kind === 'scheduled' ? frozen : e.kind === 'extra' ? extras : credits
    target.set(idx, (target.get(idx) ?? 0) + toCents(e.amount))
  }
  const lastFrozen = frozen.size ? Math.max(...frozen.keys()) : -Infinity
  const base = Math.max(lastFrozen, startIdx - 1)
  const remainingBase = P - sumMap(frozen) - sumMap(extras) - sumMap(credits)
  const paused = terms.pausedAfter != null

  // Instalments after the frozen base.
  const computed = new Map<number, number>()
  let regular: number | null = null
  if (remainingBase > 0 && !paused) {
    if (terms.mode === 'amount') {
      const A = Math.max(1, toCents(terms.monthlyAmount ?? 0))
      const n = Math.ceil(remainingBase / A)
      for (let k = 1; k <= n; k++) computed.set(base + k, k < n ? A : remainingBase - A * (n - 1))
      regular = Math.min(A, remainingBase)
    } else {
      const endIdx = terms.endMonth ? ymIndex(terms.endMonth) : base + 1
      const N = endIdx - base
      if (N < 1) {
        // The end month has already been charged: the balance can't fit before
        // it any more, so it all lands in the next month (the end moves by one).
        computed.set(base + 1, remainingBase)
        regular = remainingBase
      } else {
        // Floor the instalment so the last payment absorbs the leftover cents
        // (it is never smaller than the others, never negative).
        const each = Math.floor(remainingBase / N)
        for (let k = 1; k <= N; k++) computed.set(base + k, k < N ? each : remainingBase - each * (N - 1))
        regular = N > 1 ? each : remainingBase
      }
    }
  }

  const idxs = new Set<number>([...frozen.keys(), ...extras.keys(), ...credits.keys()])
  for (const [idx, amt] of computed) if (amt !== 0) idxs.add(idx)
  const months: ScheduleMonth[] = [...idxs]
    .sort((a, b) => a - b)
    .map((idx) => {
      const isFrozen = frozen.has(idx)
      const scheduled = isFrozen ? frozen.get(idx)! : (computed.get(idx) ?? 0)
      const extra = extras.get(idx) ?? 0
      const credit = credits.get(idx) ?? 0
      return {
        month: ymFromIndex(idx),
        scheduled: fromCents(scheduled),
        extra: fromCents(extra),
        credit: fromCents(credit),
        total: fromCents(scheduled + extra + credit),
        status: idx < curIdx ? 'paid' : idx === curIdx ? 'current' : 'upcoming',
        frozen: isFrozen || idx < curIdx,
      } satisfies ScheduleMonth
    })

  let paidCents = 0
  let upcomingCount = 0
  let nextPayment: PlanSchedule['nextPayment'] = null
  let endMonth: string | null = null
  for (const m of months) {
    const idx = ymIndex(m.month)
    const c = toCents(m.total)
    if (idx <= curIdx) paidCents += c
    else if (c !== 0) {
      upcomingCount++
      if (!nextPayment) nextPayment = { month: m.month, amount: m.total }
    }
    if (c > 0) endMonth = m.month
  }

  const remaining = P - paidCents
  const overpaid = Math.max(0, -remainingBase)
  let state: PlanState
  if (opts.hasItems === false && P === 0 && paidCents === 0) state = 'empty'
  else if (paused && remaining > 0) state = 'paused'
  else if (remaining <= 0 && upcomingCount === 0) state = opts.hasItems === false && P === 0 ? 'empty' : 'complete'
  else if (startIdx > curIdx && paidCents === 0) state = 'scheduled'
  else state = 'active'

  return {
    principal: fromCents(P),
    months,
    paidToDate: fromCents(paidCents),
    remaining: fromCents(remaining),
    regularPayment: regular == null ? null : fromCents(regular),
    nextPayment,
    endMonth,
    monthsLeft: upcomingCount,
    overpaid: fromCents(overpaid),
    state,
  }
}

/**
 * The `scheduled` entries to write before ANY change to a plan: every month from
 * the start through `curMonth` that isn't frozen yet, at the value the current
 * terms give it. Once written, later changes recompute only the months after —
 * "past months already charged are never rewritten" (the current month counts
 * as charged: its instalment is dated the 1st).
 */
export function monthsToFreeze(
  principal: number,
  terms: PlanTerms,
  entries: PlanEntry[],
  curMonth: string
): { month: string; amount: number }[] {
  const schedule = computeSchedule(principal, terms, entries, curMonth)
  const frozen = new Set(entries.filter((e) => e.kind === 'scheduled').map((e) => e.month))
  const out: { month: string; amount: number }[] = []
  for (let idx = ymIndex(terms.startMonth); idx <= ymIndex(curMonth); idx++) {
    const month = ymFromIndex(idx)
    if (frozen.has(month)) continue
    const row = schedule.months.find((m) => m.month === month)
    out.push({ month, amount: row ? row.scheduled : 0 })
  }
  return out
}

/** Entries after freezing (the in-memory mirror of writing `monthsToFreeze`). */
export function withFrozen(
  principal: number,
  terms: PlanTerms,
  entries: PlanEntry[],
  curMonth: string
): PlanEntry[] {
  return [
    ...entries,
    ...monthsToFreeze(principal, terms, entries, curMonth).map((f) => ({
      month: f.month,
      kind: 'scheduled' as const,
      amount: f.amount,
    })),
  ]
}

/**
 * The credit owed when a plan's principal falls below what it already counted
 * (charges removed, a refund on a finished plan): handed back in the current
 * month so total spend stays exactly the same. 0 when nothing is owed.
 */
export function creditOwed(principal: number, entries: PlanEntry[]): number {
  const counted = entries.reduce((s, e) => s + toCents(e.amount), 0)
  return fromCents(Math.max(0, counted - toCents(principal)))
}

// ---------------------------------------------------------------------------
// Change notices ("Payment went from $500 to $640 because Hotel X was added")
// ---------------------------------------------------------------------------

/**
 * One sentence describing how the coming payments changed between two schedules
 * of the same plan, e.g. "Payment went from $500 to $640 starting Feb 2027" or
 * "End date moved from Oct 2027 to Dec 2027". Never silent: an unchanged plan
 * says so.
 */
export function describeChange(before: PlanSchedule, after: PlanSchedule, curMonth: string): string {
  const parts: string[] = []
  const nextMonth = addMonthsYm(curMonth, 1)
  if (after.state === 'complete' && before.state !== 'complete') {
    parts.push('The plan is now fully paid')
  } else {
    const b = before.regularPayment
    const a = after.regularPayment
    if (b != null && a != null && toCents(a) !== toCents(b)) {
      // Name the first month whose instalment really changes: next month for a
      // change after this month's payment was counted, this month when a plan
      // that hasn't counted a past month yet is reshaped.
      const was = new Map(before.months.map((m) => [m.month, toCents(m.scheduled)]))
      const from =
        after.months.find((m) => m.month >= curMonth && toCents(m.scheduled) !== (was.get(m.month) ?? 0))?.month ??
        after.nextPayment?.month ??
        nextMonth
      parts.push(`Payment went from ${money(b)} to ${money(a)} starting ${monthLabel(from)}`)
    } else if (b == null && a != null && after.nextPayment) {
      parts.push(`Payments of ${money(a)} start ${monthLabel(after.nextPayment.month)}`)
    }
    if (before.endMonth !== after.endMonth && after.endMonth) {
      parts.push(
        before.endMonth
          ? `${parts.length ? 'end' : 'End'} date moved from ${monthLabel(before.endMonth)} to ${monthLabel(after.endMonth)}`
          : `${parts.length ? 'it' : 'It'} now ends ${monthLabel(after.endMonth)}`
      )
    }
  }
  if (parts.length === 0) {
    // Same instalment, same end — but the final payment may still have moved
    // (a lump sum or a small charge only changes the last one). Say so.
    const lastBefore = before.months.filter((m) => m.month > curMonth && m.scheduled > 0).at(-1)
    const lastAfter = after.months.filter((m) => m.month > curMonth && m.scheduled > 0).at(-1)
    if (lastBefore && lastAfter && lastBefore.month === lastAfter.month && toCents(lastBefore.scheduled) !== toCents(lastAfter.scheduled)) {
      return `Payments stay at ${money(after.regularPayment ?? lastAfter.scheduled)}; the last one (${monthLabel(lastAfter.month)}) went from ${money(lastBefore.scheduled)} to ${money(lastAfter.scheduled)}`
    }
    return toCents(before.remaining) === toCents(after.remaining)
      ? 'Payments stay the same'
      : `Payments stay the same (${money(after.remaining)} left)`
  }
  return parts.join(' and ')
}

// ---------------------------------------------------------------------------
// "App suggestion" — a monthly amount the household can carry
// ---------------------------------------------------------------------------

export type SuggestionContext = {
  /** Expected monthly income — the same I the budget cap B uses. */
  expectedIncome: number
  /** Median monthly spend over the recent complete months (selected charges excluded). */
  typicalSpend: number
  /** How many complete months the median was taken over. */
  monthsSampled: number
  /** Average monthly payment other plans already take over the next 12 months. */
  otherPlansMonthly: number
}

export type PlanSuggestion = {
  monthlyAmount: number
  months: number
  endMonth: string
  /** One line explaining where the number comes from. */
  reason: string
  basis: 'surplus' | 'even'
}

/** Share of a typical month's spare money the suggestion commits to the plan. */
export const SUGGESTION_SHARE = 0.5
/** Never suggest stretching a plan past this many months. */
export const SUGGESTION_MAX_MONTHS = 24
/** Without a surplus, spread evenly over this many months. */
export const SUGGESTION_FALLBACK_MONTHS = 12

/**
 * Suggest a monthly payment from the household's own numbers: half of what a
 * typical month leaves over (expected income − median spend − what other plans
 * already take), rounded up to $10, never longer than 24 months. With no
 * surplus to lean on it spreads the balance evenly over 12 months and says so.
 */
export function suggestPlan(principal: number, startMonth: string, ctx: SuggestionContext): PlanSuggestion {
  const P = Math.max(0, toCents(principal))
  const free = ctx.expectedIncome - ctx.typicalSpend - ctx.otherPlansMonthly
  const window = ctx.monthsSampled > 0 ? `median of the last ${ctx.monthsSampled} months` : 'recent months'
  const others = ctx.otherPlansMonthly > 0 ? ` − ${money(Math.round(ctx.otherPlansMonthly))} for other plans` : ''

  if (P === 0) {
    return { monthlyAmount: 0, months: 0, endMonth: startMonth, reason: 'Nothing left to spread.', basis: 'even' }
  }

  if (free >= 50) {
    let monthly = Math.ceil((free * SUGGESTION_SHARE) / 10) * 1000 // cents, rounded up to $10
    let months = Math.ceil(P / monthly)
    let capped = false
    if (months > SUGGESTION_MAX_MONTHS) {
      months = SUGGESTION_MAX_MONTHS
      monthly = Math.ceil(P / months)
      capped = true
    }
    if (monthly >= P) {
      monthly = P
      months = 1
    }
    const reason =
      `${money(fromCents(monthly))}/mo is half of what a typical month leaves over — about ${money(Math.round(free))} ` +
      `(income ${money(Math.round(ctx.expectedIncome))} − spending ${money(Math.round(ctx.typicalSpend))}, ${window}${others})` +
      (capped ? `, stretched to the ${SUGGESTION_MAX_MONTHS}-month cap.` : '.')
    return {
      monthlyAmount: fromCents(monthly),
      months,
      endMonth: addMonthsYm(startMonth, months - 1),
      reason,
      basis: 'surplus',
    }
  }

  const months = Math.min(SUGGESTION_FALLBACK_MONTHS, Math.max(1, Math.ceil(P / 5000)))
  const monthly = Math.ceil(P / months)
  return {
    monthlyAmount: fromCents(monthly),
    months,
    endMonth: addMonthsYm(startMonth, months - 1),
    reason:
      `A typical month isn't leaving a surplus right now (income ${money(Math.round(ctx.expectedIncome))} vs ` +
      `spending ${money(Math.round(ctx.typicalSpend))}${others}), so this spreads it evenly over ${months} month${months === 1 ? '' : 's'}.`,
    basis: 'even',
  }
}

/** Median of a list (0 for an empty list). */
export function median(ns: number[]): number {
  if (ns.length === 0) return 0
  const s = [...ns].sort((a, b) => a - b)
  const mid = Math.floor(s.length / 2)
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2
}

// ---------------------------------------------------------------------------
// The accounting rule applied to the flow rows every analytics view reads
// ---------------------------------------------------------------------------

export type LedgerPlan = {
  id: number
  name: string
  categoryId: number | null
  categoryName: string
  categoryColor: string
  categoryKind: 'expense' | 'income' | 'neutral' | null
  terms: PlanTerms
  /** Σ of the plan's items' moved amounts. */
  principal: number
  entries: PlanEntry[]
  itemCount: number
}

export type LedgerItem = { planId: number; transactionId: number; movedAmount: number }

export type PlanLedger = { plans: LedgerPlan[]; items: LedgerItem[] }

export const EMPTY_LEDGER: PlanLedger = { plans: [], items: [] }

const KIND_INDEX: Record<PlanEntryKind, number> = { scheduled: 0, extra: 1, credit: 2 }

/** Stable negative id for a virtual instalment row (never collides with a real serial id). */
export function virtualPlanRowId(planId: number, month: string, kind: PlanEntryKind): number {
  return -(planId * 1_000_000 + ymIndex(month) * 4 + KIND_INDEX[kind])
}

/** The virtual payee every instalment of a plan books against (negative = not a real merchant). */
export function virtualPlanMerchantId(planId: number): number {
  return -planId
}

const KIND_LABEL: Record<PlanEntryKind, string> = {
  scheduled: 'instalment',
  extra: 'paid early',
  credit: 'credit back',
}

/**
 * The accounting rule. Given the raw flow rows (as imported) and the plan ledger:
 *  1. each planned charge keeps its row and date, but its amount drops by its
 *     moved amount (usually to $0; to the goal-covered part when a goal paid
 *     some of it) — so its original month stops counting it, while the month
 *     still "has" the transaction (anchor / as-of day unaffected);
 *  2. every plan month up to `throughMonth` (the analytics anchor) gets a
 *     virtual `expense` row per entry kind, dated the 1st, in the plan's
 *     category, `synthetic` (so it never moves the anchor and is excluded from
 *     discretionary spend like the goal ledger rows) and tagged `plan`.
 * Rows of non-expense flow are left alone (a reconcile drops such items).
 */
export function applyPaymentPlans(
  raw: EnrichedTxn[],
  ledger: PlanLedger,
  opts: { curMonth: string; throughMonth: string | null }
): EnrichedTxn[] {
  if (ledger.plans.length === 0) return raw
  const planById = new Map(ledger.plans.map((p) => [p.id, p]))
  const itemByTxn = new Map(ledger.items.map((i) => [i.transactionId, i]))

  const out: EnrichedTxn[] = raw.map((t) => {
    const item = itemByTxn.get(t.id)
    if (!item || t.flow !== 'expense') return t
    const plan = planById.get(item.planId)
    if (!plan) return t
    return {
      ...t,
      amount: round2(t.amount - item.movedAmount),
      planned: { planId: plan.id, planName: plan.name, moved: item.movedAmount },
    }
  })

  if (!opts.throughMonth) return out
  const through = ymIndex(opts.throughMonth)
  for (const plan of ledger.plans) {
    const schedule = computeSchedule(plan.principal, plan.terms, plan.entries, opts.curMonth, {
      hasItems: plan.itemCount > 0,
    })
    const instalments = schedule.months.filter((m) => m.scheduled > 0)
    for (const m of schedule.months) {
      if (ymIndex(m.month) > through) continue
      const parts: [PlanEntryKind, number][] = [
        ['scheduled', m.scheduled],
        ['extra', m.extra],
        ['credit', m.credit],
      ]
      for (const [kind, amount] of parts) {
        if (toCents(amount) === 0) continue
        const n = kind === 'scheduled' ? instalments.findIndex((x) => x.month === m.month) + 1 : 0
        out.push({
          id: virtualPlanRowId(plan.id, m.month, kind),
          source: 'manual',
          flow: 'expense',
          txnDate: `${m.month}-01`,
          rawDescription:
            kind === 'scheduled'
              ? `Payment plan · ${plan.name} · ${KIND_LABEL[kind]} ${n} of ${instalments.length}`
              : `Payment plan · ${plan.name} · ${KIND_LABEL[kind]}`,
          amount,
          merchantId: virtualPlanMerchantId(plan.id),
          merchantName: `Payment plan · ${plan.name}`,
          categoryId: plan.categoryId,
          categoryName: plan.categoryName,
          categoryColor: plan.categoryColor,
          categoryKind: plan.categoryKind,
          isRecurring: false,
          recurringAnnual: false,
          isSpecial: false,
          batchId: null,
          synthetic: true,
          plan: { id: plan.id, name: plan.name, kind, month: m.month },
        })
      }
    }
  }
  return out
}

/**
 * Outstanding balance across plans — what the app's net hasn't counted yet but
 * is already spent. Shown next to the net trajectory so the net never hides it.
 */
export function outstandingTotal(schedules: PlanSchedule[]): number {
  return round2(schedules.reduce((s, x) => s + Math.max(0, x.remaining), 0))
}

// ---------------------------------------------------------------------------
// Who can join a plan, and how a project feeds one (pure, shared by the
// actions, the store's linked-project sync and the tests)
// ---------------------------------------------------------------------------

/** What a plan needs to know about a transaction before it can join. */
export type TxnFacts = {
  id: number
  txnDate: string
  amount: number
  flow: 'expense' | 'income' | 'transfer'
  isPayment: boolean
  synthetic: boolean
  merchantId: number
  merchantName: string
  categoryId: number | null
  goalPaid: number
  /** The plan it already sits in, if any. */
  planId: number | null
  /** Tagged to a fund (§30) — the fund pays for it, so it can't be spread too. */
  fundId?: number | null
}

/** How an item got into its plan (`payment_plan_items.added_via`). */
export type PlanItemVia = 'manual' | 'project' | 'refund' | 'split'

/**
 * The share of a transaction a plan spreads: a charge minus the goal money
 * already covering it (that part stays in its month, netted by the Goal Spend
 * income); a refund moves whole (it's negative and reduces the plan).
 */
export function computeMoved(amount: number, goalPaid: number): number {
  if (amount > 0) return round2(Math.max(0, amount - goalPaid))
  return round2(amount)
}

/** Why a transaction can't join a plan (null = it can). */
export function ineligibleReason(f: TxnFacts | undefined, targetPlanId: number | null): string | null {
  if (!f) return 'not found'
  if (f.isPayment) return 'a card payment'
  if (f.flow !== 'expense') return f.flow === 'income' ? 'income, not a charge' : 'an internal transfer'
  if (f.synthetic) return 'an app-generated goal row'
  if (toCents(f.amount) === 0) return 'a $0 row'
  if (f.planId != null && f.planId !== targetPlanId) return 'already in another plan'
  if (f.fundId != null) return 'paid by a fund'
  return null
}

export type ProjectSpread = {
  /** Eligible members the owner kept ticked → they join the plan. */
  join: TxnFacts[]
  /** Eligible members the owner unticked → "not part of this plan" (dismissals). */
  dismiss: number[]
  /** Members that can't join (another plan, a card payment, a transfer, $0…). */
  skipped: { id: number; reason: string }[]
  /** Members already in the target plan (add-to-existing) — left as they are. */
  alreadyIn: number[]
  /** Σ the joining charges (refunds net) and Σ what the plan will spread. */
  chargesTotal: number
  movedTotal: number
}

/**
 * "Spread this trip over months" — which of a project's members join the plan
 * the project gets linked to (BUSINESS_RULES.md §29, *Starting a plan from a
 * project*):
 *  - every eligible member joins unless the owner unticked it;
 *  - an unticked eligible member is remembered as "not part of this plan", so
 *    the linked-project sync never pulls it in later;
 *  - a member that can't join (in another plan, a card payment, a transfer, a
 *    $0 row…) is skipped — neither added nor dismissed, exactly like linking
 *    a project from the plan page;
 *  - a member already in the target plan stays as it is.
 * The owner's choice travels as the UNTICKED ids, so a charge that reached the
 * project while the dialog was open joins — as it would right after linking.
 */
export function planProjectSpread(
  members: TxnFacts[],
  excluded: Iterable<number>,
  targetPlanId: number | null
): ProjectSpread {
  const skip = new Set(excluded)
  const out: ProjectSpread = { join: [], dismiss: [], skipped: [], alreadyIn: [], chargesTotal: 0, movedTotal: 0 }
  const seen = new Set<number>()
  for (const f of members) {
    if (seen.has(f.id)) continue
    seen.add(f.id)
    const reason = ineligibleReason(f, targetPlanId)
    if (reason) out.skipped.push({ id: f.id, reason })
    else if (targetPlanId != null && f.planId === targetPlanId) out.alreadyIn.push(f.id)
    else if (skip.has(f.id)) out.dismiss.push(f.id)
    else out.join.push(f)
  }
  out.chargesTotal = round2(out.join.reduce((s, f) => s + f.amount, 0))
  out.movedTotal = round2(out.join.reduce((s, f) => s + computeMoved(f.amount, f.goalPaid), 0))
  return out
}

type LinkedItem = { id: number; transactionId: number | null; addedVia: PlanItemVia }

/** Project members a linked plan hasn't seen yet: not in it, not dismissed from it. */
export function linkedProjectCandidates(
  memberIds: Iterable<number>,
  items: LinkedItem[],
  dismissedIds: Iterable<number>
): number[] {
  const mine = new Set(items.map((i) => i.transactionId))
  const skip = new Set(dismissedIds)
  return [...new Set(memberIds)].filter((id) => !mine.has(id) && !skip.has(id))
}

/**
 * Linking a plan to a project: items that came in through an EARLIER link to a
 * different project (`added_via = 'project'`, not members of this one) must
 * stop counting as project items first, or the sweep would read them as
 * members that left the new project and remove them — exactly the set
 * `linkedProjectChanges` would remove. They become 'manual': they stay in the
 * plan, they just don't follow a project. (Items whose transaction is gone are
 * the reconcile's business, not the sweep's.)
 */
export function itemsToDetach(items: LinkedItem[], memberIds: Iterable<number>): number[] {
  const members = new Set(memberIds)
  return items
    .filter((i) => i.addedVia === 'project' && i.transactionId != null && !members.has(i.transactionId))
    .map((i) => i.id)
}

/**
 * The linked-project sync's decision for one plan: members it hasn't seen join
 * (unless they can't — another plan, a card payment…), and a charge that joined
 * *because of* the project (`added_via = 'project'`) leaves when it leaves the
 * project. `facts` needs the `linkedProjectCandidates` only.
 */
export function linkedProjectChanges(input: {
  planId: number
  memberIds: Iterable<number>
  items: LinkedItem[]
  dismissedIds: Iterable<number>
  facts: Map<number, TxnFacts>
}): { add: { transactionId: number; movedAmount: number; label: string }[]; remove: number[] } {
  const members = new Set(input.memberIds)
  const add: { transactionId: number; movedAmount: number; label: string }[] = []
  for (const id of linkedProjectCandidates(members, input.items, input.dismissedIds)) {
    const f = input.facts.get(id)
    if (!f || ineligibleReason(f, input.planId)) continue
    add.push({ transactionId: id, movedAmount: computeMoved(f.amount, f.goalPaid), label: f.merchantName })
  }
  const remove = input.items
    .filter((i) => i.addedVia === 'project' && i.transactionId != null && !members.has(i.transactionId))
    .map((i) => i.id)
  return { add, remove }
}
