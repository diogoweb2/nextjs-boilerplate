'use server'

import { revalidatePath } from 'next/cache'
import { and, asc, desc, eq, gte, ilike, inArray, isNull, like, or, sql } from 'drizzle-orm'
import { db } from '@/db'
import {
  paymentPlans,
  paymentPlanItems,
  paymentPlanEvents,
  paymentPlanDismissals,
  paymentPlanEntries,
  transactions,
  merchants,
  categories,
  goals,
  goalEntries,
  projects,
  projectTransactions,
} from '@/db/schema'
import { requireAuth } from '@/app/lib/auth-guard'
import { isDemoSession } from '@/app/lib/demo'
import { cardholderName } from '@/app/lib/cardholders'
import { loadAllFlows, anchorMonth } from '@/app/lib/analytics'
import { expectedIncome } from '@/app/lib/budget'
import {
  addMonthsYm,
  computeSchedule,
  describeChange,
  isYm,
  median,
  monthLabel,
  money,
  planProjectSpread,
  round2,
  ymIndex,
  type PlanEntry,
  type PlanMode,
  type PlanSchedule,
  type PlanState as ScheduleState,
  type PlanTerms,
  type ScheduleMonth,
  type SuggestionContext,
} from '@/app/lib/payment-plans'
import {
  addToEntry,
  changePlanItems,
  computeMoved,
  currentPlanMonth,
  describeItems,
  detachForeignProjectItems,
  findRefundMatches,
  freezePlan,
  ineligibleReason,
  loadPlanLedger,
  loadPlanState,
  loadTxnFacts,
  recordEvent,
  scheduleOf,
  termsOf,
  touchPlan,
  type ItemAdd,
  type RefundCandidate,
  type TxnFacts,
} from '@/app/lib/payment-plans-store'
import { loadGoalPickerItems, spendFromGoal, undoGoalPayment, type GoalPickerItem } from '@/app/actions/goals'

// ---------------------------------------------------------------------------
// Shared shapes
// ---------------------------------------------------------------------------

export type PlanSummary = {
  id: number
  name: string
  emoji: string
  categoryId: number | null
  categoryName: string
  categoryColor: string
  mode: PlanMode
  /** The terms as set: the fixed amount ('amount') / the fixed end month ('end'). */
  monthlyAmountSetting: number | null
  endMonthSetting: string | null
  startMonth: string
  pausedAfter: string | null
  suggestionNote: string | null
  note: string | null
  projectId: number | null
  projectName: string | null
  itemCount: number
  /** Σ moved amounts — what the plan spreads. */
  principal: number
  /** Σ the charges themselves (before goal coverage). */
  chargesTotal: number
  /** Goal money already covering the plan's charges (stays in the charges' months). */
  coveredByGoals: number
  paidToDate: number
  remaining: number
  regularPayment: number | null
  nextPayment: { month: string; amount: number } | null
  endMonth: string | null
  monthsLeft: number
  /** What the plan counts in the current calendar month. */
  thisMonth: number
  state: ScheduleState
  /** Every month's total (frozen + computed) — the list's mini schedule. */
  strip: { month: string; total: number }[]
  updatedAt: string
}

export type PlanItemView = {
  itemId: number
  transactionId: number | null
  txnDate: string | null
  merchantName: string
  rawDescription: string | null
  amount: number | null
  movedAmount: number
  goalPaid: number
  categoryName: string
  categoryColor: string
  source: string | null
  person: string | null
  addedVia: 'manual' | 'project' | 'refund' | 'split'
}

export type PlanEventView = {
  id: number
  kind: string
  message: string
  automatic: boolean
  notify: boolean
  seen: boolean
  createdAt: string
}

export type PlanCoverage = {
  goalId: number
  goalName: string
  goalEmoji: string
  goalColor: string
  amount: number
  /** Part of it was booked by this plan's "already covered" (undo-able on delete). */
  fromPlan: number
}

export type PlanDetail = PlanSummary & {
  curMonth: string
  /** Exact terms + stored entries, so edit previews match the server to the cent. */
  terms: PlanTerms
  entries: PlanEntry[]
  schedule: ScheduleMonth[]
  items: PlanItemView[]
  events: PlanEventView[]
  coverage: PlanCoverage[]
  refundSuggestions: RefundCandidate[]
  /** Projects the plan can link to. */
  projectOptions: { id: number; name: string; emoji: string; memberCount: number }[]
}

export type PlanPickerItem = { id: number; name: string; emoji: string }

export type PlanNotice = {
  id: number
  planId: number
  planName: string
  planEmoji: string
  message: string
  createdAt: string
}

export type ActionResult<T = undefined> = { ok: true; data?: T; message?: string } | { ok: false; error: string }

const NO_CAT = { name: 'Uncategorized', color: '#94a3b8' }

async function guard(): Promise<string | null> {
  try {
    await requireAuth()
    return null
  } catch (err) {
    return err instanceof Error ? err.message : 'Unauthorized'
  }
}

function revalidatePlans(planId?: number) {
  revalidatePath('/plans')
  if (planId) revalidatePath(`/plans/${planId}`)
  revalidatePath('/')
  revalidatePath('/transactions')
  revalidatePath('/budget')
  revalidatePath('/reports')
  revalidatePath('/report')
  revalidatePath('/accounts')
}

// ---------------------------------------------------------------------------
// Loaders (no requireAuth — demo sessions read synthetic data, never write)
// ---------------------------------------------------------------------------

type PlanBase = {
  plan: typeof paymentPlans.$inferSelect
  catName: string | null
  catColor: string | null
  projectName: string | null
}

async function loadPlanBases(where?: ReturnType<typeof eq>): Promise<PlanBase[]> {
  return db
    .select({
      plan: paymentPlans,
      catName: categories.name,
      catColor: categories.color,
      projectName: projects.name,
    })
    .from(paymentPlans)
    .leftJoin(categories, eq(categories.id, paymentPlans.categoryId))
    .leftJoin(projects, eq(projects.id, paymentPlans.projectId))
    .where(where)
    .orderBy(desc(paymentPlans.createdAt))
}

function summarize(
  b: PlanBase,
  schedule: PlanSchedule,
  extra: { itemCount: number; chargesTotal: number; coveredByGoals: number; curMonth: string }
): PlanSummary {
  const p = b.plan
  return {
    id: p.id,
    name: p.name,
    emoji: p.emoji,
    categoryId: p.categoryId,
    categoryName: b.catName ?? NO_CAT.name,
    categoryColor: b.catColor ?? NO_CAT.color,
    mode: p.mode,
    monthlyAmountSetting: p.monthlyAmount != null ? Number(p.monthlyAmount) : null,
    endMonthSetting: p.endMonth,
    startMonth: p.startMonth,
    pausedAfter: p.pausedAfter,
    suggestionNote: p.suggestionNote,
    note: p.note,
    projectId: p.projectId,
    projectName: b.projectName,
    itemCount: extra.itemCount,
    principal: schedule.principal,
    chargesTotal: extra.chargesTotal,
    coveredByGoals: extra.coveredByGoals,
    paidToDate: schedule.paidToDate,
    remaining: schedule.remaining,
    regularPayment: schedule.regularPayment,
    nextPayment: schedule.nextPayment,
    endMonth: schedule.endMonth,
    monthsLeft: schedule.monthsLeft,
    thisMonth: schedule.months.find((m) => m.month === extra.curMonth)?.total ?? 0,
    state: schedule.state,
    strip: schedule.months.map((m) => ({ month: m.month, total: m.total })),
    updatedAt: p.updatedAt.toISOString(),
  }
}

/** Every plan with its live schedule summary (the /plans list + dashboard strip). */
export async function loadPaymentPlans(): Promise<{ plans: PlanSummary[]; curMonth: string }> {
  if (await isDemoSession()) {
    const d = await import('@/app/lib/demo-data')
    return d.demoPaymentPlans()
  }
  const curMonth = currentPlanMonth()
  const bases = await loadPlanBases()
  if (bases.length === 0) return { plans: [], curMonth }
  const ids = bases.map((b) => b.plan.id)
  const [items, entries] = await Promise.all([
    db
      .select({
        planId: paymentPlanItems.planId,
        txnId: paymentPlanItems.transactionId,
        moved: paymentPlanItems.movedAmount,
        amount: transactions.amount,
      })
      .from(paymentPlanItems)
      .leftJoin(transactions, eq(transactions.id, paymentPlanItems.transactionId))
      .where(inArray(paymentPlanItems.planId, ids)),
    db.select().from(paymentPlanEntries).where(inArray(paymentPlanEntries.planId, ids)),
  ])
  const plans = bases.map((b) => {
    const mine = items.filter((i) => i.planId === b.plan.id)
    const principal = round2(mine.reduce((s, i) => s + Number(i.moved), 0))
    const chargesTotal = round2(mine.reduce((s, i) => s + Number(i.amount ?? i.moved), 0))
    const planEntries: PlanEntry[] = entries
      .filter((e) => e.planId === b.plan.id)
      .map((e) => ({ month: e.month, kind: e.kind, amount: Number(e.amount) }))
    const schedule = computeSchedule(principal, termsOf(b.plan), planEntries, curMonth, { hasItems: mine.length > 0 })
    return summarize(b, schedule, {
      itemCount: mine.length,
      chargesTotal,
      coveredByGoals: round2(Math.max(0, chargesTotal - principal)),
      curMonth,
    })
  })
  return { plans, curMonth }
}

/** One plan with its charges, month-by-month schedule, history and suggestions. */
export async function loadPaymentPlanDetail(id: number): Promise<PlanDetail | null> {
  if (await isDemoSession()) {
    const d = await import('@/app/lib/demo-data')
    return d.demoPaymentPlanDetail(id)
  }
  const [base] = await loadPlanBases(eq(paymentPlans.id, id))
  if (!base) return null
  const curMonth = currentPlanMonth()
  const state = await loadPlanState(id)
  if (!state) return null

  const txnIds = state.items.map((i) => i.transactionId).filter((t): t is number => t != null)
  const [txnRows, catRows, coverageRows, events, refundMatches, projectRows] = await Promise.all([
    txnIds.length
      ? db
          .select({
            id: transactions.id,
            txnDate: transactions.txnDate,
            rawDescription: transactions.rawDescription,
            amount: transactions.amount,
            source: transactions.source,
            cardLast4: transactions.cardLast4,
            txnCategoryId: transactions.categoryId,
            merchantName: merchants.name,
            merchantCategoryId: merchants.categoryId,
          })
          .from(transactions)
          .innerJoin(merchants, eq(merchants.id, transactions.merchantId))
          .where(inArray(transactions.id, txnIds))
      : Promise.resolve([]),
    db.select({ id: categories.id, name: categories.name, color: categories.color }).from(categories),
    txnIds.length
      ? db
          .select({
            txnId: goalEntries.spentOnTransactionId,
            amount: goalEntries.amount,
            note: goalEntries.note,
            goalId: goals.id,
            goalName: goals.name,
            goalEmoji: goals.emoji,
            goalColor: goals.color,
          })
          .from(goalEntries)
          .innerJoin(goals, eq(goals.id, goalEntries.goalId))
          .where(inArray(goalEntries.spentOnTransactionId, txnIds))
      : Promise.resolve([]),
    db
      .select()
      .from(paymentPlanEvents)
      .where(eq(paymentPlanEvents.planId, id))
      .orderBy(desc(paymentPlanEvents.createdAt), desc(paymentPlanEvents.id))
      .limit(100),
    findRefundMatches(),
    db
      .select({
        id: projects.id,
        name: projects.name,
        emoji: projects.emoji,
        memberCount: sql<number>`count(${projectTransactions.id}) filter (where ${projectTransactions.dismissed} = false and ${projectTransactions.needsReview} = false)`,
      })
      .from(projects)
      .leftJoin(projectTransactions, eq(projectTransactions.projectId, projects.id))
      .where(eq(projects.archived, false))
      .groupBy(projects.id)
      .orderBy(projects.sortOrder, projects.id),
  ])
  const catMap = new Map(catRows.map((c) => [c.id, c]))
  const txnMap = new Map(txnRows.map((t) => [t.id, t]))
  const paidByTxn = new Map<number, number>()
  const coverage = new Map<number, PlanCoverage>()
  for (const r of coverageRows) {
    if (r.txnId == null) continue
    const amt = Math.abs(Number(r.amount))
    paidByTxn.set(r.txnId, round2((paidByTxn.get(r.txnId) ?? 0) + amt))
    const cur = coverage.get(r.goalId) ?? {
      goalId: r.goalId,
      goalName: r.goalName,
      goalEmoji: r.goalEmoji,
      goalColor: r.goalColor,
      amount: 0,
      fromPlan: 0,
    }
    cur.amount = round2(cur.amount + amt)
    if (r.note?.startsWith(coverageNotePrefix(id))) cur.fromPlan = round2(cur.fromPlan + amt)
    coverage.set(r.goalId, cur)
  }

  const items: PlanItemView[] = state.items
    .map((i) => {
      const t = i.transactionId != null ? txnMap.get(i.transactionId) : undefined
      const catId = t ? (t.txnCategoryId ?? t.merchantCategoryId) : null
      const cat = catId != null ? catMap.get(catId) : undefined
      return {
        itemId: i.id,
        transactionId: i.transactionId,
        txnDate: t?.txnDate ?? null,
        merchantName: t?.merchantName ?? i.label,
        rawDescription: t?.rawDescription ?? null,
        amount: t ? Number(t.amount) : null,
        movedAmount: Number(i.movedAmount),
        goalPaid: i.transactionId != null ? (paidByTxn.get(i.transactionId) ?? 0) : 0,
        categoryName: cat?.name ?? NO_CAT.name,
        categoryColor: cat?.color ?? NO_CAT.color,
        source: t?.source ?? null,
        person: t ? cardholderName(t.cardLast4) : null,
        addedVia: i.addedVia,
      }
    })
    .sort((a, b) => (a.txnDate ?? '').localeCompare(b.txnDate ?? ''))

  const schedule = scheduleOf(state, curMonth)
  const chargesTotal = round2(items.reduce((s, i) => s + (i.amount ?? i.movedAmount), 0))
  const summary = summarize(base, schedule, {
    itemCount: items.length,
    chargesTotal,
    coveredByGoals: round2(Math.max(0, chargesTotal - schedule.principal)),
    curMonth,
  })
  return {
    ...summary,
    curMonth,
    terms: termsOf(state.plan),
    entries: state.entries,
    schedule: schedule.months,
    items,
    events: events.map((e) => ({
      id: e.id,
      kind: e.kind,
      message: e.message,
      automatic: e.automatic,
      notify: e.notify,
      seen: e.seenAt != null,
      createdAt: e.createdAt.toISOString(),
    })),
    coverage: [...coverage.values()].sort((a, b) => b.amount - a.amount),
    refundSuggestions: refundMatches.suggestions.get(id) ?? [],
    projectOptions: projectRows.map((p) => ({ ...p, memberCount: Number(p.memberCount) })),
  }
}

/** txnId → its plan, for the Activity "In plan" badge. */
export async function loadPlanMemberships(): Promise<Record<number, PlanPickerItem>> {
  if (await isDemoSession()) {
    const d = await import('@/app/lib/demo-data')
    return d.demoPlanMemberships()
  }
  const rows = await db
    .select({ txnId: paymentPlanItems.transactionId, id: paymentPlans.id, name: paymentPlans.name, emoji: paymentPlans.emoji })
    .from(paymentPlanItems)
    .innerJoin(paymentPlans, eq(paymentPlans.id, paymentPlanItems.planId))
  const out: Record<number, PlanPickerItem> = {}
  for (const r of rows) if (r.txnId != null) out[r.txnId] = { id: r.id, name: r.name, emoji: r.emoji }
  return out
}

/** Automatic payment changes the owner hasn't acknowledged yet (dashboard banner). */
export async function loadPlanNotices(): Promise<PlanNotice[]> {
  if (await isDemoSession()) return []
  const since = new Date(Date.now() - 45 * 864e5)
  const rows = await db
    .select({
      id: paymentPlanEvents.id,
      planId: paymentPlanEvents.planId,
      message: paymentPlanEvents.message,
      createdAt: paymentPlanEvents.createdAt,
      planName: paymentPlans.name,
      planEmoji: paymentPlans.emoji,
    })
    .from(paymentPlanEvents)
    .innerJoin(paymentPlans, eq(paymentPlans.id, paymentPlanEvents.planId))
    .where(
      and(
        eq(paymentPlanEvents.notify, true),
        isNull(paymentPlanEvents.seenAt),
        gte(paymentPlanEvents.createdAt, since)
      )
    )
    .orderBy(desc(paymentPlanEvents.createdAt))
    .limit(10)
  return rows.map((r) => ({ ...r, createdAt: r.createdAt.toISOString() }))
}

export type DialogTxn = {
  id: number
  txnDate: string
  merchantName: string
  amount: number
  goalPaid: number
  /** What the plan would spread (charge − goal coverage; refunds negative). */
  moved: number
  categoryId: number | null
  categoryName: string
  categoryColor: string
  /** null = can join; otherwise why not. */
  blocked: string | null
  planId: number | null
  planName: string | null
}

export type PlanDialogContext = {
  curMonth: string
  defaultStartMonth: string
  txns: DialogTxn[]
  plans: PlanSummary[]
  /** Each plan's exact state, so the dialog previews "add to this plan" the way
   *  the server will compute it (frozen months included). */
  planStates: { id: number; principal: number; terms: PlanTerms; entries: PlanEntry[]; itemCount: number }[]
  goals: GoalPickerItem[]
  categories: { id: number; name: string; color: string }[]
  defaultCategoryId: number | null
  suggestion: SuggestionContext
}

/**
 * Everything the "Move to payment plan" dialog needs for the selected rows:
 * which can join (and why not), goal coverage already on them, the existing
 * plans, goals with money, expense categories, and the inputs of the app's
 * suggestion — computed with the selected charges left out, so the trip being
 * planned doesn't inflate "a typical month".
 */
export async function loadPlanDialogContext(txnIds: number[]): Promise<PlanDialogContext> {
  if (await isDemoSession()) return emptyDialogContext()
  return buildPlanDialogContext([...new Set(txnIds)].filter((n) => Number.isInteger(n) && n > 0).slice(0, 500))
}

/**
 * The same context for "Spread this trip over months" on a project page: every
 * member of the project (no cap — the owner unticks what stays out, and the
 * server dismisses exactly the unticked ones). The suggestion leaves the whole
 * project out of "a typical month", since the trip is what's atypical.
 */
export async function loadProjectPlanDialogContext(projectId: number): Promise<PlanDialogContext> {
  if (await isDemoSession()) return emptyDialogContext()
  return buildPlanDialogContext(await loadProjectMemberIds(projectId))
}

function emptyDialogContext(): PlanDialogContext {
  const curMonth = currentPlanMonth()
  return {
    curMonth,
    defaultStartMonth: addMonthsYm(curMonth, 1),
    txns: [],
    plans: [],
    planStates: [],
    goals: [],
    categories: [],
    defaultCategoryId: null,
    suggestion: { expectedIncome: 0, typicalSpend: 0, monthsSampled: 0, otherPlansMonthly: 0 },
  }
}

/** A project's confirmed members (not dismissed, not waiting for review) — what its total counts. */
async function loadProjectMemberIds(projectId: number): Promise<number[]> {
  if (!Number.isInteger(projectId) || projectId <= 0) return []
  const rows = await db
    .select({ txnId: projectTransactions.transactionId })
    .from(projectTransactions)
    .where(
      and(
        eq(projectTransactions.projectId, projectId),
        eq(projectTransactions.dismissed, false),
        eq(projectTransactions.needsReview, false)
      )
    )
  return rows.map((r) => r.txnId)
}

async function buildPlanDialogContext(ids: number[]): Promise<PlanDialogContext> {
  const curMonth = currentPlanMonth()
  const defaultStartMonth = addMonthsYm(curMonth, 1)
  const [facts, { plans }, goalItems, catRows, flows, ledger] = await Promise.all([
    loadTxnFacts(ids),
    loadPaymentPlans(),
    loadGoalPickerItems(),
    db
      .select({ id: categories.id, name: categories.name, color: categories.color, kind: categories.kind })
      .from(categories)
      .orderBy(categories.name),
    loadAllFlows(),
    loadPlanLedger(),
  ])
  const planName = new Map(plans.map((p) => [p.id, p.name]))
  const catById = new Map(catRows.map((c) => [c.id, c]))
  const txns: DialogTxn[] = ids
    .map((id) => facts.get(id))
    .filter((f): f is NonNullable<typeof f> => !!f)
    .map((f) => ({
      id: f.id,
      txnDate: f.txnDate,
      merchantName: f.merchantName,
      amount: f.amount,
      goalPaid: f.goalPaid,
      moved: computeMoved(f.amount, f.goalPaid),
      categoryId: f.categoryId,
      categoryName: (f.categoryId != null ? catById.get(f.categoryId)?.name : null) ?? NO_CAT.name,
      categoryColor: (f.categoryId != null ? catById.get(f.categoryId)?.color : null) ?? NO_CAT.color,
      blocked: ineligibleReason(f, null),
      planId: f.planId,
      planName: f.planId != null ? (planName.get(f.planId) ?? null) : null,
    }))
    .sort((a, b) => a.txnDate.localeCompare(b.txnDate))

  // Default category = where most of the money is.
  const byCat = new Map<number, number>()
  for (const t of txns) {
    if (t.blocked && t.planId == null) continue
    if (t.categoryId != null && t.amount > 0) byCat.set(t.categoryId, (byCat.get(t.categoryId) ?? 0) + t.amount)
  }
  const defaultCategoryId = [...byCat.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? null

  // Suggestion inputs: median spend over the last 6 complete months, selected
  // charges excluded; the budget's own expected income I; other plans' load.
  const selected = new Set(ids)
  const anchor = anchorMonth(flows)
  let typicalSpend = 0
  let monthsSampled = 0
  let income = 0
  if (anchor) {
    const spendByMonth = new Map<string, number>()
    const window = Array.from({ length: 6 }, (_, i) => addMonthsYm(anchor, -(i + 1)))
    for (const ym of window) spendByMonth.set(ym, 0)
    const seen = new Set<string>()
    for (const t of flows) {
      const ym = t.txnDate.slice(0, 7)
      if (!spendByMonth.has(ym)) continue
      seen.add(ym)
      if (t.flow !== 'expense' || selected.has(t.id)) continue
      spendByMonth.set(ym, spendByMonth.get(ym)! + t.amount)
    }
    const sample = window.filter((ym) => seen.has(ym)).map((ym) => spendByMonth.get(ym)!)
    typicalSpend = round2(median(sample))
    monthsSampled = sample.length
    income = expectedIncome(flows, anchor)
  }
  let otherLoad = 0
  for (const lp of ledger.plans) {
    const s = computeSchedule(lp.principal, lp.terms, lp.entries, curMonth, { hasItems: lp.itemCount > 0 })
    for (const m of s.months) {
      const d = ymIndex(m.month) - ymIndex(curMonth)
      if (d >= 1 && d <= 12) otherLoad += m.total
    }
  }

  return {
    curMonth,
    defaultStartMonth,
    txns,
    plans,
    planStates: ledger.plans.map((lp) => ({
      id: lp.id,
      principal: lp.principal,
      terms: lp.terms,
      entries: lp.entries,
      itemCount: lp.itemCount,
    })),
    goals: goalItems.filter((g) => g.value > 0),
    categories: catRows.filter((c) => c.kind === 'expense').map(({ id, name, color }) => ({ id, name, color })),
    defaultCategoryId,
    suggestion: {
      expectedIncome: income,
      typicalSpend,
      monthsSampled,
      otherPlansMonthly: round2(otherLoad / 12),
    },
  }
}

export type PlanSearchHit = {
  id: number
  txnDate: string
  merchantName: string
  amount: number
  categoryName: string
  categoryColor: string
  source: string
  /** 'this' = already in this plan, 'other' = in another plan (can't join), null = free. */
  inPlan: 'this' | 'other' | null
  blocked: string | null
}

/** "Add a charge" search on the plan page: last 2 years, merchant/description/note/amount. */
export async function searchPlanTransactions(planId: number, query: string): Promise<PlanSearchHit[]> {
  if (await isDemoSession()) return []
  const q = query.trim().slice(0, 80)
  if (q.length < 2) return []
  const from = new Date()
  from.setFullYear(from.getFullYear() - 2)
  const pattern = `%${q.replace(/[\\%_]/g, (m) => `\\${m}`)}%`
  const asAmount = Number(q.replace(/[$,\s]/g, ''))
  const amount = Number.isFinite(asAmount) && asAmount !== 0 ? Math.abs(asAmount) : null
  const rows = await db
    .select({
      id: transactions.id,
      txnDate: transactions.txnDate,
      amount: transactions.amount,
      source: transactions.source,
      flow: transactions.flow,
      isPayment: transactions.isPayment,
      externalId: transactions.externalId,
      merchantName: merchants.name,
      txnCategoryId: transactions.categoryId,
      merchantCategoryId: merchants.categoryId,
    })
    .from(transactions)
    .innerJoin(merchants, eq(merchants.id, transactions.merchantId))
    .where(
      and(
        gte(transactions.txnDate, from.toISOString().slice(0, 10)),
        eq(transactions.isPayment, false),
        eq(transactions.flow, 'expense'),
        sql`${transactions.externalId} not like 'goal:%'`,
        or(
          ilike(merchants.name, pattern),
          ilike(transactions.rawDescription, pattern),
          ilike(transactions.note, pattern),
          ...(amount != null ? [sql`abs(${transactions.amount}) = ${amount.toFixed(2)}::numeric`] : [])
        )
      )
    )
    .orderBy(desc(transactions.txnDate))
    .limit(25)
  const [cats, inPlans] = await Promise.all([
    db.select({ id: categories.id, name: categories.name, color: categories.color }).from(categories),
    rows.length
      ? db
          .select({ txnId: paymentPlanItems.transactionId, planId: paymentPlanItems.planId })
          .from(paymentPlanItems)
          .where(inArray(paymentPlanItems.transactionId, rows.map((r) => r.id)))
      : Promise.resolve([]),
  ])
  const catMap = new Map(cats.map((c) => [c.id, c]))
  const planOf = new Map(inPlans.map((r) => [r.txnId!, r.planId]))
  return rows.map((r) => {
    const cat = catMap.get(r.txnCategoryId ?? r.merchantCategoryId ?? -1)
    const pid = planOf.get(r.id)
    return {
      id: r.id,
      txnDate: r.txnDate,
      merchantName: r.merchantName,
      amount: Number(r.amount),
      categoryName: cat?.name ?? NO_CAT.name,
      categoryColor: cat?.color ?? NO_CAT.color,
      source: r.source,
      inPlan: pid == null ? null : pid === planId ? 'this' : 'other',
      blocked: Number(r.amount) === 0 ? 'a $0 row' : null,
    }
  })
}

// ---------------------------------------------------------------------------
// Validation helpers
// ---------------------------------------------------------------------------

function cleanName(name: unknown): string | null {
  if (typeof name !== 'string') return null
  const n = name.trim().replace(/\s+/g, ' ').slice(0, 80)
  return n.length ? n : null
}

function validTerms(
  mode: unknown,
  monthlyAmount: unknown,
  endMonth: unknown,
  startMonth: string,
  firstOpenMonth: string
): { terms: Pick<PlanTerms, 'mode' | 'monthlyAmount' | 'endMonth'> } | { error: string } {
  if (mode === 'amount') {
    const a = Number(monthlyAmount)
    if (!Number.isFinite(a) || a < 1) return { error: 'Enter a monthly amount of at least $1.' }
    if (a > 1_000_000) return { error: 'That monthly amount is too large.' }
    return { terms: { mode: 'amount', monthlyAmount: round2(a), endMonth: null } }
  }
  if (mode === 'end') {
    if (!isYm(endMonth)) return { error: 'Pick the month to finish by.' }
    if (endMonth < startMonth) return { error: 'The finish month can’t be before the start month.' }
    if (endMonth < firstOpenMonth)
      return { error: `The finish month must be ${monthLabel(firstOpenMonth)} or later — earlier months are already counted.` }
    if (ymIndex(endMonth) - ymIndex(startMonth) > 120) return { error: 'Plans can run 10 years at most.' }
    return { terms: { mode: 'end', monthlyAmount: null, endMonth } }
  }
  return { error: 'Choose how to pay.' }
}

type CoverFacts = { id: number; amount: number; goalPaid: number; txnDate: string; merchantName: string; categoryId: number | null }

/** The note every goal payment booked by plan `planId` carries — how delete finds them. */
function coverageNote(planId: number, planName: string, merchant: string): string {
  return `Payment plan #${planId} · ${planName} — ${merchant}`.slice(0, 200)
}
function coverageNotePrefix(planId: number): string {
  return `Payment plan #${planId} · `
}

/** What `coverWithGoal` can cover: capped by the goal and by what the charges still owe. */
async function coverableAmount(goalId: number, amount: number, facts: CoverFacts[]): Promise<number> {
  const goal = (await loadGoalPickerItems()).find((g) => g.id === goalId)
  if (!goal || goal.value <= 0) return 0
  const owed = facts.reduce((s, f) => s + (f.amount > 0 ? Math.max(0, f.amount - f.goalPaid) : 0), 0)
  return round2(Math.max(0, Math.min(amount, goal.value, owed)))
}

/** Undo every goal payment plan `planId` booked (gives that money back to the goal). */
async function undoPlanCoverage(planId: number, txnIds: number[]): Promise<void> {
  if (txnIds.length === 0) return
  const rows = await db
    .select({ id: goalEntries.id, txnId: goalEntries.spentOnTransactionId })
    .from(goalEntries)
    .where(and(inArray(goalEntries.spentOnTransactionId, txnIds), like(goalEntries.note, `${coverageNotePrefix(planId)}%`)))
  for (const r of rows) if (r.txnId != null) await undoGoalPayment(r.txnId, r.id)
}

/**
 * Cover part of the charges with goal money — the existing "Pay with goal"
 * ledger move (negative contribution + offsetting Goal Spend income dated on the
 * charge), applied to the largest charges first and filed under each charge's
 * category so that part nets out in its own month. Returns what was covered.
 */
async function coverWithGoal(
  planId: number,
  planName: string,
  goalId: number,
  amount: number,
  facts: CoverFacts[]
): Promise<number> {
  let left = await coverableAmount(goalId, amount, facts)
  let covered = 0
  const charges = facts.filter((f) => f.amount > 0).sort((a, b) => b.amount - a.amount)
  for (const f of charges) {
    if (left <= 0.004) break
    const unpaid = round2(f.amount - f.goalPaid)
    const share = round2(Math.min(left, unpaid))
    if (share <= 0) continue
    await spendFromGoal({
      goalId,
      amount: share,
      occurredAt: f.txnDate,
      categoryId: f.categoryId,
      note: coverageNote(planId, planName, f.merchantName),
      asIncome: true,
      spentOnTransactionId: f.id,
    })
    left = round2(left - share)
    covered = round2(covered + share)
  }
  return covered
}

// ---------------------------------------------------------------------------
// Mutations (all behind requireAuth)
// ---------------------------------------------------------------------------

export type CreatePlanInput = {
  name: string
  emoji?: string
  categoryId: number | null
  mode: PlanMode
  monthlyAmount?: number | null
  endMonth?: string | null
  startMonth: string
  suggestionNote?: string | null
  transactionIds: number[]
  covered?: { goalId: number; amount: number } | null
}

/** A new plan's own fields, checked — everything but its charges. */
type PlanFields = {
  name: string
  emoji: string
  categoryId: number | null
  terms: Pick<PlanTerms, 'mode' | 'monthlyAmount' | 'endMonth'>
  startMonth: string
  suggestionNote: string | null
  cur: string
}

async function checkPlanFields(input: Omit<CreatePlanInput, 'transactionIds'>): Promise<PlanFields | { error: string }> {
  const name = cleanName(input.name)
  if (!name) return { error: 'Give the plan a name.' }
  const cur = currentPlanMonth()
  if (!isYm(input.startMonth)) return { error: 'Pick a start month.' }
  if (input.startMonth < cur)
    return { error: `Payments can start in ${monthLabel(cur)} at the earliest — earlier months are already closed.` }
  const t = validTerms(input.mode, input.monthlyAmount, input.endMonth, input.startMonth, input.startMonth)
  if ('error' in t) return { error: t.error }
  let categoryId: number | null = null
  if (input.categoryId != null) {
    const [c] = await db.select({ id: categories.id }).from(categories).where(eq(categories.id, input.categoryId)).limit(1)
    categoryId = c?.id ?? null
  }
  return {
    name,
    emoji: input.emoji?.trim().slice(0, 8) || '💳',
    categoryId,
    terms: t.terms,
    startMonth: input.startMonth,
    suggestionNote: input.suggestionNote?.trim().slice(0, 400) || null,
    cur,
  }
}

type InsertedPlan = {
  planId: number
  count: number
  chargesTotal: number
  spread: number
  covered: number
  goalName: string | null
  /** "$5,000 spread as $500/mo from Jan 2027 to Oct 2027 (10 months)". */
  termsText: string
}

/** Biggest first, so "Air Canada and 41 more" names the charge that matters. */
function biggestFirst(facts: TxnFacts[]): TxnFacts[] {
  return [...facts].sort((a, b) => b.amount - a.amount || a.id - b.id)
}

/**
 * Create a plan holding `eligible` (charges already checked to be able to
 * join): goal coverage first — once the plan exists, so its goal payments carry
 * the plan id — then the items. The plan is created UNLINKED: a caller that
 * links a project does so only after writing its dismissals, so a sweep running
 * in between can't pull the unticked members in.
 */
async function insertPlan(
  f: PlanFields,
  eligible: TxnFacts[],
  cover: { goalId: number; amount: number } | null | undefined,
  addedVia: 'manual' | 'project'
): Promise<{ error: string } | InsertedPlan> {
  if (eligible.length === 0) return { error: 'None of the selected rows can go in a plan.' }
  if (eligible.reduce((s, x) => s + x.amount, 0) <= 0)
    return { error: 'The selected rows add up to $0 or less — nothing to spread.' }

  // Check the spread before touching anything: goal coverage can't leave $0.
  const wantCover = cover && cover.amount > 0 ? cover : null
  const expectedCover = wantCover ? await coverableAmount(wantCover.goalId, wantCover.amount, eligible) : 0
  const movedBefore = round2(eligible.reduce((s, x) => s + computeMoved(x.amount, x.goalPaid), 0))
  if (round2(movedBefore - expectedCover) <= 0) {
    return { error: 'After the goal coverage there is nothing left to spread — the goal paid for all of it.' }
  }

  const [plan] = await db
    .insert(paymentPlans)
    .values({
      name: f.name,
      emoji: f.emoji,
      categoryId: f.categoryId,
      mode: f.terms.mode,
      monthlyAmount: f.terms.monthlyAmount != null ? f.terms.monthlyAmount.toFixed(2) : null,
      endMonth: f.terms.endMonth,
      startMonth: f.startMonth,
      suggestionNote: f.suggestionNote,
    })
    .returning({ id: paymentPlans.id })

  // Coverage after the plan exists, so its goal payments carry the plan id.
  let facts = new Map(eligible.map((x) => [x.id, x]))
  let covered = 0
  if (wantCover && expectedCover > 0) {
    covered = await coverWithGoal(plan.id, f.name, wantCover.goalId, wantCover.amount, eligible)
    facts = await loadTxnFacts(eligible.map((x) => x.id))
  }
  const inserted = await db
    .insert(paymentPlanItems)
    .values(
      biggestFirst(eligible).map((e) => {
        const x = facts.get(e.id) ?? e
        return {
          planId: plan.id,
          transactionId: x.id,
          movedAmount: computeMoved(x.amount, x.goalPaid).toFixed(2),
          label: x.merchantName.slice(0, 120),
          addedVia,
        }
      })
    )
    .onConflictDoNothing()
    .returning({ moved: paymentPlanItems.movedAmount })
  if (inserted.length === 0) {
    await db.delete(paymentPlans).where(eq(paymentPlans.id, plan.id))
    await undoPlanCoverage(plan.id, eligible.map((x) => x.id))
    return { error: 'Those charges were just added to another plan.' }
  }

  const spread = round2(inserted.reduce((s, r) => s + Number(r.moved), 0))
  const schedule = computeSchedule(spread, { ...f.terms, startMonth: f.startMonth, pausedAfter: null }, [], f.cur, {
    hasItems: true,
  })
  const goalName =
    covered > 0 && wantCover ? ((await loadGoalPickerItems()).find((g) => g.id === wantCover.goalId)?.name ?? null) : null
  return {
    planId: plan.id,
    count: inserted.length,
    chargesTotal: round2(eligible.reduce((s, x) => s + x.amount, 0)),
    spread,
    covered,
    goalName,
    termsText:
      schedule.months.length === 0
        ? 'nothing left to spread'
        : `${money(spread)} spread as ${money(schedule.regularPayment ?? 0)}/mo from ${monthLabel(schedule.months[0].month)} to ${monthLabel(schedule.endMonth ?? schedule.months[0].month)} (${schedule.months.length} month${schedule.months.length === 1 ? '' : 's'})`,
  }
}

function createdMessage(r: InsertedPlan, projectName?: string): string {
  return (
    `Created${projectName ? ` from project ${projectName}` : ''} with ${r.count} charge${r.count === 1 ? '' : 's'} (${money(r.chargesTotal)})` +
    (r.covered > 0 ? `, ${money(r.covered)} covered by ${r.goalName ?? 'a goal'}` : '') +
    ` — ${r.termsText}.`
  )
}

export async function createPaymentPlan(input: CreatePlanInput): Promise<ActionResult<{ id: number }>> {
  const denied = await guard()
  if (denied) return { ok: false, error: denied }
  const f = await checkPlanFields(input)
  if ('error' in f) return { ok: false, error: f.error }
  const facts = await loadTxnFacts(input.transactionIds)
  const eligible = [...facts.values()].filter((x) => !ineligibleReason(x, null))
  const res = await insertPlan(f, eligible, input.covered, 'manual')
  if ('error' in res) return { ok: false, error: res.error }
  await recordEvent(res.planId, { kind: 'created', message: createdMessage(res) })
  revalidatePlans(res.planId)
  return { ok: true, data: { id: res.planId } }
}

async function loadProjectRow(projectId: number): Promise<{ id: number; name: string } | null> {
  if (!Number.isInteger(projectId) || projectId <= 0) return null
  const [p] = await db.select({ id: projects.id, name: projects.name }).from(projects).where(eq(projects.id, projectId)).limit(1)
  return p ?? null
}

/** "Not part of this plan": the members the owner unticked never join through the link. */
async function dismissFromPlan(planId: number, txnIds: number[]): Promise<void> {
  if (txnIds.length === 0) return
  await db
    .insert(paymentPlanDismissals)
    .values(txnIds.map((transactionId) => ({ planId, transactionId })))
    .onConflictDoNothing()
}

/** Link the project — always AFTER `dismissFromPlan`, so a concurrent sweep can't add the unticked members. */
async function linkProjectToPlan(planId: number, project: { id: number; name: string }, leftOut: number): Promise<void> {
  await detachForeignProjectItems(planId, project.id)
  await db.update(paymentPlans).set({ projectId: project.id, updatedAt: new Date() }).where(eq(paymentPlans.id, planId))
  const one = leftOut === 1
  await recordEvent(planId, {
    kind: 'linked',
    message:
      `Linked to project ${project.name} — anything added to it from now on joins this plan automatically.` +
      (leftOut > 0
        ? ` The ${leftOut} charge${one ? '' : 's'} left out stay${one ? 's' : ''} in ${one ? 'its' : 'their'} month${one ? '' : 's'}.`
        : ''),
  })
}

export type ProjectPlanInput = Omit<CreatePlanInput, 'transactionIds'> & {
  projectId: number
  /** Members the owner unticked: they stay in their months and never join (dismissed). */
  excludeTransactionIds: number[]
}

/**
 * "Spread this trip over months" (project page, §29): a new plan holding every
 * eligible member of the project except the ones the owner unticked, linked to
 * the project so later additions join it by themselves. Unticked members are
 * remembered as "not part of this plan" so the link never pulls them in;
 * members in another plan (or that can't join at all) are left alone.
 */
export async function createProjectPaymentPlan(input: ProjectPlanInput): Promise<ActionResult<{ id: number }>> {
  const denied = await guard()
  if (denied) return { ok: false, error: denied }
  const f = await checkPlanFields(input)
  if ('error' in f) return { ok: false, error: f.error }
  const project = await loadProjectRow(input.projectId)
  if (!project) return { ok: false, error: 'That project no longer exists.' }
  const members = await loadTxnFacts(await loadProjectMemberIds(project.id))
  const pick = planProjectSpread([...members.values()], input.excludeTransactionIds ?? [], null)
  if (pick.join.length === 0) return { ok: false, error: 'Tick at least one charge to spread.' }
  const res = await insertPlan(f, pick.join, input.covered, 'project')
  if ('error' in res) return { ok: false, error: res.error }
  await recordEvent(res.planId, { kind: 'created', message: createdMessage(res, project.name) })
  await dismissFromPlan(res.planId, pick.dismiss)
  await linkProjectToPlan(res.planId, project, pick.dismiss.length)
  revalidatePlans(res.planId)
  revalidatePath(`/projects/${project.id}`)
  return { ok: true, data: { id: res.planId } }
}

export async function addToPaymentPlan(
  planId: number,
  transactionIds: number[],
  covered?: { goalId: number; amount: number } | null
): Promise<ActionResult> {
  const denied = await guard()
  if (denied) return { ok: false, error: denied }
  const [plan] = await db.select({ id: paymentPlans.id, name: paymentPlans.name }).from(paymentPlans).where(eq(paymentPlans.id, planId)).limit(1)
  if (!plan) return { ok: false, error: 'That plan no longer exists.' }
  let facts = await loadTxnFacts(transactionIds)
  const eligible = [...facts.values()].filter((f) => !ineligibleReason(f, planId) && f.planId == null)
  if (eligible.length === 0) return { ok: false, error: 'None of the selected rows can be added (already in a plan, or not a charge).' }
  if (covered && covered.amount > 0) {
    await coverWithGoal(plan.id, plan.name, covered.goalId, covered.amount, eligible)
    facts = await loadTxnFacts(eligible.map((f) => f.id))
  }
  const add: ItemAdd[] = eligible.map((e) => {
    const f = facts.get(e.id)!
    return { transactionId: f.id, movedAmount: computeMoved(f.amount, f.goalPaid), label: f.merchantName, addedVia: 'manual' }
  })
  const res = await changePlanItems(planId, { add }, {
    kind: 'added',
    automatic: false,
    reason: (a) => `${describeItems(a.added)} ${a.added.length === 1 ? 'was' : 'were'} added`,
  })
  revalidatePlans(planId)
  if (!res.applied) return { ok: false, error: 'Nothing was added — those charges are already in a plan.' }
  return { ok: true, message: res.message ?? undefined }
}

/**
 * "Spread this trip over months" → Add to existing: the project's ticked
 * members join an existing plan (same freeze-then-recalculate path as any
 * addition, with its history sentence). A plan with no project gets linked to
 * this one — unticked members dismissed first, exactly like a new plan. A plan
 * that already follows another project keeps that link (a plan follows one
 * project), so these charges join by hand and later ones don't follow.
 */
export async function addProjectToPaymentPlan(
  planId: number,
  projectId: number,
  excludeTransactionIds: number[],
  covered?: { goalId: number; amount: number } | null
): Promise<ActionResult> {
  const denied = await guard()
  if (denied) return { ok: false, error: denied }
  const [plan] = await db
    .select({ id: paymentPlans.id, name: paymentPlans.name, projectId: paymentPlans.projectId })
    .from(paymentPlans)
    .where(eq(paymentPlans.id, planId))
    .limit(1)
  if (!plan) return { ok: false, error: 'That plan no longer exists.' }
  const project = await loadProjectRow(projectId)
  if (!project) return { ok: false, error: 'That project no longer exists.' }
  const link = plan.projectId == null
  const follows = link || plan.projectId === project.id

  let facts = await loadTxnFacts(await loadProjectMemberIds(project.id))
  const pick = planProjectSpread([...facts.values()], excludeTransactionIds ?? [], plan.id)
  if (pick.join.length === 0 && !link) {
    return { ok: false, error: 'Nothing to add — tick at least one charge that isn’t in a plan yet.' }
  }
  // Unticked members are dismissed before anything joins or links, so a sweep
  // running meanwhile (the plan may already follow this project) can't add them.
  if (follows) await dismissFromPlan(plan.id, pick.dismiss)
  if (covered && covered.amount > 0 && pick.join.length) {
    await coverWithGoal(plan.id, plan.name, covered.goalId, covered.amount, pick.join)
    facts = await loadTxnFacts(pick.join.map((x) => x.id))
  }
  let message: string | null = null
  if (pick.join.length) {
    const add: ItemAdd[] = biggestFirst(pick.join).map((e) => {
      const x = facts.get(e.id) ?? e
      return {
        transactionId: x.id,
        movedAmount: computeMoved(x.amount, x.goalPaid),
        label: x.merchantName,
        addedVia: follows ? 'project' : 'manual',
      }
    })
    const res = await changePlanItems(plan.id, { add }, {
      kind: follows ? 'project' : 'added',
      automatic: false,
      reason: (a) => `${describeItems(a.added)} from project ${project.name} ${a.added.length === 1 ? 'was' : 'were'} added`,
    })
    if (!res.applied && !link) {
      revalidatePlans(plan.id)
      return { ok: false, error: 'Nothing was added — those charges are already in a plan.' }
    }
    message = res.message
  }
  if (link) await linkProjectToPlan(plan.id, project, pick.dismiss.length)
  revalidatePlans(plan.id)
  revalidatePath(`/projects/${project.id}`)
  return { ok: true, message: message ?? undefined }
}

export async function removeFromPaymentPlan(planId: number, itemIds: number[]): Promise<ActionResult> {
  const denied = await guard()
  if (denied) return { ok: false, error: denied }
  const rows = await db
    .select({ id: paymentPlanItems.id, txnId: paymentPlanItems.transactionId })
    .from(paymentPlanItems)
    .where(and(eq(paymentPlanItems.planId, planId), inArray(paymentPlanItems.id, itemIds)))
  if (rows.length === 0) return { ok: false, error: 'Those charges aren’t in this plan.' }
  const res = await changePlanItems(planId, { remove: rows.map((r) => r.id) }, {
    kind: 'removed',
    automatic: false,
    reason: (a) => `${describeItems(a.removed)} ${a.removed.length === 1 ? 'was' : 'were'} removed (back in ${a.removed.length === 1 ? 'its' : 'their'} original month${a.removed.length === 1 ? '' : 's'})`,
  })
  // Remember the owner's decision so the linked project / refund matcher never
  // puts them back.
  const txnIds = rows.map((r) => r.txnId).filter((t): t is number => t != null)
  if (txnIds.length) {
    await db
      .insert(paymentPlanDismissals)
      .values(txnIds.map((transactionId) => ({ planId, transactionId })))
      .onConflictDoNothing()
  }
  revalidatePlans(planId)
  return { ok: true, message: res.message ?? undefined }
}

export type PlanPatch = {
  name?: string
  emoji?: string
  categoryId?: number | null
  note?: string | null
  mode?: PlanMode
  monthlyAmount?: number | null
  endMonth?: string | null
  startMonth?: string
}

/**
 * Edit a plan. Name/emoji/category/note are labels. Terms (mode, amount, end)
 * apply from next month on — the months already counted (through this month)
 * are frozen first. The start month can only move while nothing before this
 * month has been counted, and never into a month that is already over.
 */
export async function updatePaymentPlan(planId: number, patch: PlanPatch): Promise<ActionResult> {
  const denied = await guard()
  if (denied) return { ok: false, error: denied }
  const state = await loadPlanState(planId)
  if (!state) return { ok: false, error: 'That plan no longer exists.' }
  const cur = currentPlanMonth()
  const plan = state.plan
  const set: Partial<typeof paymentPlans.$inferInsert> = {}
  const notes: string[] = []

  if (patch.name !== undefined) {
    const name = cleanName(patch.name)
    if (!name) return { ok: false, error: 'Give the plan a name.' }
    if (name !== plan.name) {
      set.name = name
      notes.push(`Renamed from “${plan.name}” to “${name}”.`)
    }
  }
  if (patch.emoji !== undefined) set.emoji = patch.emoji.trim().slice(0, 8) || '💳'
  if (patch.note !== undefined) set.note = patch.note?.trim().slice(0, 500) || null
  if (patch.categoryId !== undefined && patch.categoryId !== plan.categoryId) {
    const cats = await db.select({ id: categories.id, name: categories.name }).from(categories)
    const next = patch.categoryId == null ? null : cats.find((c) => c.id === patch.categoryId)
    if (patch.categoryId != null && !next) return { ok: false, error: 'That category no longer exists.' }
    const prev = cats.find((c) => c.id === plan.categoryId)
    set.categoryId = next?.id ?? null
    notes.push(`Payments now count under ${next?.name ?? 'Uncategorized'} (was ${prev?.name ?? 'Uncategorized'}).`)
  }

  const termsTouched =
    (patch.mode !== undefined && patch.mode !== plan.mode) ||
    patch.monthlyAmount !== undefined ||
    patch.endMonth !== undefined ||
    (patch.startMonth !== undefined && patch.startMonth !== plan.startMonth)

  if (termsTouched) {
    const startMoves = patch.startMonth !== undefined && patch.startMonth !== plan.startMonth
    // Nothing before this month has been counted yet → the whole schedule
    // (this month included) can still be reshaped. Once a past month carries
    // a payment, changes apply from next month on and the start is fixed.
    const reshapeAll = plan.startMonth >= cur
    if (startMoves) {
      if (!isYm(patch.startMonth)) return { ok: false, error: 'Pick a start month.' }
      if (!reshapeAll)
        return {
          ok: false,
          error: `This plan has counted payments since ${monthLabel(plan.startMonth)}, so its start can’t move. Change the amount or the finish month instead.`,
        }
      if (patch.startMonth! < cur)
        return { ok: false, error: `Payments can’t start before ${monthLabel(cur)} — that would rewrite a month that’s already over.` }
    }
    const startMonth = startMoves ? patch.startMonth! : plan.startMonth
    const mode = patch.mode ?? plan.mode
    const firstOpen = reshapeAll ? startMonth : addMonthsYm(cur, 1)
    const t = validTerms(
      mode,
      patch.monthlyAmount !== undefined ? patch.monthlyAmount : plan.monthlyAmount,
      patch.endMonth !== undefined ? patch.endMonth : plan.endMonth,
      startMonth,
      firstOpen
    )
    if ('error' in t) return { ok: false, error: t.error }

    const oldTerms = termsOf(plan)
    const before = scheduleOf(state, cur)
    let entries = state.entries
    if (reshapeAll) {
      // Nothing before this month was counted; drop a frozen current month so
      // the whole schedule follows the new terms.
      await db
        .delete(paymentPlanEntries)
        .where(
          and(
            eq(paymentPlanEntries.planId, planId),
            eq(paymentPlanEntries.kind, 'scheduled'),
            gte(paymentPlanEntries.month, cur)
          )
        )
      entries = entries.filter((e) => !(e.kind === 'scheduled' && e.month >= cur))
    } else {
      entries = await freezePlan(planId, state.principal, oldTerms, entries, cur)
    }
    set.mode = t.terms.mode
    set.monthlyAmount = t.terms.monthlyAmount != null ? t.terms.monthlyAmount.toFixed(2) : null
    set.endMonth = t.terms.endMonth
    set.startMonth = startMonth
    set.suggestionNote = null
    const newTerms: PlanTerms = { ...t.terms, startMonth, pausedAfter: plan.pausedAfter }
    const after = computeSchedule(state.principal, newTerms, entries, cur, { hasItems: state.items.length > 0 })
    notes.push(
      `${describeChange(before, after, cur)} — ${
        newTerms.mode === 'amount'
          ? `now a fixed ${money(newTerms.monthlyAmount ?? 0)} a month`
          : `now set to finish by ${monthLabel(newTerms.endMonth!)}`
      }${startMoves ? `, starting ${monthLabel(startMonth)}` : ''}.`
    )
  }

  if (Object.keys(set).length === 0) return { ok: true }
  set.updatedAt = new Date()
  await db.update(paymentPlans).set(set).where(eq(paymentPlans.id, planId))
  for (const message of notes) await recordEvent(planId, { kind: termsTouched ? 'terms' : 'edited', message })
  revalidatePlans(planId)
  return { ok: true, message: notes.join(' ') || undefined }
}

/** Stop payments from next month (this month is already counted) until resumed. */
export async function pausePaymentPlan(planId: number): Promise<ActionResult> {
  const denied = await guard()
  if (denied) return { ok: false, error: denied }
  const state = await loadPlanState(planId)
  if (!state) return { ok: false, error: 'That plan no longer exists.' }
  if (state.plan.pausedAfter) return { ok: true }
  const cur = currentPlanMonth()
  const terms = termsOf(state.plan)
  const entries = await freezePlan(planId, state.principal, terms, state.entries, cur)
  const s = computeSchedule(state.principal, terms, entries, cur, { hasItems: state.items.length > 0 })
  if (s.remaining <= 0) return { ok: false, error: 'Nothing is left to pay — there’s nothing to pause.' }
  await db.update(paymentPlans).set({ pausedAfter: cur, updatedAt: new Date() }).where(eq(paymentPlans.id, planId))
  const message = `Paused — no payments from ${monthLabel(addMonthsYm(cur, 1))} until you resume (${money(s.remaining)} left).`
  await recordEvent(planId, { kind: 'paused', message })
  revalidatePlans(planId)
  return { ok: true, message }
}

/**
 * Resume a paused plan. The skipped months stay at $0 (frozen), payments restart
 * next month, and a finish-by plan's end date moves by the months skipped — a
 * pause postpones, it doesn't squeeze the payments.
 */
export async function resumePaymentPlan(planId: number): Promise<ActionResult> {
  const denied = await guard()
  if (denied) return { ok: false, error: denied }
  const state = await loadPlanState(planId)
  if (!state) return { ok: false, error: 'That plan no longer exists.' }
  const pausedAfter = state.plan.pausedAfter
  if (!pausedAfter) return { ok: true }
  const cur = currentPlanMonth()
  const terms = termsOf(state.plan)
  const before = scheduleOf(state, cur)
  const entries = await freezePlan(planId, state.principal, terms, state.entries, cur)
  const firstSkipped = Math.max(ymIndex(pausedAfter) + 1, ymIndex(state.plan.startMonth))
  const skipped = Math.max(0, ymIndex(cur) - firstSkipped + 1)
  const endMonth =
    state.plan.mode === 'end' && state.plan.endMonth ? addMonthsYm(state.plan.endMonth, skipped) : state.plan.endMonth
  await db
    .update(paymentPlans)
    .set({ pausedAfter: null, endMonth, updatedAt: new Date() })
    .where(eq(paymentPlans.id, planId))
  const after = computeSchedule(state.principal, { ...terms, pausedAfter: null, endMonth }, entries, cur, {
    hasItems: state.items.length > 0,
  })
  const message =
    `Resumed${skipped ? ` after skipping ${skipped} month${skipped === 1 ? '' : 's'}` : ''} — ` +
    (after.nextPayment
      ? `payments restart in ${monthLabel(after.nextPayment.month)}${after.endMonth ? ` and end ${monthLabel(after.endMonth)}` : ''}.`
      : `${describeChange(before, after, cur)}.`)
  await recordEvent(planId, { kind: 'resumed', message })
  revalidatePlans(planId)
  return { ok: true, message }
}

/** Pay part or all of the balance early: counts as spending this month. */
export async function payOffPaymentPlan(planId: number, amount: number): Promise<ActionResult> {
  const denied = await guard()
  if (denied) return { ok: false, error: denied }
  const state = await loadPlanState(planId)
  if (!state) return { ok: false, error: 'That plan no longer exists.' }
  const cur = currentPlanMonth()
  const terms = termsOf(state.plan)
  const before = scheduleOf(state, cur)
  const entries = await freezePlan(planId, state.principal, terms, state.entries, cur)
  const frozen = computeSchedule(state.principal, terms, entries, cur, { hasItems: state.items.length > 0 })
  const remaining = frozen.remaining
  const requested = round2(Number(amount))
  if (!Number.isFinite(requested) || requested <= 0) return { ok: false, error: 'Enter an amount to pay.' }
  if (remaining <= 0) return { ok: false, error: 'Nothing is left to pay.' }
  const pay = Math.min(requested, remaining)
  await addToEntry(planId, cur, 'extra', pay)
  await touchPlan(planId)
  const after = computeSchedule(state.principal, terms, [...entries, { month: cur, kind: 'extra', amount: pay }], cur, {
    hasItems: state.items.length > 0,
  })
  const message = `Paid ${money(pay)} early in ${monthLabel(cur)} (counts as spending this month). ${describeChange(before, after, cur)}.`
  await recordEvent(planId, { kind: 'extra', message })
  revalidatePlans(planId)
  return { ok: true, message }
}

/**
 * Link (or unlink) a project. From then on, anything added to the project joins
 * the plan automatically (with a notice). `addExisting` also moves the project's
 * current charges in now; otherwise they're remembered as "not part of this
 * plan" so only later additions arrive.
 */
export async function linkPaymentPlanProject(
  planId: number,
  projectId: number | null,
  addExisting = false
): Promise<ActionResult> {
  const denied = await guard()
  if (denied) return { ok: false, error: denied }
  const [plan] = await db.select().from(paymentPlans).where(eq(paymentPlans.id, planId)).limit(1)
  if (!plan) return { ok: false, error: 'That plan no longer exists.' }
  if (projectId == null) {
    if (plan.projectId == null) return { ok: true }
    const [p] = await db.select({ name: projects.name }).from(projects).where(eq(projects.id, plan.projectId)).limit(1)
    await db.update(paymentPlans).set({ projectId: null, updatedAt: new Date() }).where(eq(paymentPlans.id, planId))
    await recordEvent(planId, {
      kind: 'unlinked',
      message: `Unlinked from project ${p?.name ?? ''} — new charges there no longer join this plan.`.replace('  ', ' '),
    })
    revalidatePlans(planId)
    return { ok: true }
  }
  const [project] = await db.select().from(projects).where(eq(projects.id, projectId)).limit(1)
  if (!project) return { ok: false, error: 'That project no longer exists.' }
  // Charges that came in through an earlier link to another project stay (as
  // hand-added) instead of being read as members that left this one.
  await detachForeignProjectItems(planId, projectId)
  await db.update(paymentPlans).set({ projectId, updatedAt: new Date() }).where(eq(paymentPlans.id, planId))
  await recordEvent(planId, {
    kind: 'linked',
    message: `Linked to project ${project.name} — anything added to it from now on joins this plan automatically.`,
  })

  const members = await db
    .select({ txnId: projectTransactions.transactionId })
    .from(projectTransactions)
    .where(
      and(
        eq(projectTransactions.projectId, projectId),
        eq(projectTransactions.dismissed, false),
        eq(projectTransactions.needsReview, false)
      )
    )
  const facts = await loadTxnFacts(members.map((m) => m.txnId))
  const free = [...facts.values()].filter((f) => f.planId == null && !ineligibleReason(f, planId))
  if (free.length) {
    if (addExisting) {
      await changePlanItems(
        planId,
        {
          add: free.map((f) => ({
            transactionId: f.id,
            movedAmount: computeMoved(f.amount, f.goalPaid),
            label: f.merchantName,
            addedVia: 'project' as const,
          })),
        },
        {
          kind: 'project',
          automatic: false,
          reason: (a) => `${describeItems(a.added)} already in project ${project.name} ${a.added.length === 1 ? 'was' : 'were'} moved in`,
        }
      )
    } else {
      await db
        .insert(paymentPlanDismissals)
        .values(free.map((f) => ({ planId, transactionId: f.id })))
        .onConflictDoNothing()
    }
  }
  revalidatePlans(planId)
  return { ok: true }
}

/**
 * Delete a plan: every charge goes back to its original month and the payments
 * disappear from every month (the one action allowed to rewrite past months —
 * the dialog says so). `returnCoverage` also undoes the goal payments the plan
 * made when it was created, giving that money back to the goal.
 */
export async function deletePaymentPlan(planId: number, opts: { returnCoverage?: boolean } = {}): Promise<ActionResult> {
  const denied = await guard()
  if (denied) return { ok: false, error: denied }
  const items = await db
    .select({ txnId: paymentPlanItems.transactionId })
    .from(paymentPlanItems)
    .where(eq(paymentPlanItems.planId, planId))
  const txnIds = items.map((i) => i.txnId).filter((t): t is number => t != null)
  // Delete first (cascades items/entries/events/dismissals), then give the goal
  // money back — so undoing the goal payment can't re-trigger this plan.
  await db.delete(paymentPlans).where(eq(paymentPlans.id, planId))
  if (opts.returnCoverage) await undoPlanCoverage(planId, txnIds)
  revalidatePlans()
  return { ok: true }
}

/** Acknowledge one automatic-change notice (or all of them). */
export async function dismissPlanNotice(eventId: number | null): Promise<ActionResult> {
  const denied = await guard()
  if (denied) return { ok: false, error: denied }
  await db
    .update(paymentPlanEvents)
    .set({ seenAt: new Date() })
    .where(
      eventId == null
        ? and(eq(paymentPlanEvents.notify, true), isNull(paymentPlanEvents.seenAt))
        : eq(paymentPlanEvents.id, eventId)
    )
  revalidatePath('/')
  revalidatePath('/plans')
  return { ok: true }
}

/** Confirm a suggested refund into the plan (it reduces the payments). */
export async function addRefundToPlan(planId: number, transactionId: number): Promise<ActionResult> {
  const denied = await guard()
  if (denied) return { ok: false, error: denied }
  const f = (await loadTxnFacts([transactionId])).get(transactionId)
  if (!f || ineligibleReason(f, planId) || f.amount >= 0) return { ok: false, error: 'That refund can’t be added.' }
  const res = await changePlanItems(
    planId,
    { add: [{ transactionId, movedAmount: f.amount, label: f.merchantName, addedVia: 'refund' }] },
    { kind: 'refund', automatic: false, reason: () => `the ${money(-f.amount)} refund from ${f.merchantName} (${f.txnDate}) was added` }
  )
  revalidatePlans(planId)
  return res.applied ? { ok: true, message: res.message ?? undefined } : { ok: false, error: 'It is already in a plan.' }
}

/** "Not related" — stop suggesting a refund for this plan. */
export async function dismissRefundSuggestion(planId: number, transactionId: number): Promise<ActionResult> {
  const denied = await guard()
  if (denied) return { ok: false, error: denied }
  await db.insert(paymentPlanDismissals).values({ planId, transactionId }).onConflictDoNothing()
  revalidatePath(`/plans/${planId}`)
  return { ok: true }
}

/** Plans for pickers (Activity bar). Cheap. */
export async function loadPlanPicker(): Promise<PlanPickerItem[]> {
  if (await isDemoSession()) return []
  return db
    .select({ id: paymentPlans.id, name: paymentPlans.name, emoji: paymentPlans.emoji })
    .from(paymentPlans)
    .orderBy(asc(paymentPlans.name))
}
