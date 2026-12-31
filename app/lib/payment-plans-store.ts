/**
 * Payment plans — database layer (BUSINESS_RULES.md §29). Auth-free on purpose,
 * like app/lib/planned-splits.ts: the token-authed sync ingest runs the same
 * sweep as the upload UI. Every write path to a plan's charges goes through
 * `changePlanItems`, which:
 *   1. freezes the months already counted (start → current month) at their
 *      current values, so nothing in the past can be rewritten;
 *   2. applies the change (claimed with conditional writes, so two concurrent
 *      sweeps can't both apply — or both announce — the same change);
 *   3. credits back any overpayment in the current month;
 *   4. records a history sentence ("Payment went from $500 to $640 starting
 *      Feb 2027 because Hotel X was added.") — never a silent change.
 * Nothing here calls revalidatePath (it also runs during page renders); the
 * server actions revalidate.
 */
import { and, eq, gte, inArray, isNotNull, lte, sql } from 'drizzle-orm'
import { db } from '@/db'
import {
  paymentPlans,
  paymentPlanItems,
  paymentPlanEntries,
  paymentPlanEvents,
  paymentPlanDismissals,
  transactions,
  merchants,
  categories,
  goalEntries,
  projects,
  projectTransactions,
  fundItems,
} from '@/db/schema'
import { torontoTodayIso } from '@/app/lib/anchor'
import {
  computeMoved,
  computeSchedule,
  creditOwed,
  describeChange,
  ineligibleReason,
  itemsToDetach,
  linkedProjectCandidates,
  linkedProjectChanges,
  monthLabel,
  monthsToFreeze,
  money,
  round2,
  toCents,
  EMPTY_LEDGER,
  type LedgerPlan,
  type PlanEntry,
  type PlanLedger,
  type PlanTerms,
  type TxnFacts,
} from '@/app/lib/payment-plans'

// The eligibility rules are pure (tested in payment-plans.test.ts); re-exported
// so callers keep importing them from here.
export { computeMoved, ineligibleReason, type TxnFacts }

type PlanRow = typeof paymentPlans.$inferSelect
type ItemRow = typeof paymentPlanItems.$inferSelect
export type AddedVia = ItemRow['addedVia']

/** The household's calendar month (Toronto) — what "this month" means for plans. */
export function currentPlanMonth(): string {
  return torontoTodayIso().slice(0, 7)
}

export function termsOf(p: Pick<PlanRow, 'mode' | 'monthlyAmount' | 'endMonth' | 'startMonth' | 'pausedAfter'>): PlanTerms {
  return {
    mode: p.mode,
    monthlyAmount: p.monthlyAmount != null ? Number(p.monthlyAmount) : null,
    endMonth: p.endMonth,
    startMonth: p.startMonth,
    pausedAfter: p.pausedAfter,
  }
}

function sumMoved(items: { movedAmount: string | number }[]): number {
  return round2(items.reduce((s, i) => s + Number(i.movedAmount), 0))
}

const NO_CAT = { name: 'Uncategorized', color: '#94a3b8' }

// ---------------------------------------------------------------------------
// Reading
// ---------------------------------------------------------------------------

/** Everything `applyPaymentPlans` needs. Cheap when there are no plans (one query). */
export async function loadPlanLedger(): Promise<PlanLedger> {
  const plans = await db
    .select({
      plan: paymentPlans,
      catName: categories.name,
      catColor: categories.color,
      catKind: categories.kind,
    })
    .from(paymentPlans)
    .leftJoin(categories, eq(categories.id, paymentPlans.categoryId))
  if (plans.length === 0) return EMPTY_LEDGER
  const [items, entries] = await Promise.all([
    db
      .select({
        planId: paymentPlanItems.planId,
        transactionId: paymentPlanItems.transactionId,
        movedAmount: paymentPlanItems.movedAmount,
      })
      .from(paymentPlanItems),
    db
      .select({
        planId: paymentPlanEntries.planId,
        month: paymentPlanEntries.month,
        kind: paymentPlanEntries.kind,
        amount: paymentPlanEntries.amount,
      })
      .from(paymentPlanEntries),
  ])
  const ledgerPlans: LedgerPlan[] = plans.map(({ plan, catName, catColor, catKind }) => {
    const mine = items.filter((i) => i.planId === plan.id)
    return {
      id: plan.id,
      name: plan.name,
      categoryId: plan.categoryId,
      categoryName: catName ?? NO_CAT.name,
      categoryColor: catColor ?? NO_CAT.color,
      categoryKind: catKind ?? 'expense',
      terms: termsOf(plan),
      principal: sumMoved(mine),
      entries: entries
        .filter((e) => e.planId === plan.id)
        .map((e) => ({ month: e.month, kind: e.kind, amount: Number(e.amount) })),
      itemCount: mine.length,
    }
  })
  return {
    plans: ledgerPlans,
    items: items
      .filter((i): i is typeof i & { transactionId: number } => i.transactionId != null)
      .map((i) => ({ planId: i.planId, transactionId: i.transactionId, movedAmount: Number(i.movedAmount) })),
  }
}

export type PlanState = {
  plan: PlanRow
  items: ItemRow[]
  entries: PlanEntry[]
  principal: number
}

export async function loadPlanState(planId: number): Promise<PlanState | null> {
  const [plan] = await db.select().from(paymentPlans).where(eq(paymentPlans.id, planId)).limit(1)
  if (!plan) return null
  const [items, entries] = await Promise.all([
    db.select().from(paymentPlanItems).where(eq(paymentPlanItems.planId, planId)),
    db.select().from(paymentPlanEntries).where(eq(paymentPlanEntries.planId, planId)),
  ])
  return {
    plan,
    items,
    entries: entries.map((e) => ({ month: e.month, kind: e.kind, amount: Number(e.amount) })),
    principal: sumMoved(items),
  }
}

export function scheduleOf(state: PlanState, curMonth = currentPlanMonth()) {
  return computeSchedule(state.principal, termsOf(state.plan), state.entries, curMonth, {
    hasItems: state.items.length > 0,
  })
}

/** Goal money already covering each transaction (Σ |goal spends| pointing at it). */
export async function goalPaidByTxn(txnIds: number[]): Promise<Map<number, number>> {
  const out = new Map<number, number>()
  if (txnIds.length === 0) return out
  const rows = await db
    .select({
      txnId: goalEntries.spentOnTransactionId,
      paid: sql<string>`coalesce(sum(abs(${goalEntries.amount})), 0)`,
    })
    .from(goalEntries)
    .where(inArray(goalEntries.spentOnTransactionId, txnIds))
    .groupBy(goalEntries.spentOnTransactionId)
  for (const r of rows) if (r.txnId != null) out.set(r.txnId, round2(Number(r.paid)))
  return out
}

export async function loadTxnFacts(txnIds: number[]): Promise<Map<number, TxnFacts>> {
  const out = new Map<number, TxnFacts>()
  const ids = [...new Set(txnIds)].filter((n) => Number.isInteger(n) && n > 0)
  if (ids.length === 0) return out
  const [rows, paid, existing, funded] = await Promise.all([
    db
      .select({
        id: transactions.id,
        txnDate: transactions.txnDate,
        amount: transactions.amount,
        flow: transactions.flow,
        isPayment: transactions.isPayment,
        externalId: transactions.externalId,
        merchantId: transactions.merchantId,
        merchantName: merchants.name,
        txnCategoryId: transactions.categoryId,
        merchantCategoryId: merchants.categoryId,
      })
      .from(transactions)
      .innerJoin(merchants, eq(merchants.id, transactions.merchantId))
      .where(inArray(transactions.id, ids)),
    goalPaidByTxn(ids),
    db
      .select({ txnId: paymentPlanItems.transactionId, planId: paymentPlanItems.planId })
      .from(paymentPlanItems)
      .where(inArray(paymentPlanItems.transactionId, ids)),
    db
      .select({ txnId: fundItems.transactionId, fundId: fundItems.fundId })
      .from(fundItems)
      .where(inArray(fundItems.transactionId, ids)),
  ])
  const planByTxn = new Map(existing.map((e) => [e.txnId!, e.planId]))
  const fundByTxn = new Map(funded.map((e) => [e.txnId!, e.fundId]))
  for (const r of rows) {
    out.set(r.id, {
      id: r.id,
      txnDate: r.txnDate,
      amount: Number(r.amount),
      flow: r.flow,
      isPayment: r.isPayment,
      synthetic: r.externalId.startsWith('goal:'),
      merchantId: r.merchantId,
      merchantName: r.merchantName,
      categoryId: r.txnCategoryId ?? r.merchantCategoryId ?? null,
      goalPaid: paid.get(r.id) ?? 0,
      planId: planByTxn.get(r.id) ?? null,
      fundId: fundByTxn.get(r.id) ?? null,
    })
  }
  return out
}

// ---------------------------------------------------------------------------
// Writing
// ---------------------------------------------------------------------------

/**
 * Freeze every month from the start through `curMonth` at the value the plan's
 * current terms give it (idempotent). Must run BEFORE any change to a plan's
 * charges or terms. Returns the entries including the frozen months.
 */
export async function freezePlan(
  planId: number,
  principal: number,
  terms: PlanTerms,
  entries: PlanEntry[],
  curMonth = currentPlanMonth()
): Promise<PlanEntry[]> {
  const rows = monthsToFreeze(principal, terms, entries, curMonth)
  if (rows.length === 0) return entries
  await db
    .insert(paymentPlanEntries)
    .values(rows.map((r) => ({ planId, month: r.month, kind: 'scheduled' as const, amount: r.amount.toFixed(2) })))
    .onConflictDoNothing()
  return [...entries, ...rows.map((r) => ({ month: r.month, kind: 'scheduled' as const, amount: r.amount }))]
}

/** Add `amount` to the (plan, month, kind) entry, creating it if needed. */
export async function addToEntry(
  planId: number,
  month: string,
  kind: 'extra' | 'credit',
  amount: number
): Promise<void> {
  await db
    .insert(paymentPlanEntries)
    .values({ planId, month, kind, amount: amount.toFixed(2) })
    .onConflictDoUpdate({
      target: [paymentPlanEntries.planId, paymentPlanEntries.month, paymentPlanEntries.kind],
      set: { amount: sql`${paymentPlanEntries.amount} + excluded.amount` },
    })
}

export async function recordEvent(
  planId: number,
  e: { kind: string; message: string; automatic?: boolean; notify?: boolean }
): Promise<void> {
  await db.insert(paymentPlanEvents).values({
    planId,
    kind: e.kind,
    message: e.message,
    automatic: e.automatic ?? false,
    notify: e.notify ?? false,
  })
}

export async function touchPlan(planId: number): Promise<void> {
  await db.update(paymentPlans).set({ updatedAt: new Date() }).where(eq(paymentPlans.id, planId))
}

export type ItemAdd = { transactionId: number; movedAmount: number; label: string; addedVia: AddedVia }
export type ItemChange = {
  add?: ItemAdd[]
  /** Item ids. */
  remove?: number[]
  update?: { itemId: number; from: number; to: number; label: string }[]
}
export type AppliedChange = {
  added: { transactionId: number; movedAmount: number; label: string }[]
  removed: { itemId: number; transactionId: number | null; movedAmount: number; label: string }[]
  updated: { itemId: number; label: string; from: number; to: number }[]
}

/** "Hotel X ($1,000)" / "Hotel X ($1,000) and 2 more ($1,450 in all)". */
export function describeItems(items: { label: string; movedAmount: number }[]): string {
  if (items.length === 0) return 'nothing'
  const first = `${items[0].label} (${money(Math.abs(items[0].movedAmount))})`
  if (items.length === 1) return first
  const total = items.reduce((s, i) => s + i.movedAmount, 0)
  return `${items[0].label} and ${items.length - 1} more (${money(Math.abs(total))} in all)`
}

/**
 * Apply a change to a plan's charges the safe way (see the file header).
 * `reason` turns what was actually applied into the "because …" clause.
 * Returns the history message, or null when nothing changed.
 */
export async function changePlanItems(
  planId: number,
  change: ItemChange,
  opts: {
    kind: string
    automatic: boolean
    reason: (applied: AppliedChange) => string
    /** No history entry when the plan's total didn't move (split / unsplit bookkeeping). */
    silentIfUnchanged?: boolean
  }
): Promise<{ applied: boolean; message: string | null }> {
  const state = await loadPlanState(planId)
  if (!state) return { applied: false, message: null }
  const cur = currentPlanMonth()
  const terms = termsOf(state.plan)
  const before = scheduleOf(state, cur)
  const entries = await freezePlan(planId, state.principal, terms, state.entries, cur)

  const applied: AppliedChange = { added: [], removed: [], updated: [] }
  if (change.add?.length) {
    const rows = await db
      .insert(paymentPlanItems)
      .values(
        change.add.map((a) => ({
          planId,
          transactionId: a.transactionId,
          movedAmount: a.movedAmount.toFixed(2),
          label: a.label.slice(0, 120),
          addedVia: a.addedVia,
        }))
      )
      .onConflictDoNothing()
      .returning({
        transactionId: paymentPlanItems.transactionId,
        movedAmount: paymentPlanItems.movedAmount,
        label: paymentPlanItems.label,
      })
    applied.added = rows.map((r) => ({
      transactionId: r.transactionId!,
      movedAmount: Number(r.movedAmount),
      label: r.label,
    }))
    if (applied.added.length) {
      // Adding by hand (or re-adding) overrides an earlier "not part of this plan".
      await db.delete(paymentPlanDismissals).where(
        and(
          eq(paymentPlanDismissals.planId, planId),
          inArray(
            paymentPlanDismissals.transactionId,
            applied.added.map((a) => a.transactionId)
          )
        )
      )
    }
  }
  if (change.remove?.length) {
    const rows = await db
      .delete(paymentPlanItems)
      .where(and(eq(paymentPlanItems.planId, planId), inArray(paymentPlanItems.id, change.remove)))
      .returning({
        itemId: paymentPlanItems.id,
        transactionId: paymentPlanItems.transactionId,
        movedAmount: paymentPlanItems.movedAmount,
        label: paymentPlanItems.label,
      })
    applied.removed = rows.map((r) => ({ ...r, movedAmount: Number(r.movedAmount) }))
  }
  for (const u of change.update ?? []) {
    const rows = await db
      .update(paymentPlanItems)
      .set({ movedAmount: u.to.toFixed(2) })
      .where(
        and(
          eq(paymentPlanItems.id, u.itemId),
          eq(paymentPlanItems.planId, planId),
          eq(paymentPlanItems.movedAmount, u.from.toFixed(2))
        )
      )
      .returning({ id: paymentPlanItems.id })
    if (rows.length) applied.updated.push({ itemId: u.itemId, label: u.label, from: u.from, to: u.to })
  }
  if (!applied.added.length && !applied.removed.length && !applied.updated.length) {
    return { applied: false, message: null }
  }

  const delta =
    applied.added.reduce((s, a) => s + a.movedAmount, 0) -
    applied.removed.reduce((s, r) => s + r.movedAmount, 0) +
    applied.updated.reduce((s, u) => s + (u.to - u.from), 0)
  const principal = round2(state.principal + delta)
  const itemCount = state.items.length + applied.added.length - applied.removed.length

  let entriesAfter = entries
  const credit = creditOwed(principal, entries)
  if (credit > 0) {
    await addToEntry(planId, cur, 'credit', -credit)
    entriesAfter = [...entries, { month: cur, kind: 'credit', amount: -credit }]
  }
  await touchPlan(planId)

  const unchanged = toCents(delta) === 0 && applied.added.length === 0 && applied.removed.length === 0
  const moneyUnchanged = toCents(delta) === 0
  if (moneyUnchanged && opts.silentIfUnchanged) return { applied: true, message: null }
  if (unchanged) return { applied: true, message: null }

  const after = computeSchedule(principal, terms, entriesAfter, cur, { hasItems: itemCount > 0 })
  const message =
    `${describeChange(before, after, cur)} because ${opts.reason(applied)}.` +
    (credit > 0 ? ` ${money(credit)} already counted is credited back in ${monthLabel(cur)}.` : '')
  await recordEvent(planId, {
    kind: opts.kind,
    message,
    automatic: opts.automatic,
    notify: opts.automatic && !moneyUnchanged,
  })
  return { applied: true, message }
}

// ---------------------------------------------------------------------------
// Keeping plans in step with their transactions
// ---------------------------------------------------------------------------

/**
 * Re-derive each item's moved amount from its live transaction and fold any
 * drift into the plan (past months frozen first, with a notice): a goal payment
 * added/undone on a planned charge, an import undone (the transaction is gone),
 * a charge re-flagged as a transfer/income. Split bookkeeping that leaves the
 * plan total unchanged stays silent.
 */
export async function reconcilePlanItems(opts: { planIds?: number[]; txnIds?: number[] } = {}): Promise<void> {
  const filter = opts.planIds
    ? inArray(paymentPlanItems.planId, opts.planIds)
    : opts.txnIds
      ? inArray(paymentPlanItems.transactionId, opts.txnIds)
      : undefined
  const rows = await db
    .select({
      itemId: paymentPlanItems.id,
      planId: paymentPlanItems.planId,
      transactionId: paymentPlanItems.transactionId,
      movedAmount: paymentPlanItems.movedAmount,
      label: paymentPlanItems.label,
      txnId: transactions.id,
      amount: transactions.amount,
      flow: transactions.flow,
      isPayment: transactions.isPayment,
      externalId: transactions.externalId,
    })
    .from(paymentPlanItems)
    .leftJoin(transactions, eq(transactions.id, paymentPlanItems.transactionId))
    .where(filter)
  if (rows.length === 0) return

  const paid = await goalPaidByTxn(rows.map((r) => r.txnId).filter((id): id is number => id != null))
  type Plan = { remove: number[]; update: NonNullable<ItemChange['update']>; causes: Map<number, string> }
  const byPlan = new Map<number, Plan>()
  const get = (planId: number) => {
    let p = byPlan.get(planId)
    if (!p) byPlan.set(planId, (p = { remove: [], update: [], causes: new Map() }))
    return p
  }
  for (const r of rows) {
    const moved = Number(r.movedAmount)
    if (r.txnId == null) {
      const p = get(r.planId)
      p.remove.push(r.itemId)
      p.causes.set(r.itemId, 'was deleted (its import was undone)')
      continue
    }
    if (r.flow !== 'expense' || r.isPayment || r.externalId?.startsWith('goal:')) {
      const p = get(r.planId)
      p.remove.push(r.itemId)
      p.causes.set(r.itemId, r.flow === 'transfer' ? 'was marked as a transfer' : 'is no longer an expense')
      continue
    }
    const live = computeMoved(Number(r.amount), paid.get(r.txnId) ?? 0)
    if (toCents(live) !== toCents(moved)) {
      get(r.planId).update.push({ itemId: r.itemId, from: moved, to: live, label: r.label })
    }
  }

  for (const [planId, p] of byPlan) {
    await changePlanItems(
      planId,
      { remove: p.remove, update: p.update },
      {
        kind: 'changed',
        automatic: true,
        silentIfUnchanged: true,
        reason: (a) => {
          const parts = [
            ...a.removed.map((r) => `${r.label} (${money(Math.abs(r.movedAmount))}) ${p.causes.get(r.itemId) ?? 'left the plan'}`),
            ...a.updated.map((u) =>
              u.to < u.from && u.to >= 0
                ? `${u.label}'s share went from ${money(u.from)} to ${money(u.to)} (more of it is covered by a goal)`
                : `${u.label}'s share went from ${money(u.from)} to ${money(u.to)}`
            ),
          ]
          return parts.join('; ')
        },
      }
    )
  }
}

/**
 * Linked projects: every transaction added to the project later joins the plan
 * (unless it's in another plan, or the owner removed it from this one), and a
 * charge that joined *because of* the project leaves when it leaves the project.
 */
export async function syncLinkedProjectPlans(opts: { projectIds?: number[] } = {}): Promise<void> {
  const linked = await db
    .select({ planId: paymentPlans.id, projectId: paymentPlans.projectId, projectName: projects.name })
    .from(paymentPlans)
    .innerJoin(projects, eq(projects.id, paymentPlans.projectId))
    .where(opts.projectIds ? inArray(paymentPlans.projectId, opts.projectIds) : isNotNull(paymentPlans.projectId))
  for (const l of linked) {
    const [members, items, dismissed] = await Promise.all([
      db
        .select({ txnId: projectTransactions.transactionId })
        .from(projectTransactions)
        .where(
          and(
            eq(projectTransactions.projectId, l.projectId!),
            eq(projectTransactions.dismissed, false),
            eq(projectTransactions.needsReview, false)
          )
        ),
      db
        .select({ id: paymentPlanItems.id, txnId: paymentPlanItems.transactionId, addedVia: paymentPlanItems.addedVia })
        .from(paymentPlanItems)
        .where(eq(paymentPlanItems.planId, l.planId)),
      db
        .select({ txnId: paymentPlanDismissals.transactionId })
        .from(paymentPlanDismissals)
        .where(eq(paymentPlanDismissals.planId, l.planId)),
    ])
    const memberIds = members.map((m) => m.txnId)
    const planItems = items.map((i) => ({ id: i.id, transactionId: i.txnId, addedVia: i.addedVia }))
    const dismissedIds = dismissed.map((d) => d.txnId)
    const facts = await loadTxnFacts(linkedProjectCandidates(memberIds, planItems, dismissedIds))
    const { add, remove } = linkedProjectChanges({ planId: l.planId, memberIds, items: planItems, dismissedIds, facts })
    if (add.length === 0 && remove.length === 0) continue
    await changePlanItems(
      l.planId,
      { add: add.map((a): ItemAdd => ({ ...a, addedVia: 'project' })), remove },
      {
        kind: 'project',
        automatic: true,
        reason: (a) =>
          [
            a.added.length ? `${describeItems(a.added)} ${a.added.length === 1 ? 'was' : 'were'} added to project ${l.projectName}` : '',
            a.removed.length ? `${describeItems(a.removed)} ${a.removed.length === 1 ? 'was' : 'were'} removed from project ${l.projectName}` : '',
          ]
            .filter(Boolean)
            .join(' and '),
      }
    )
  }
}

/**
 * Call right before setting a plan's `project_id`: charges that joined through
 * an earlier link to another project become 'manual' (see `itemsToDetach`), so
 * linking never makes the sweep drop them. Returns how many were detached.
 */
export async function detachForeignProjectItems(planId: number, projectId: number): Promise<number> {
  const [items, members] = await Promise.all([
    db
      .select({ id: paymentPlanItems.id, transactionId: paymentPlanItems.transactionId, addedVia: paymentPlanItems.addedVia })
      .from(paymentPlanItems)
      .where(and(eq(paymentPlanItems.planId, planId), eq(paymentPlanItems.addedVia, 'project'))),
    db
      .select({ txnId: projectTransactions.transactionId })
      .from(projectTransactions)
      .where(
        and(
          eq(projectTransactions.projectId, projectId),
          eq(projectTransactions.dismissed, false),
          eq(projectTransactions.needsReview, false)
        )
      ),
  ])
  const ids = itemsToDetach(items, members.map((m) => m.txnId))
  if (ids.length === 0) return 0
  const rows = await db
    .update(paymentPlanItems)
    .set({ addedVia: 'manual' })
    .where(and(eq(paymentPlanItems.planId, planId), inArray(paymentPlanItems.id, ids), eq(paymentPlanItems.addedVia, 'project')))
    .returning({ id: paymentPlanItems.id })
  return rows.length
}

export type RefundCandidate = {
  transactionId: number
  txnDate: string
  amount: number
  merchantName: string
  /** Why it isn't attached automatically. */
  why: string
}

/** How far after a planned charge a refund from the same merchant still counts. */
const REFUND_WINDOW_DAYS = 365

function addDays(iso: string, days: number): string {
  const d = new Date(`${iso}T00:00:00Z`)
  d.setUTCDate(d.getUTCDate() + days)
  return d.toISOString().slice(0, 10)
}

/**
 * Refunds on planned charges. A refund (negative expense, not in any plan) from a
 * merchant with a charge in a plan, dated on/after that charge, is:
 *  - attached automatically when it can only belong to that plan — one plan has
 *    charges there, the refund fits within them, and the merchant had no other
 *    purchase in between (so it can't be the refund of something else);
 *  - otherwise offered on the plan page as a suggestion to confirm.
 */
export async function findRefundMatches(): Promise<{
  auto: { planId: number; facts: { id: number; amount: number; txnDate: string; merchantName: string } }[]
  suggestions: Map<number, RefundCandidate[]>
}> {
  const suggestions = new Map<number, RefundCandidate[]>()
  const auto: { planId: number; facts: { id: number; amount: number; txnDate: string; merchantName: string } }[] = []
  const planned = await db
    .select({
      planId: paymentPlanItems.planId,
      txnId: transactions.id,
      merchantId: transactions.merchantId,
      amount: transactions.amount,
      txnDate: transactions.txnDate,
    })
    .from(paymentPlanItems)
    .innerJoin(transactions, eq(transactions.id, paymentPlanItems.transactionId))
  if (planned.length === 0) return { auto, suggestions }

  const merchantIds = [...new Set(planned.map((p) => p.merchantId))]
  const earliest = planned.reduce((m, p) => (p.txnDate < m ? p.txnDate : m), planned[0].txnDate)
  const [activity, dismissed] = await Promise.all([
    db
      .select({
        id: transactions.id,
        merchantId: transactions.merchantId,
        merchantName: merchants.name,
        amount: transactions.amount,
        txnDate: transactions.txnDate,
        isPayment: transactions.isPayment,
        externalId: transactions.externalId,
        flow: transactions.flow,
      })
      .from(transactions)
      .innerJoin(merchants, eq(merchants.id, transactions.merchantId))
      .where(
        and(
          inArray(transactions.merchantId, merchantIds),
          eq(transactions.flow, 'expense'),
          eq(transactions.isPayment, false),
          gte(transactions.txnDate, earliest),
          lte(transactions.txnDate, addDays(new Date().toISOString().slice(0, 10), 1))
        )
      ),
    db.select({ planId: paymentPlanDismissals.planId, txnId: paymentPlanDismissals.transactionId }).from(paymentPlanDismissals),
  ])
  const inPlan = new Set(planned.map((p) => p.txnId))
  const dismissedSet = new Set(dismissed.map((d) => `${d.planId}:${d.txnId}`))

  for (const r of activity) {
    const amount = Number(r.amount)
    if (amount >= 0 || inPlan.has(r.id) || r.externalId.startsWith('goal:')) continue
    // Plans with an earlier (or same-day) charge from this merchant, within the window.
    const charges = planned.filter(
      (p) =>
        p.merchantId === r.merchantId &&
        Number(p.amount) > 0 &&
        p.txnDate <= r.txnDate &&
        addDays(p.txnDate, REFUND_WINDOW_DAYS) >= r.txnDate
    )
    const planIds = [...new Set(charges.map((c) => c.planId))].filter((pid) => !dismissedSet.has(`${pid}:${r.id}`))
    if (planIds.length === 0) continue
    const facts = { id: r.id, amount, txnDate: r.txnDate, merchantName: r.merchantName }
    const suggest = (pid: number, why: string) => {
      const list = suggestions.get(pid) ?? []
      list.push({ transactionId: r.id, txnDate: r.txnDate, amount, merchantName: r.merchantName, why })
      suggestions.set(pid, list)
    }
    if (planIds.length > 1) {
      for (const pid of planIds) suggest(pid, 'more than one plan has charges from this merchant')
      continue
    }
    const pid = planIds[0]
    const mine = planned.filter((p) => p.planId === pid && p.merchantId === r.merchantId)
    const capacity = mine.reduce((s, p) => s + Number(p.amount), 0) // refunds already attached are negative
    const firstCharge = mine.filter((p) => Number(p.amount) > 0).reduce((m, p) => (p.txnDate < m ? p.txnDate : m), r.txnDate)
    const otherPurchase = activity.some(
      (o) =>
        o.merchantId === r.merchantId &&
        Number(o.amount) > 0 &&
        !inPlan.has(o.id) &&
        o.txnDate >= firstCharge &&
        o.txnDate <= r.txnDate
    )
    if (-amount > capacity + 0.004) suggest(pid, 'it is bigger than the plan’s charges from this merchant')
    else if (otherPurchase) suggest(pid, 'this merchant had another purchase in between — it may be that one’s refund')
    else auto.push({ planId: pid, facts })
  }
  return { auto, suggestions }
}

/** Attach the unambiguous refunds (see `findRefundMatches`), each with a notice. */
export async function matchPlanRefunds(): Promise<void> {
  const { auto } = await findRefundMatches()
  for (const m of auto) {
    await changePlanItems(
      m.planId,
      { add: [{ transactionId: m.facts.id, movedAmount: m.facts.amount, label: m.facts.merchantName, addedVia: 'refund' }] },
      {
        kind: 'refund',
        automatic: true,
        reason: () => `a ${money(-m.facts.amount)} refund from ${m.facts.merchantName} came in (${m.facts.txnDate})`,
      }
    )
  }
}

/**
 * A split part inherits its parent's plan (a split recategorizes, it doesn't
 * change timing), and the parent's share shrinks by the same amount — so the
 * plan total, and every payment, stays put.
 */
export async function inheritSplitMembership(parentId: number): Promise<void> {
  const [parentItem] = await db
    .select()
    .from(paymentPlanItems)
    .where(eq(paymentPlanItems.transactionId, parentId))
    .limit(1)
  if (!parentItem) return
  const children = await db
    .select({ id: transactions.id })
    .from(transactions)
    .where(eq(transactions.splitParentId, parentId))
  const facts = await loadTxnFacts([parentId, ...children.map((c) => c.id)])
  const parent = facts.get(parentId)
  if (!parent) return
  const add: ItemAdd[] = []
  for (const c of children) {
    const f = facts.get(c.id)
    if (!f || ineligibleReason(f, parentItem.planId)) continue
    if (f.planId === parentItem.planId) continue
    add.push({ transactionId: c.id, movedAmount: computeMoved(f.amount, f.goalPaid), label: f.merchantName, addedVia: 'split' })
  }
  const live = computeMoved(parent.amount, parent.goalPaid)
  const from = Number(parentItem.movedAmount)
  await changePlanItems(
    parentItem.planId,
    {
      add,
      update: toCents(live) !== toCents(from) ? [{ itemId: parentItem.id, from, to: live, label: parentItem.label }] : [],
    },
    {
      kind: 'changed',
      automatic: true,
      silentIfUnchanged: true,
      reason: () => `${parentItem.label} was split`,
    }
  )
}

/**
 * The one entry point the import paths, project changes and page loads call:
 * linked projects → refunds → drift. Never throws (a failed sweep must not
 * break an import or a dashboard render); cheap when there are no plans.
 */
export async function runPaymentPlanSweep(opts: { projectIds?: number[] } = {}): Promise<void> {
  try {
    const [any] = await db.select({ id: paymentPlans.id }).from(paymentPlans).limit(1)
    if (!any) return
    await syncLinkedProjectPlans(opts)
    await matchPlanRefunds()
    await reconcilePlanItems()
  } catch (err) {
    console.error('[payment-plans] sweep failed', err)
  }
}
