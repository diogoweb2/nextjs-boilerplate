'use server'

import { randomUUID } from 'node:crypto'
import { revalidatePath } from 'next/cache'
import { and, asc, desc, eq, ilike, inArray, isNotNull, isNull, or } from 'drizzle-orm'
import { db } from '@/db'
import {
  goals,
  goalEntries,
  goalTransfers,
  transferReviews,
  transactions,
  merchants,
  categories,
  type Goal,
} from '@/db/schema'
import { requireAuth } from '@/app/lib/auth-guard'
import { isDemoSession } from '@/app/lib/demo'
import { loadAllFlows, anchorMonth, netOverRange } from '@/app/lib/analytics'
import {
  savingsValue,
  totalContributed,
  progressPct,
  valueSeries,
  projectedCompletionYm,
  targetPace,
  milestoneMessage,
  type EntryLite,
  type TargetPace,
  type SeriesPoint,
} from '@/app/lib/goals'
import {
  projectMortgage,
  inferRate,
  isExtraMortgagePayment,
  type MortgageProjection,
  type Payment,
} from '@/app/lib/mortgage'
import { pushConfigured, sendPushToAll } from '@/app/lib/push'
import { formatCurrency } from '@/app/lib/format'
import { recordTransferContribution, loadRegisteredAccountOptions } from '@/app/actions/investments'
import { reconcilePlanItems } from '@/app/lib/payment-plans-store'

// Personal figures stay out of committed code (public repo). Configure in
// .env.local; neutral fallbacks keep the build working without them.
const OWNER_BIRTHDATE = process.env.OWNER_BIRTHDATE || '1981-09-05'
const MORTGAGE_START_BALANCE = Number(process.env.MORTGAGE_START_BALANCE || '0')
const PAYOFF_AGE = 50
const DEFAULT_RATE = 0.055

function prevMonth(ym: string): string {
  const [y, m] = ym.split('-').map(Number)
  return m === 1 ? `${y - 1}-12` : `${y}-${String(m - 1).padStart(2, '0')}`
}

function revalidateGoals() {
  revalidatePath('/goals')
  revalidatePath('/accounts')
  revalidatePath('/')
}

function todayIso(): string {
  return new Date().toISOString().slice(0, 10)
}

// ---------------------------------------------------------------------------
// Loaders (called from the server pages; the routes are auth-gated by proxy.ts)
// ---------------------------------------------------------------------------

export type NetZeroView = {
  /** Cumulative net since the goal's start year (negative = still in the red). */
  value: number
  /** Net (income − spend) for the current calendar year so far. */
  currentYearNet: number
  /** Deficit carried from completed prior years (≤ 0). */
  priorCarryover: number
  startYear: number
  /** Amount still in the red = max(0, −value). */
  toRecover: number
}

export type GoalView = {
  id: number
  name: string
  emoji: string
  color: string
  kind: 'savings' | 'mortgage' | 'netzero' | 'giftcard'
  notify: boolean
  archived: boolean
  sortOrder: number
  targetAmount: number | null
  targetDate: string | null
  annualRate: number | null
  /** Savings only: fixed monthly auto-contribute amount for the surplus prompt. */
  autoContribute: number | null
  value: number
  contributed: number
  contributedThisMonth: number
  /** Money other goals borrowed from this one and still owe back (lender side). */
  owedToThis: number
  /** Money this goal borrowed from others and still owes back (borrower side). */
  owesOut: number
  /** Per-lender breakdown of what this goal still owes (drives the Repay panel). */
  owesTo: { goalId: number; amount: number }[]
  progressPct: number | null
  projectedCompletionYm: string | null
  /** Savings with target amount + date only: on-pace status and needed $/mo. */
  targetPace: TargetPace | null
  milestone: string
  series: SeriesPoint[]
  mortgage: MortgageProjection | null
  netZero: NetZeroView | null
}

/**
 * Mortgage monthly outflow (the "Mortgage" payee), split by month into the
 * contractual `regular` payment ("mortgage payment" in the description) and the
 * voluntary `extra` prepayment (the "customer transfer" top-ups). Both reduce
 * the balance; only the extra is something the owner chooses to change.
 */
function mortgagePayments(flows: Awaited<ReturnType<typeof loadAllFlows>>): Payment[] {
  const byYm = new Map<string, { regular: number; extra: number }>()
  for (const t of flows) {
    if (t.merchantName !== 'Mortgage' || t.flow !== 'expense') continue
    const ym = t.txnDate.slice(0, 7)
    const cur = byYm.get(ym) ?? { regular: 0, extra: 0 }
    if (isExtraMortgagePayment(t)) cur.extra += t.amount
    else cur.regular += t.amount
    byYm.set(ym, cur)
  }
  return [...byYm.entries()]
    .map(([ym, v]) => ({ ym, regular: v.regular, extra: v.extra }))
    .sort((a, b) => (a.ym < b.ym ? -1 : 1))
}

/**
 * Individual voluntary prepayments (date + amount), ascending. `mortgagePayments`
 * collapses these into monthly totals; the card also wants the exact date of the
 * last one ("did I already prepay this month?"), which a monthly total loses.
 */
function mortgageExtras(
  flows: Awaited<ReturnType<typeof loadAllFlows>>,
): { date: string; amount: number }[] {
  return flows
    .filter((t) => t.merchantName === 'Mortgage' && t.flow === 'expense' && isExtraMortgagePayment(t))
    .map((t) => ({ date: t.txnDate.slice(0, 10), amount: t.amount }))
    .sort((a, b) => (a.date < b.date ? -1 : 1))
}

/** Auto-create the mortgage goal on first access, seeded from env (privacy). */
async function ensureMortgageGoal(): Promise<void> {
  const [existing] = await db.select().from(goals).where(eq(goals.kind, 'mortgage')).limit(1)
  if (existing) return
  const targetDate = `${Number(OWNER_BIRTHDATE.slice(0, 4)) + PAYOFF_AGE}${OWNER_BIRTHDATE.slice(4)}`
  const [g] = await db
    .insert(goals)
    .values({
      name: 'Mortgage Freedom',
      emoji: '🏠',
      color: '#10b981',
      kind: 'mortgage',
      targetAmount: '0',
      targetDate,
      annualRate: String(DEFAULT_RATE),
      sortOrder: 1000,
    })
    .returning({ id: goals.id })
  if (MORTGAGE_START_BALANCE > 0) {
    await db.insert(goalEntries).values({
      goalId: g.id,
      kind: 'balance',
      amount: MORTGAGE_START_BALANCE.toFixed(2),
      occurredAt: todayIso(),
      note: 'Starting balance',
    })
  }
}

/**
 * Freshness signals the dashboard uses to warn when the Scotia sync's mortgage
 * scrapes stop working while the rest of the sync (CSV) still succeeds:
 *  - `balanceDate`   — YYYY-MM-DD of the newest balance snapshot (lags behind the
 *    last run when the daily balance scrape fails).
 *  - `rateCheckedAt` — ISO of the last successful monthly rate scrape (goes stale
 *    when the rate scrape fails; it retries daily until it works).
 * Both null when the mortgage goal has no data yet. Cheap: one row + one lookup.
 */
export async function mortgageSyncHealth(): Promise<{
  balanceDate: string | null
  rateCheckedAt: string | null
}> {
  const [goal] = await db
    .select({ id: goals.id, rateCheckedAt: goals.rateCheckedAt })
    .from(goals)
    .where(eq(goals.kind, 'mortgage'))
    .limit(1)
  if (!goal) return { balanceDate: null, rateCheckedAt: null }
  const [row] = await db
    .select({ occurredAt: goalEntries.occurredAt })
    .from(goalEntries)
    .where(and(eq(goalEntries.goalId, goal.id), eq(goalEntries.kind, 'balance')))
    .orderBy(desc(goalEntries.occurredAt))
    .limit(1)
  return {
    balanceDate: row?.occurredAt.slice(0, 10) ?? null,
    rateCheckedAt: goal.rateCheckedAt?.toISOString() ?? null,
  }
}

/**
 * Lean mortgage projection for the dashboard net-worth card (reuses the same
 * inputs as loadGoalsData's mortgage goal). Returns null when no balance has been
 * recorded yet. Not demo-guarded — the net-worth loader handles demo itself.
 */
export async function loadMortgageProjection(): Promise<MortgageProjection | null> {
  await ensureMortgageGoal()
  const [goal] = await db.select().from(goals).where(eq(goals.kind, 'mortgage')).limit(1)
  if (!goal) return null
  const entries = await db.select().from(goalEntries).where(eq(goalEntries.goalId, goal.id))
  const snaps = entries
    .filter((e) => e.kind === 'balance')
    .map((e) => ({ ym: e.occurredAt.slice(0, 7), balance: Number(e.amount) }))
    .sort((a, b) => (a.ym < b.ym ? -1 : 1))
  if (snaps.length === 0) return null
  const flows = await loadAllFlows()
  const asOfYm = anchorMonth(flows.filter((t) => t.flow === 'expense')) ?? todayIso().slice(0, 7)
  return projectMortgage({
    birthDate: OWNER_BIRTHDATE,
    payoffAge: PAYOFF_AGE,
    annualRate: goal.annualRate === null ? DEFAULT_RATE : Number(goal.annualRate),
    snapshots: snaps,
    payments: mortgagePayments(flows),
    extras: mortgageExtras(flows),
    asOfYm,
  })
}

/**
 * The extra mortgage prepayment the app is currently *asking* for — the same
 * "Extra needed" figure the Mortgage Freedom card shows — computed as if the
 * transactions in `excludeTxnIds` had not been imported yet (so a top-up that
 * was just imported doesn't lower the very number it was meant to match).
 * Returns null when there is no balance snapshot to project from.
 *
 * The import path uses this to recognise a top-up the owner made *because* the
 * card asked for it, and let it through without a review. See BUSINESS_RULES §10.
 */
export async function suggestedMortgageExtra(excludeTxnIds: number[] = []): Promise<number | null> {
  const [goal] = await db.select().from(goals).where(eq(goals.kind, 'mortgage')).limit(1)
  if (!goal) return null
  const entries = await db.select().from(goalEntries).where(eq(goalEntries.goalId, goal.id))
  const snaps = entries
    .filter((e) => e.kind === 'balance')
    .map((e) => ({ ym: e.occurredAt.slice(0, 7), balance: Number(e.amount) }))
    .sort((a, b) => (a.ym < b.ym ? -1 : 1))
  if (snaps.length === 0) return null
  const exclude = new Set(excludeTxnIds)
  const flows = (await loadAllFlows()).filter((t) => !exclude.has(t.id))
  const asOfYm = anchorMonth(flows.filter((t) => t.flow === 'expense')) ?? todayIso().slice(0, 7)
  return projectMortgage({
    birthDate: OWNER_BIRTHDATE,
    payoffAge: PAYOFF_AGE,
    annualRate: goal.annualRate === null ? DEFAULT_RATE : Number(goal.annualRate),
    snapshots: snaps,
    payments: mortgagePayments(flows),
    extras: mortgageExtras(flows),
    asOfYm,
  }).recommendedExtra
}

export async function loadGoalsData(): Promise<{ goals: GoalView[]; asOfYm: string; nowYm: string; suggestNetZero: boolean; monthStats: { thisMonth: number; lastMonth: number } }> {
  if (await isDemoSession()) {
    const { demoGoalsData } = await import('@/app/lib/demo-data')
    return { ...demoGoalsData(), nowYm: todayIso().slice(0, 7) }
  }
  await ensureMortgageGoal()
  await reconcileNetZeroGoals()

  const [goalRows, flows] = await Promise.all([
    db.select().from(goals).orderBy(asc(goals.sortOrder), asc(goals.createdAt)),
    loadAllFlows(),
  ])
  const goalIds = goalRows.map((g) => g.id)
  const entries = goalIds.length
    ? await db.select().from(goalEntries).where(inArray(goalEntries.goalId, goalIds))
    : []
  const entriesByGoal = new Map<number, EntryLite[]>()
  const balancesByGoal = new Map<number, { ym: string; balance: number }[]>()
  for (const e of entries) {
    const lite: EntryLite = { kind: e.kind, amount: Number(e.amount), occurredAt: e.occurredAt }
    const list = entriesByGoal.get(e.goalId) ?? []
    list.push(lite)
    entriesByGoal.set(e.goalId, list)
    if (e.kind === 'balance') {
      const bl = balancesByGoal.get(e.goalId) ?? []
      bl.push({ ym: e.occurredAt.slice(0, 7), balance: Number(e.amount) })
      balancesByGoal.set(e.goalId, bl)
    }
  }

  // Anchor over ALL flows (not just expenses) so a posted paycheck rolls the
  // period into the new month immediately — matching the dashboard's net
  // trajectory, which anchors the same way (see app/page.tsx). Otherwise the
  // net-zero card lags a month behind the dashboard until the first expense posts.
  const asOfYm = anchorMonth(flows) ?? todayIso().slice(0, 7)
  const payments = mortgagePayments(flows)
  const extras = mortgageExtras(flows)

  const views: GoalView[] = goalRows.map((g) => {
    const list = entriesByGoal.get(g.id) ?? []
    const target = g.targetAmount === null ? null : Number(g.targetAmount)

    if (g.kind === 'mortgage') {
      const snaps = (balancesByGoal.get(g.id) ?? []).sort((a, b) => (a.ym < b.ym ? -1 : 1))
      const proj =
        snaps.length > 0
          ? projectMortgage({
              birthDate: OWNER_BIRTHDATE,
              payoffAge: PAYOFF_AGE,
              annualRate: g.annualRate === null ? DEFAULT_RATE : Number(g.annualRate),
              snapshots: snaps,
              payments,
              extras,
              asOfYm,
            })
          : null
      return {
        ...baseView(g),
        value: proj?.currentBalance ?? 0,
        contributed: 0,
        contributedThisMonth: 0,
        progressPct: null,
        projectedCompletionYm: null,
        targetPace: null,
        milestone: mortgageMessage(proj),
        series: [],
        mortgage: proj,
        netZero: null,
      }
    }

    if (g.kind === 'netzero') {
      const nz = netZeroView(g, flows, asOfYm)
      return {
        ...baseView(g),
        value: nz.value,
        contributed: 0,
        contributedThisMonth: 0,
        progressPct: null,
        projectedCompletionYm: null,
        targetPace: null,
        milestone: netZeroMessage(nz),
        series: [],
        mortgage: null,
        netZero: nz,
      }
    }

    const value = savingsValue(list)
    const pct = progressPct(value, target)
    return {
      ...baseView(g),
      value,
      contributed: totalContributed(list),
      contributedThisMonth: 0,
      progressPct: pct,
      projectedCompletionYm: projectedCompletionYm(list, target, asOfYm),
      targetPace: targetPace(list, target, g.targetDate, asOfYm),
      milestone: milestoneMessage(pct),
      series: valueSeries(list, asOfYm, target, g.targetDate),
      mortgage: null,
      netZero: null,
    }
  })

  const curYear = asOfYm.slice(0, 4)
  const currentYearNet = netOverRange(flows, `${curYear}-01`, asOfYm)
  const suggestNetZero = !goalRows.some((g) => g.kind === 'netzero') && currentYearNet < -0.005

  const savingsGoalIds = new Set(goalRows.filter((g) => g.kind === 'savings' || g.kind === 'mortgage').map((g) => g.id))
  // "Invested this/last month" tracks the contribution's `occurredAt` (source)
  // month — the same basis the 50/30/20 rule uses — so a surplus allocation drawn
  // from a past month counts there, not in the month you happened to click. A plain
  // "Add money" defaults occurredAt to today, so it still lands in the current month.
  const nowYm = todayIso().slice(0, 7)
  const prevYm = prevMonth(nowYm)
  let thisMonth = 0
  let lastMonth = 0
  const thisMonthByGoal = new Map<number, number>()
  for (const e of entries) {
    // Net contributions: a same-month withdrawal (e.g. moving money back to
    // net-zero) is a negative entry that should cancel out what was put in, so the
    // "invested this month" figure reflects the true net for the month.
    if (!savingsGoalIds.has(e.goalId) || e.kind !== 'contribution') continue
    const ym = e.occurredAt.slice(0, 7)
    if (ym === nowYm) {
      thisMonth += Number(e.amount)
      thisMonthByGoal.set(e.goalId, (thisMonthByGoal.get(e.goalId) ?? 0) + Number(e.amount))
    } else if (ym === prevYm) {
      lastMonth += Number(e.amount)
    }
  }

  // Extra mortgage principal is real money the owner *chose* to move toward the
  // Mortgage Freedom goal, so it counts as a contribution in the "invested
  // this/last month" hero — even though it lives as a Home/Mortgage transaction
  // (reducing the projected balance), not a goal_entry. Keyed by txn month, like
  // the projection's own split. It never double-counts: the balance projection
  // and this hero read the same payments but drive different displays.
  const mortgageGoal = goalRows.find((g) => g.kind === 'mortgage')
  if (mortgageGoal) {
    const extraThis = payments.find((p) => p.ym === nowYm)?.extra ?? 0
    const extraPrev = payments.find((p) => p.ym === prevYm)?.extra ?? 0
    if (extraThis > 0) {
      thisMonth += extraThis
      thisMonthByGoal.set(mortgageGoal.id, (thisMonthByGoal.get(mortgageGoal.id) ?? 0) + extraThis)
    }
    lastMonth += extraPrev
  }

  // Net-Zero is funded by the month's *remainder* — no goal_entries of its own
  // (the surplus prompt carves savings first; what's left keeps cutting the
  // year's deficit). Count it like any other destination so the hero accounts
  // for every dollar, and so the current month matches loadGoalMonth.
  const netZeroGoal = goalRows.find((g) => g.kind === 'netzero' && !g.archived)
  if (netZeroGoal) {
    const nzThis = netOverRange(flows, nowYm, nowYm)
    thisMonth += nzThis
    if (Math.abs(nzThis) >= 0.005) thisMonthByGoal.set(netZeroGoal.id, nzThis)
    lastMonth += netOverRange(flows, prevYm, prevYm)
  }

  // Borrow ledger: how much each goal is owed back (lender) / still owes (borrower).
  const transferRows = goalIds.length
    ? await db
        .select({
          fromGoalId: goalTransfers.fromGoalId,
          toGoalId: goalTransfers.toGoalId,
          amount: goalTransfers.amount,
          kind: goalTransfers.kind,
        })
        .from(goalTransfers)
        .where(inArray(goalTransfers.fromGoalId, goalIds))
    : []
  const owedToThis = new Map<number, number>()
  const owesOut = new Map<number, number>()
  // Per (borrower → lender) net owed, so each goal can repay specific lenders.
  const owedByPair = new Map<string, number>() // `${borrower}:${lender}` → amount
  for (const r of transferRows) {
    const amt = Number(r.amount)
    if (r.kind === 'borrow') {
      // from = lender (owed back), to = borrower (owes).
      owedToThis.set(r.fromGoalId, (owedToThis.get(r.fromGoalId) ?? 0) + amt)
      owesOut.set(r.toGoalId, (owesOut.get(r.toGoalId) ?? 0) + amt)
      const key = `${r.toGoalId}:${r.fromGoalId}`
      owedByPair.set(key, (owedByPair.get(key) ?? 0) + amt)
    } else if (r.kind === 'repay') {
      // from = borrower (owes less), to = lender (owed less).
      owedToThis.set(r.toGoalId, (owedToThis.get(r.toGoalId) ?? 0) - amt)
      owesOut.set(r.fromGoalId, (owesOut.get(r.fromGoalId) ?? 0) - amt)
      const key = `${r.fromGoalId}:${r.toGoalId}`
      owedByPair.set(key, (owedByPair.get(key) ?? 0) - amt)
    }
  }
  const clamp0 = (n: number) => Math.max(0, Math.round(n * 100) / 100)
  const owesToByGoal = new Map<number, { goalId: number; amount: number }[]>()
  for (const [key, raw] of owedByPair) {
    const amt = clamp0(raw)
    if (amt <= 0) continue
    const [borrower, lender] = key.split(':').map(Number)
    const list = owesToByGoal.get(borrower) ?? []
    list.push({ goalId: lender, amount: amt })
    owesToByGoal.set(borrower, list)
  }

  const viewsWithMonth = views.map((v) => ({
    ...v,
    contributedThisMonth: thisMonthByGoal.get(v.id) ?? 0,
    owedToThis: clamp0(owedToThis.get(v.id) ?? 0),
    owesOut: clamp0(owesOut.get(v.id) ?? 0),
    owesTo: owesToByGoal.get(v.id) ?? [],
  }))

  return { goals: viewsWithMonth, asOfYm, nowYm, suggestNetZero, monthStats: { thisMonth: Math.round(thisMonth * 100) / 100, lastMonth: Math.round(lastMonth * 100) / 100 } }
}

function netZeroStartYear(g: Goal): number {
  return g.targetDate ? Number(g.targetDate.slice(0, 4)) : new Date(g.createdAt).getFullYear()
}

function netZeroView(g: Goal, flows: Awaited<ReturnType<typeof loadAllFlows>>, asOfYm: string): NetZeroView {
  const startYear = netZeroStartYear(g)
  const curYear = asOfYm.slice(0, 4)
  const value = netOverRange(flows, `${startYear}-01`, asOfYm)
  const currentYearNet = netOverRange(flows, `${curYear}-01`, asOfYm)
  return {
    value,
    currentYearNet,
    priorCarryover: Math.round((value - currentYearNet) * 100) / 100,
    startYear,
    toRecover: Math.max(0, -value),
  }
}

function netZeroMessage(nz: NetZeroView): string {
  if (nz.value >= -0.005) return 'Net zero reached — you clawed it all back! 🎉'
  if (nz.currentYearNet > 0.005)
    return `Digging out — ${formatCurrency(nz.currentYearNet)} recovered this year. Keep it up! 💪`
  return `${formatCurrency(nz.toRecover)} in the red. Every positive month gets you out. 🌱`
}

/**
 * Keep net-zero goals in sync with the data. Idempotent, so it's safe to run on
 * every import and page load:
 *  - active goal whose cumulative net reached ≥ 0 → congratulate (once) + archive.
 *  - archived goal whose CURRENT calendar year has slipped negative → revive it,
 *    re-anchoring the tracking start to this year (last year's debt was cleared).
 * The cumulative-net model means the Dec 31 → Jan 1 rollover is automatic: the new
 * year's net simply continues adding to the running total (a deficit carries over).
 */
export async function reconcileNetZeroGoals(): Promise<void> {
  const rows = await db.select().from(goals).where(eq(goals.kind, 'netzero'))
  if (rows.length === 0) return
  const flows = await loadAllFlows()
  // Anchor over ALL flows so this stays in step with loadGoalsData / the dashboard.
  const asOfYm = anchorMonth(flows) ?? todayIso().slice(0, 7)
  const curYear = asOfYm.slice(0, 4)

  for (const g of rows) {
    const startYear = netZeroStartYear(g)
    const value = netOverRange(flows, `${startYear}-01`, asOfYm)
    const currentYearNet = netOverRange(flows, `${curYear}-01`, asOfYm)

    if (!g.archived && value >= -0.005) {
      await db.update(goals).set({ archived: true }).where(eq(goals.id, g.id))
      if (pushConfigured()) {
        await sendPushToAll({
          title: `${g.emoji} ${g.name} — net zero! 🎉`,
          body: 'You clawed it all back. Goal complete — enjoy the win!',
          url: '/goals',
        }).catch(() => {})
      }
    } else if (g.archived && currentYearNet < -0.005) {
      await db
        .update(goals)
        .set({ archived: false, targetDate: `${curYear}-01-01` })
        .where(eq(goals.id, g.id))
    }
  }
}

/**
 * Create (or revive) the single net-zero recovery goal. Tracking starts Jan 1 of
 * the current (anchor) year, so its value = the year's net so far, carrying
 * forward automatically thereafter.
 */
export async function createNetZeroGoal(): Promise<void> {
  await requireAuth()
  const [existing] = await db.select().from(goals).where(eq(goals.kind, 'netzero')).limit(1)
  if (existing) {
    if (existing.archived) await db.update(goals).set({ archived: false }).where(eq(goals.id, existing.id))
    revalidateGoals()
    return
  }
  const flows = await loadAllFlows()
  // Anchor over ALL flows so this stays in step with loadGoalsData / the dashboard.
  const asOfYm = anchorMonth(flows) ?? todayIso().slice(0, 7)
  const year = asOfYm.slice(0, 4)
  await db.insert(goals).values({
    name: `Net-Zero ${year}`,
    emoji: '⚖️',
    color: '#f59e0b',
    kind: 'netzero',
    targetAmount: '0',
    targetDate: `${year}-01-01`,
    notify: true,
    sortOrder: 2000,
  })
  revalidateGoals()
}

function baseView(g: Goal) {
  return {
    id: g.id,
    name: g.name,
    emoji: g.emoji,
    color: g.color,
    kind: g.kind,
    notify: g.notify,
    archived: g.archived,
    sortOrder: g.sortOrder,
    targetAmount: g.targetAmount === null ? null : Number(g.targetAmount),
    targetDate: g.targetDate,
    annualRate: g.annualRate === null ? null : Number(g.annualRate),
    autoContribute: g.autoContribute === null ? null : Number(g.autoContribute),
    // Real values merged in loadGoalsData after aggregating goal_transfers.
    owedToThis: 0,
    owesOut: 0,
    owesTo: [],
  }
}

function mortgageMessage(proj: MortgageProjection | null): string {
  if (!proj) return 'Add your current balance to start tracking the payoff. 🏁'
  if (proj.currentBalance <= 0) return 'Mortgage-free! Incredible. 🎉🏠'
  return proj.onTrack
    ? 'On track to be mortgage-free by 50. Keep it up! 🟢'
    : `Behind pace — add ${formatCurrency(proj.prepay)}/mo to your extra payment to catch up. 🔴`
}

export type PendingReview = {
  id: number
  transactionId: number
  /** 'out' = money moved to investments (grows a goal); 'in' = money returned. */
  direction: 'out' | 'in'
  date: string
  amount: number
  merchant: string
  suggestedGoalId: number | null
  goals: { id: number; name: string; emoji: string }[]
  /** Registered accounts (TFSA/RESP) an outbound transfer can be tagged to. */
  registeredAccounts: { id: number; name: string; kind: string; ownerName: string }[]
  /** Expense categories offered when the owner says "this was a real expense". */
  categories: { id: number; name: string }[]
}

/** Pending transfer reviews for the dashboard prompt (+ savings-goal options). */
export async function loadPendingReviews(): Promise<PendingReview[]> {
  if (await isDemoSession()) {
    const { demoPendingReviews } = await import('@/app/lib/demo-data')
    return demoPendingReviews()
  }
  const rows = await db
    .select({
      id: transferReviews.id,
      transactionId: transferReviews.transactionId,
      direction: transferReviews.direction,
      suggestedGoalId: transferReviews.suggestedGoalId,
      date: transactions.txnDate,
      amount: transactions.amount,
      merchant: merchants.name,
    })
    .from(transferReviews)
    .innerJoin(transactions, eq(transferReviews.transactionId, transactions.id))
    .innerJoin(merchants, eq(transactions.merchantId, merchants.id))
    .where(eq(transferReviews.status, 'pending'))
    .orderBy(desc(transactions.txnDate))
  if (rows.length === 0) return []

  const goalOpts = await db
    .select({ id: goals.id, name: goals.name, emoji: goals.emoji })
    .from(goals)
    .where(and(eq(goals.kind, 'savings'), eq(goals.archived, false)))
    .orderBy(asc(goals.sortOrder), asc(goals.createdAt))

  const accountOpts = await loadRegisteredAccountOptions()

  const categoryOpts = await db
    .select({ id: categories.id, name: categories.name })
    .from(categories)
    .where(eq(categories.kind, 'expense'))
    .orderBy(asc(categories.name))

  return rows.map((r) => ({
    id: r.id,
    transactionId: r.transactionId,
    direction: r.direction,
    date: r.date,
    // Inbound deposits are stored negative (money in); show a positive figure.
    amount: Math.abs(Number(r.amount)),
    merchant: r.merchant,
    suggestedGoalId: r.suggestedGoalId,
    goals: goalOpts,
    registeredAccounts: accountOpts,
    categories: categoryOpts,
  }))
}

/**
 * Savings-goal contributions the 50/30/20 rule must count as Savings **explicitly**
 * because they land in no consumption/savings transaction flow. Two cases:
 *  - **No backing transaction** (`transactionId IS NULL`) — plain "extra" deposits.
 *  - **A `transfer`-flow backing transaction** — a contribution tagged onto a
 *    "neutral"/better-interest move (e.g. cash parked in a high-interest account
 *    for an Insurance sinking fund). It's flow `transfer`, so `computeBudgetRule`
 *    ignores it, and it never reaches the Investment category — so without this it
 *    would count as Savings nowhere.
 * Contributions backed by an **Investment expense** (`asExpense`/outbound review)
 * already net into the Savings bucket via that category, and `Goal Spend` income
 * withdrawals are negative — both are excluded here to avoid double counting.
 */
export async function loadManualSavingsContributions(): Promise<{ occurredAt: string; amount: number }[]> {
  if (await isDemoSession()) {
    const { demoManualSavingsContributions } = await import('@/app/lib/demo-data')
    return demoManualSavingsContributions()
  }
  const rows = await db
    .select({ amount: goalEntries.amount, occurredAt: goalEntries.occurredAt })
    .from(goalEntries)
    .innerJoin(goals, eq(goalEntries.goalId, goals.id))
    .leftJoin(transactions, eq(goalEntries.transactionId, transactions.id))
    .where(
      and(
        eq(goals.kind, 'savings'),
        eq(goalEntries.kind, 'contribution'),
        or(isNull(goalEntries.transactionId), eq(transactions.flow, 'transfer')),
      ),
    )
  return rows
    .map((r) => ({ occurredAt: r.occurredAt, amount: Number(r.amount) }))
    .filter((r) => r.amount > 0)
}

/**
 * Expense categories offered when spending from a goal, so the offsetting income
 * can be attributed to where the money actually went (e.g. a reno → Home).
 * Income/neutral buckets are excluded — they aren't real spend destinations.
 */
export async function loadSpendCategories(): Promise<{ id: number; name: string }[]> {
  if (await isDemoSession()) {
    const { demoCategoryRows } = await import('@/app/lib/demo-data')
    return demoCategoryRows()
      .filter((c) => c.kind === 'expense')
      .map((c) => ({ id: c.id, name: c.name }))
  }
  return db
    .select({ id: categories.id, name: categories.name })
    .from(categories)
    .where(eq(categories.kind, 'expense'))
    .orderBy(asc(categories.name))
}

// ---------------------------------------------------------------------------
// Internal helpers
// ---------------------------------------------------------------------------

async function categoryIdByName(name: string): Promise<number | null> {
  const [c] = await db.select({ id: categories.id }).from(categories).where(eq(categories.name, name)).limit(1)
  return c?.id ?? null
}

/** Return the id only if it's a real category, so a stale/forged select value
 *  can't write a dangling reference; null means "use the default bucket". */
async function validCategoryId(id: number | null | undefined): Promise<number | null> {
  if (id == null || !Number.isInteger(id)) return null
  const [c] = await db.select({ id: categories.id }).from(categories).where(eq(categories.id, id)).limit(1)
  return c?.id ?? null
}

async function merchantIdByName(name: string, categoryName?: string): Promise<number> {
  const [existing] = await db.select({ id: merchants.id }).from(merchants).where(ilike(merchants.name, name)).limit(1)
  if (existing) return existing.id
  const categoryId = categoryName ? await categoryIdByName(categoryName) : null
  const [created] = await db.insert(merchants).values({ name, categoryId }).returning({ id: merchants.id })
  return created.id
}

/** True when a transaction currently sits on the "Mortgage" payee. */
async function isMortgageTxn(merchantId: number | null): Promise<boolean> {
  if (!merchantId) return false
  const [m] = await db.select({ name: merchants.name }).from(merchants).where(eq(merchants.id, merchantId)).limit(1)
  return m?.name === 'Mortgage'
}

/** Current savings value of a goal straight from its ledger (pre/post deltas). */
async function currentSavingsValue(goalId: number): Promise<number> {
  const rows = await db
    .select({ kind: goalEntries.kind, amount: goalEntries.amount, occurredAt: goalEntries.occurredAt })
    .from(goalEntries)
    .where(eq(goalEntries.goalId, goalId))
  return savingsValue(rows.map((r) => ({ kind: r.kind, amount: Number(r.amount), occurredAt: r.occurredAt })))
}

/** Fire an immediate push for a goal whose value changed (if it opted in). */
async function notifyGoalChange(goal: Goal, before: number, after: number): Promise<void> {
  if (!goal.notify || !pushConfigured()) return
  const delta = Math.round((after - before) * 100) / 100
  if (Math.abs(delta) < 0.005) return
  const pct = before !== 0 ? (delta / Math.abs(before)) * 100 : 100
  const sign = delta >= 0 ? '+' : '−'
  const arrow = goal.kind === 'mortgage' ? (delta < 0 ? '⬇️' : '⬆️') : delta >= 0 ? '📈' : '📉'
  const tail = goal.kind === 'mortgage' && delta < 0 ? ' · closer to payoff 🎉' : ''
  await sendPushToAll({
    title: `${goal.emoji} ${goal.name} ${formatCurrency(after)}`,
    body: `${arrow} ${sign}${Math.abs(pct).toFixed(1)}% · ${sign}${formatCurrency(Math.abs(delta))}${tail}`,
    url: '/goals',
  }).catch(() => {})
}

// ---------------------------------------------------------------------------
// Mutations
// ---------------------------------------------------------------------------

export async function createGoal(input: {
  name: string
  emoji?: string
  color?: string
  targetAmount?: number | null
  targetDate?: string | null
  autoContribute?: number | null
  /** 'giftcard' creates a stored-value balance instead of a savings goal (§10c). */
  kind?: 'savings' | 'giftcard'
}): Promise<void> {
  await requireAuth()
  const name = input.name.trim()
  if (!name) return
  const [{ max }] = await db
    .select({ max: goals.sortOrder })
    .from(goals)
    .orderBy(desc(goals.sortOrder))
    .limit(1)
    .then((r) => (r.length ? r : [{ max: 0 }]))
  await db.insert(goals).values({
    name,
    emoji: input.emoji?.trim() || '🎯',
    color: input.color || '#6366f1',
    kind: input.kind === 'giftcard' ? 'giftcard' : 'savings',
    targetAmount: input.targetAmount != null && input.targetAmount > 0 ? input.targetAmount.toFixed(2) : null,
    targetDate: input.targetDate || null,
    autoContribute: input.autoContribute != null && input.autoContribute > 0 ? input.autoContribute.toFixed(2) : null,
    sortOrder: (max ?? 0) + 1,
  })
  revalidateGoals()
}

export async function updateGoal(
  id: number,
  patch: {
    name?: string
    emoji?: string
    color?: string
    targetAmount?: number | null
    targetDate?: string | null
    /** Mortgage only: current annual interest rate as a decimal (3.55% → 0.0355). */
    annualRate?: number | null
    /** Savings only: fixed monthly auto-contribute amount (0/null clears the rule). */
    autoContribute?: number | null
  },
): Promise<void> {
  await requireAuth()
  const set: Record<string, unknown> = {}
  if (patch.name !== undefined) set.name = patch.name.trim()
  if (patch.emoji !== undefined) set.emoji = patch.emoji.trim() || '🎯'
  if (patch.color !== undefined) set.color = patch.color
  if (patch.targetAmount !== undefined)
    set.targetAmount = patch.targetAmount != null && patch.targetAmount > 0 ? patch.targetAmount.toFixed(2) : null
  if (patch.targetDate !== undefined) set.targetDate = patch.targetDate || null
  if (patch.autoContribute !== undefined)
    set.autoContribute =
      patch.autoContribute != null && patch.autoContribute > 0 ? patch.autoContribute.toFixed(2) : null
  if (patch.annualRate !== undefined)
    set.annualRate =
      patch.annualRate != null && Number.isFinite(patch.annualRate) && patch.annualRate >= 0
        ? Math.min(0.5, patch.annualRate).toFixed(4)
        : null
  if (Object.keys(set).length === 0) return
  await db.update(goals).set(set).where(eq(goals.id, id))
  revalidateGoals()
}

/**
 * Persist a user-chosen ordering of goals. `orderedIds` is the full list of goal
 * ids in the desired order; each goal's `sortOrder` is rewritten to its index so
 * the next `loadGoalsData` (ordered by `sortOrder`) reflects the new arrangement.
 */
export async function reorderGoals(orderedIds: number[]): Promise<void> {
  await requireAuth()
  const ids = orderedIds.filter((id) => Number.isInteger(id))
  if (ids.length === 0) return
  // neon-http has no transaction support; these single-row updates are
  // idempotent, so a partial failure just leaves a slightly stale order.
  for (let i = 0; i < ids.length; i++) {
    await db.update(goals).set({ sortOrder: i }).where(eq(goals.id, ids[i]))
  }
  revalidateGoals()
}

export async function archiveGoal(id: number, archived: boolean): Promise<void> {
  await requireAuth()
  await db.update(goals).set({ archived }).where(eq(goals.id, id))
  revalidateGoals()
}

export async function toggleNotify(id: number, notify: boolean): Promise<void> {
  await requireAuth()
  await db.update(goals).set({ notify }).where(eq(goals.id, id))
  revalidateGoals()
}

export async function deleteGoal(id: number): Promise<void> {
  await requireAuth()
  // Don't allow deleting the auto-managed mortgage goal (archive it instead).
  const [g] = await db.select().from(goals).where(eq(goals.id, id)).limit(1)
  if (!g || g.kind === 'mortgage') return
  await db.delete(goals).where(eq(goals.id, id))
  revalidateGoals()
}

/**
 * Add money to a savings goal. `asExpense` (the debt-recovery case) also inserts
 * a real Investment expense transaction so the budget reflects the move; the
 * default just grows the goal with no budget impact ("extra" money).
 */
export async function addContribution(input: {
  goalId: number
  amount: number
  occurredAt?: string
  note?: string
  asExpense?: boolean
}): Promise<void> {
  await requireAuth()
  const amount = Math.round(input.amount * 100) / 100
  if (!Number.isFinite(amount) || amount === 0) return
  const [goal] = await db.select().from(goals).where(eq(goals.id, input.goalId)).limit(1)
  if (!goal || (goal.kind !== 'savings' && goal.kind !== 'giftcard')) return
  const occurredAt = input.occurredAt || todayIso()
  const before = await currentSavingsValue(goal.id)

  let transactionId: number | null = null
  // A gift-card top-up is never new investing — the money left when the card was
  // bought (that purchase is flipped to a transfer by `loadGiftCard`), so a manual
  // add here (a card someone gave you) books no expense.
  if (input.asExpense && amount > 0 && goal.kind === 'savings') {
    // Dedicated payee (still category Investment, which Savings/50-30-20 key off)
    // so synthetic contributions don't pollute the real iTrade payee's history.
    const merchantId = await merchantIdByName('Goal Funding', 'Investment')
    const [txn] = await db
      .insert(transactions)
      .values({
        source: 'manual',
        flow: 'expense',
        externalId: `goal:${goal.id}:manual:${randomUUID().slice(0, 8)}`,
        txnDate: occurredAt,
        rawDescription: `Goal contribution — ${goal.name}`,
        merchantId,
        amount: amount.toFixed(2),
      })
      .returning({ id: transactions.id })
    transactionId = txn.id
  }

  await db.insert(goalEntries).values({
    goalId: goal.id,
    kind: 'contribution',
    amount: amount.toFixed(2),
    transactionId,
    occurredAt,
    note: input.note?.trim() || null,
  })
  await notifyGoalChange(goal, before, before + amount)
  revalidateGoals()
}

/**
 * Spend money out of a savings goal — the goal acting as a savings account for a
 * specific purpose (e.g. pull from "Travel" to fund a flight). Reduces the goal's
 * value via a negative contribution. `asIncome` (the default) also inserts a real
 * income transaction in the "Goal Spend" category so it offsets the purchase and
 * net stays correct; turning it off just lowers the goal with no budget impact.
 *
 * When the real money moves in from the investment account, attribute the imported
 * deposit via the dashboard inbound review instead, so you don't count it twice.
 */
export async function spendFromGoal(input: {
  goalId: number
  amount: number
  occurredAt?: string
  note?: string
  asIncome?: boolean
  /** Category for the offsetting income — e.g. spend from a kitchen-reno goal
   *  into "Home" so it lands in the right category. Falls back to the generic
   *  "Goal Spend" bucket when omitted. Only used when `asIncome` is not false. */
  categoryId?: number | null
  /** The purchase this spend pays for (see `payTransactionFromGoal`). */
  spentOnTransactionId?: number | null
}): Promise<void> {
  await requireAuth()
  const requested = Math.round(input.amount * 100) / 100
  if (!Number.isFinite(requested) || requested <= 0) return
  const [goal] = await db.select().from(goals).where(eq(goals.id, input.goalId)).limit(1)
  if (!goal || goal.kind !== 'savings') return
  const before = await currentSavingsValue(goal.id)
  if (before <= 0) return
  // Can't spend more than the goal holds.
  const amount = Math.min(requested, before)
  const occurredAt = input.occurredAt || todayIso()

  let transactionId: number | null = null
  if (input.asIncome !== false) {
    const categoryId = (await validCategoryId(input.categoryId)) ?? (await categoryIdByName('Goal Spend'))
    const merchantId = await merchantIdByName('Goal Withdrawal', 'Goal Spend')
    const [txn] = await db
      .insert(transactions)
      .values({
        source: 'manual',
        flow: 'income',
        categoryId,
        externalId: `goal:${goal.id}:spend:${randomUUID().slice(0, 8)}`,
        txnDate: occurredAt,
        rawDescription: `Goal spend — ${goal.name}`,
        merchantId,
        // Income is stored negative (money in); see the sign convention.
        amount: (-amount).toFixed(2),
      })
      .returning({ id: transactions.id })
    transactionId = txn.id
  }

  await db.insert(goalEntries).values({
    goalId: goal.id,
    kind: 'contribution',
    amount: (-amount).toFixed(2),
    transactionId,
    spentOnTransactionId: input.spentOnTransactionId ?? null,
    occurredAt,
    note: input.note?.trim() || 'Goal spend',
  })
  await notifyGoalChange(goal, before, before - amount)
  revalidateGoals()
}

/**
 * "Pay this transaction with goal money" (Activity row → Pay with goal).
 *
 * A shortcut over `spendFromGoal` that reads amount, **date** and category off the
 * purchase itself, so the offsetting `Goal Spend` income lands on the *same day* as
 * the expense — which keeps a goal spend for a **past month** inside that month
 * (net for that month stays correct instead of leaking into today's).
 *
 * Only real expenses can be paid this way (not transfers/income, not card payments,
 * not the synthetic goal rows themselves). Repeated calls are allowed and split the
 * purchase across goals: each one is capped at what the purchase still has unpaid
 * *and* at what the goal holds. Undo with `undoGoalPayment`.
 */
export async function payTransactionFromGoal(input: {
  transactionId: number
  goalId: number
  /** Defaults to the purchase's remaining unpaid amount. */
  amount?: number
}): Promise<void> {
  await requireAuth()
  if (await isDemoSession()) return
  const [txn] = await db
    .select()
    .from(transactions)
    .where(eq(transactions.id, input.transactionId))
    .limit(1)
  if (!txn) return
  if (txn.flow !== 'expense' || txn.isPayment) return
  // Never pay a goal row with goal money (that would loop the ledger).
  if (txn.externalId?.startsWith('goal:')) return

  const total = Math.abs(Number(txn.amount))
  if (!(total > 0)) return
  const alreadyPaid = await goalPaidTotal(txn.id)
  const remaining = Math.round((total - alreadyPaid) * 100) / 100
  if (remaining <= 0) return

  const requested = input.amount == null ? remaining : Math.round(input.amount * 100) / 100
  if (!Number.isFinite(requested) || requested <= 0) return

  await spendFromGoal({
    goalId: input.goalId,
    amount: Math.min(requested, remaining),
    occurredAt: txn.txnDate,
    categoryId: txn.categoryId,
    note: `Paid ${txn.rawDescription}`.slice(0, 200),
    asIncome: true,
    spentOnTransactionId: txn.id,
  })
  // Goal money now covers more of a planned charge → the plan spreads less.
  await reconcilePlanItems({ txnIds: [txn.id] })
  revalidatePath('/transactions')
  revalidatePath('/plans')
}

/**
 * Undo a "pay with goal": removes the negative contribution (the goal gets its
 * money back) and deletes the offsetting income row, so both halves disappear
 * together and nothing is left double-counted. `entryId` targets one payment when
 * a purchase was split across goals; omit it to undo all of them.
 */
export async function undoGoalPayment(transactionId: number, entryId?: number): Promise<void> {
  await requireAuth()
  if (await isDemoSession()) return
  const rows = await db
    .select()
    .from(goalEntries)
    .where(eq(goalEntries.spentOnTransactionId, transactionId))
  const targets = entryId == null ? rows : rows.filter((r) => r.id === entryId)
  if (targets.length === 0) return

  await db.delete(goalEntries).where(inArray(goalEntries.id, targets.map((r) => r.id)))
  const offsetIds = targets.map((r) => r.transactionId).filter((id): id is number => id != null)
  if (offsetIds.length > 0) {
    await db.delete(transactions).where(inArray(transactions.id, offsetIds))
  }
  // The goal no longer covers that part of a planned charge → the plan grows.
  await reconcilePlanItems({ txnIds: [transactionId] })
  revalidateGoals()
  revalidatePath('/transactions')
  revalidatePath('/plans')
}

/** How much of a purchase is already covered by goal money (absolute dollars). */
async function goalPaidTotal(transactionId: number): Promise<number> {
  const rows = await db
    .select({ amount: goalEntries.amount })
    .from(goalEntries)
    .where(eq(goalEntries.spentOnTransactionId, transactionId))
  return Math.round(rows.reduce((s, r) => s + Math.abs(Number(r.amount)), 0) * 100) / 100
}

export type GoalPayment = {
  entryId: number
  goalId: number
  goalName: string
  goalEmoji: string
  goalColor: string
  amount: number
}

/**
 * Every goal payment keyed by the purchase it paid for, so the Activity table can
 * badge those rows without an N+1 query.
 */
export async function loadGoalPaymentsByTxn(): Promise<Record<number, GoalPayment[]>> {
  if (await isDemoSession()) return {}
  const rows = await db
    .select({
      entryId: goalEntries.id,
      txnId: goalEntries.spentOnTransactionId,
      amount: goalEntries.amount,
      goalId: goals.id,
      goalName: goals.name,
      goalEmoji: goals.emoji,
      goalColor: goals.color,
    })
    .from(goalEntries)
    .innerJoin(goals, eq(goalEntries.goalId, goals.id))
    .where(isNotNull(goalEntries.spentOnTransactionId))
  const byTxn: Record<number, GoalPayment[]> = {}
  for (const r of rows) {
    if (r.txnId == null) continue
    ;(byTxn[r.txnId] ??= []).push({
      entryId: r.entryId,
      goalId: r.goalId,
      goalName: r.goalName,
      goalEmoji: r.goalEmoji,
      goalColor: r.goalColor,
      amount: Math.abs(Number(r.amount)),
    })
  }
  return byTxn
}

export type GoalPickerItem = { id: number; name: string; emoji: string; color: string; value: number }

/** Active savings goals with their current value — the "Pay with goal" picker. */
export async function loadGoalPickerItems(): Promise<GoalPickerItem[]> {
  if (await isDemoSession()) return []
  const rows = await db
    .select()
    .from(goals)
    .where(and(eq(goals.kind, 'savings'), eq(goals.archived, false)))
    .orderBy(asc(goals.sortOrder), asc(goals.id))
  const items: GoalPickerItem[] = []
  for (const g of rows) {
    items.push({
      id: g.id,
      name: g.name,
      emoji: g.emoji,
      color: g.color,
      value: await currentSavingsValue(g.id),
    })
  }
  return items
}

export type GoalSpendRow = {
  entryId: number
  goalId: number
  goalName: string
  goalEmoji: string
  goalColor: string
  occurredAt: string
  amount: number
  note: string
  /** The purchase it paid for, when it was booked from an Activity row. */
  paidFor: { id: number; merchant: string; category: string } | null
}

/**
 * "Where did my goal money go" — every goal *withdrawal* (negative contribution),
 * newest first, with the purchase it paid for when there is one. Powers the Goal
 * spending log on the Goals page.
 */
export async function loadGoalSpendLog(): Promise<GoalSpendRow[]> {
  if (await isDemoSession()) return []
  const rows = await db
    .select({
      entryId: goalEntries.id,
      amount: goalEntries.amount,
      occurredAt: goalEntries.occurredAt,
      note: goalEntries.note,
      goalId: goals.id,
      goalName: goals.name,
      goalEmoji: goals.emoji,
      goalColor: goals.color,
      paidForId: transactions.id,
      paidForDescription: transactions.rawDescription,
      merchantName: merchants.name,
      categoryName: categories.name,
    })
    .from(goalEntries)
    .innerJoin(goals, eq(goalEntries.goalId, goals.id))
    .leftJoin(transactions, eq(goalEntries.spentOnTransactionId, transactions.id))
    .leftJoin(merchants, eq(transactions.merchantId, merchants.id))
    .leftJoin(categories, eq(transactions.categoryId, categories.id))
    .where(eq(goalEntries.kind, 'contribution'))
    .orderBy(desc(goalEntries.occurredAt), desc(goalEntries.id))
    .limit(500)
  return rows
    .filter((r) => Number(r.amount) < 0)
    .map((r) => ({
      entryId: r.entryId,
      goalId: r.goalId,
      goalName: r.goalName,
      goalEmoji: r.goalEmoji,
      goalColor: r.goalColor,
      occurredAt: r.occurredAt,
      amount: Math.abs(Number(r.amount)),
      note: r.note ?? '',
      paidFor:
        r.paidForId == null
          ? null
          : {
              id: r.paidForId,
              merchant: r.merchantName ?? r.paidForDescription ?? 'Transaction',
              category: r.categoryName ?? 'Uncategorized',
            },
    }))
}

/**
 * Move money between two savings goals. Writes the two balancing ledger rows
 * (kind 'transfer': −amount on the source, +amount on the destination) plus a
 * goal_transfers record. Creates NO transaction (the money already left net when
 * first contributed), so it never touches the budget/analytics and never notifies.
 * Returns the amount actually moved (capped at the source's value).
 */
async function moveBetweenGoals(
  fromId: number,
  toId: number,
  requested: number,
  kind: 'transfer' | 'borrow' | 'repay',
  note?: string,
): Promise<number> {
  if (fromId === toId) return 0
  const amount = Math.round(requested * 100) / 100
  if (!Number.isFinite(amount) || amount <= 0) return 0
  const [from] = await db.select().from(goals).where(eq(goals.id, fromId)).limit(1)
  const [to] = await db.select().from(goals).where(eq(goals.id, toId)).limit(1)
  if (!from || from.kind !== 'savings' || !to || to.kind !== 'savings') return 0
  const fromValue = await currentSavingsValue(fromId)
  const moved = Math.min(amount, fromValue)
  if (moved <= 0) return 0
  const occurredAt = todayIso()
  const trimmedNote = note?.trim() || null

  await db.insert(goalEntries).values([
    { goalId: fromId, kind: 'transfer', amount: (-moved).toFixed(2), occurredAt, note: trimmedNote },
    { goalId: toId, kind: 'transfer', amount: moved.toFixed(2), occurredAt, note: trimmedNote },
  ])
  await db.insert(goalTransfers).values({
    fromGoalId: fromId,
    toGoalId: toId,
    amount: moved.toFixed(2),
    kind,
    occurredAt,
    note: trimmedNote,
  })
  return moved
}

/** Outstanding amount still owed back to a lender goal (Σ borrow − Σ repay). */
async function outstandingOwedTo(lenderId: number): Promise<number> {
  const rows = await db
    .select({ kind: goalTransfers.kind, amount: goalTransfers.amount, fromGoalId: goalTransfers.fromGoalId, toGoalId: goalTransfers.toGoalId })
    .from(goalTransfers)
  let owed = 0
  for (const r of rows) {
    if (r.kind === 'borrow' && r.fromGoalId === lenderId) owed += Number(r.amount)
    else if (r.kind === 'repay' && r.toGoalId === lenderId) owed -= Number(r.amount)
  }
  return Math.max(0, Math.round(owed * 100) / 100)
}

/**
 * Transfer money from one savings goal to another. `borrowed` records it as a debt
 * the source goal is owed back (repay it later with repayGoalBorrow); otherwise it
 * is a permanent rebalance. No notification, no transaction.
 */
export async function transferBetweenGoals(input: {
  fromGoalId: number
  toGoalId: number
  amount: number
  borrowed?: boolean
  note?: string
}): Promise<void> {
  await requireAuth()
  // Moving "to net-zero" isn't a goal-to-goal ledger move — net-zero has no
  // balance, its value is the year's cumulative net. The mirror of allocating to a
  // goal (a synthetic expense that lowers net, §10b) is a synthetic income that
  // raises net, i.e. spending the source back out as income. So route it there.
  const [dest] = await db.select().from(goals).where(eq(goals.id, input.toGoalId)).limit(1)
  if (dest?.kind === 'netzero') {
    await spendFromGoal({
      goalId: input.fromGoalId,
      amount: input.amount,
      asIncome: true,
      note: input.note?.trim() || `Returned to ${dest.name}`,
    })
    return
  }
  await moveBetweenGoals(
    input.fromGoalId,
    input.toGoalId,
    input.amount,
    input.borrowed ? 'borrow' : 'transfer',
    input.note,
  )
  revalidateGoals()
}

/**
 * Repay a borrow: move money from the borrower goal back to the lender, reducing
 * the lender's outstanding "owed back" figure. Capped at both the borrower's value
 * and the amount actually owed. No notification, no transaction.
 */
export async function repayGoalBorrow(input: {
  fromGoalId: number // borrower
  toGoalId: number // lender
  amount: number
  note?: string
}): Promise<void> {
  await requireAuth()
  const owed = await outstandingOwedTo(input.toGoalId)
  if (owed <= 0) return
  const capped = Math.min(Math.round(input.amount * 100) / 100, owed)
  await moveBetweenGoals(input.fromGoalId, input.toGoalId, capped, 'repay', input.note)
  revalidateGoals()
}

/** Reconcile a savings goal to a new market value (stocks move up/down). */
export async function adjustValue(input: {
  goalId: number
  newValue: number
  occurredAt?: string
  note?: string
}): Promise<void> {
  await requireAuth()
  const newValue = Math.round(input.newValue * 100) / 100
  if (!Number.isFinite(newValue)) return
  const [goal] = await db.select().from(goals).where(eq(goals.id, input.goalId)).limit(1)
  if (!goal || (goal.kind !== 'savings' && goal.kind !== 'giftcard')) return
  const before = await currentSavingsValue(goal.id)
  const delta = Math.round((newValue - before) * 100) / 100
  if (delta === 0) return
  await db.insert(goalEntries).values({
    goalId: goal.id,
    kind: 'adjustment',
    amount: delta.toFixed(2),
    occurredAt: input.occurredAt || todayIso(),
    note:
      input.note?.trim() ||
      (goal.kind === 'giftcard' ? 'Balance reconcile' : 'Market value adjustment'),
  })
  await notifyGoalChange(goal, before, newValue)
  revalidateGoals()
}

/**
 * Record a new mortgage balance from a statement. Back-solves the implied annual
 * rate from the previous snapshot + the payments since, so the next projection
 * is sharper (the "smart" piece). Lower balance = progress.
 */
export async function updateMortgageBalance(input: {
  goalId: number
  newBalance: number
  occurredAt?: string
}): Promise<void> {
  await requireAuth()
  const newBalance = Math.round(input.newBalance * 100) / 100
  if (!Number.isFinite(newBalance) || newBalance < 0) return
  const [goal] = await db.select().from(goals).where(eq(goals.id, input.goalId)).limit(1)
  if (!goal || goal.kind !== 'mortgage') return
  const occurredAt = input.occurredAt || todayIso()

  // Previous balance snapshot, for the rate back-solve + the notification delta.
  const prior = await db
    .select({ amount: goalEntries.amount, occurredAt: goalEntries.occurredAt })
    .from(goalEntries)
    .where(and(eq(goalEntries.goalId, goal.id), eq(goalEntries.kind, 'balance')))
    .orderBy(asc(goalEntries.occurredAt))
  const prev = prior.length ? prior[prior.length - 1] : null

  await db.insert(goalEntries).values({
    goalId: goal.id,
    kind: 'balance',
    amount: newBalance.toFixed(2),
    occurredAt,
    note: 'Statement balance',
  })

  if (prev) {
    const flows = await loadAllFlows()
    const between = mortgagePayments(flows)
      .filter((p) => p.ym > prev.occurredAt.slice(0, 7) && p.ym <= occurredAt.slice(0, 7))
      .map((p) => p.regular + p.extra)
    const rate = inferRate(Number(prev.amount), newBalance, between)
    if (rate !== null) await db.update(goals).set({ annualRate: rate.toFixed(4) }).where(eq(goals.id, goal.id))
    await notifyGoalChange(goal, Number(prev.amount), newBalance)
  }
  revalidateGoals()
}

/**
 * Record the exact mortgage balance scraped by the daily Scotia sync (the number
 * shown on Scotia's home page after login). Unlike `updateMortgageBalance` (a
 * manual, always-append action), this is built for an UNATTENDED daily run:
 *
 *  - It auto-creates the mortgage goal if missing (privacy-seeded, like the UI).
 *  - It is idempotent per day: re-running the sync updates today's snapshot in
 *    place instead of piling up a new row every run.
 *  - It only back-solves the rate and fires a notification when the balance
 *    actually MOVES from the last distinct snapshot — so daily no-change syncs
 *    stay silent.
 *
 * Returns whether anything changed, for the sync log. Not auth-gated by
 * `requireAuth` — the caller is the token-authed /api/ingest-mortgage endpoint.
 */
export async function ingestMortgageBalance(
  balance: number,
): Promise<{ ok: boolean; balance: number; changed: boolean; error?: string }> {
  const rounded = Math.round(balance * 100) / 100
  if (!Number.isFinite(rounded) || rounded < 0) {
    return { ok: false, balance, changed: false, error: 'Invalid balance.' }
  }
  await ensureMortgageGoal()
  const [goal] = await db.select().from(goals).where(eq(goals.kind, 'mortgage')).limit(1)
  if (!goal) return { ok: false, balance: rounded, changed: false, error: 'No mortgage goal.' }

  const today = todayIso()
  const prior = await db
    .select({ id: goalEntries.id, amount: goalEntries.amount, occurredAt: goalEntries.occurredAt })
    .from(goalEntries)
    .where(and(eq(goalEntries.goalId, goal.id), eq(goalEntries.kind, 'balance')))
    .orderBy(asc(goalEntries.occurredAt))

  const todays = prior.find((e) => e.occurredAt.slice(0, 10) === today)
  // Last snapshot that isn't today's — the baseline for change detection.
  const baseline = [...prior].reverse().find((e) => e.occurredAt.slice(0, 10) !== today)

  // Idempotent: today's snapshot already carries this exact figure → nothing to do.
  if (todays && Number(todays.amount) === rounded) {
    return { ok: true, balance: rounded, changed: false }
  }

  if (todays) {
    await db.update(goalEntries).set({ amount: rounded.toFixed(2) }).where(eq(goalEntries.id, todays.id))
  } else {
    await db.insert(goalEntries).values({
      goalId: goal.id,
      kind: 'balance',
      amount: rounded.toFixed(2),
      occurredAt: today,
      note: 'Scotia sync',
    })
  }

  // Only re-infer the rate / notify when the balance moved off the last distinct
  // snapshot — keeps unattended daily runs from re-notifying on an unchanged value.
  if (baseline && Number(baseline.amount) !== rounded) {
    const flows = await loadAllFlows()
    const between = mortgagePayments(flows)
      .filter((p) => p.ym > baseline.occurredAt.slice(0, 7) && p.ym <= today.slice(0, 7))
      .map((p) => p.regular + p.extra)
    const rate = inferRate(Number(baseline.amount), rounded, between)
    if (rate !== null) await db.update(goals).set({ annualRate: rate.toFixed(4) }).where(eq(goals.id, goal.id))
    await notifyGoalChange(goal, Number(baseline.amount), rounded)
  }

  revalidateGoals()
  return { ok: true, balance: rounded, changed: true }
}

/**
 * Set the mortgage's interest rate from the monthly Scotia scrape (a FRACTION,
 * e.g. 0.0355 for 3.55%). The real posted rate is authoritative — it OVERRIDES
 * the rate `updateMortgageBalance`/`ingestMortgageBalance` back-solve from balance
 * moves (see BUSINESS_RULES §10). Idempotent: no write when unchanged. Token-authed
 * caller (/api/ingest-mortgage), so not `requireAuth`-gated.
 */
export async function setMortgageRate(
  rate: number,
): Promise<{ ok: boolean; rate: number; changed: boolean; error?: string }> {
  const rounded = Math.round(rate * 10000) / 10000
  if (!Number.isFinite(rounded) || rounded <= 0 || rounded > 0.3) {
    return { ok: false, rate, changed: false, error: 'Rate out of range.' }
  }
  await ensureMortgageGoal()
  const [goal] = await db.select().from(goals).where(eq(goals.kind, 'mortgage')).limit(1)
  if (!goal) return { ok: false, rate: rounded, changed: false, error: 'No mortgage goal.' }

  const changed = goal.annualRate === null || Number(goal.annualRate) !== rounded
  // Always stamp rateCheckedAt (even when unchanged) — it's the "the scrape still
  // works" heartbeat the dashboard staleness warning reads.
  await db
    .update(goals)
    .set({ ...(changed ? { annualRate: rounded.toFixed(4) } : {}), rateCheckedAt: new Date() })
    .where(eq(goals.id, goal.id))
  if (changed) revalidateGoals()
  return { ok: true, rate: rounded, changed }
}

export type ReviewAllocation = { goalId: number; amount: number }

/** Tag goal allocations to a transaction. `sign` = +1 grows goals (outbound
 *  contribution), −1 reduces them (inbound spend). Returns nothing. */
async function allocateToGoals(
  allocations: ReviewAllocation[],
  txn: { id: number; txnDate: string },
  sign: 1 | -1,
  note: string,
): Promise<void> {
  const valid = allocations.filter((a) => a.amount > 0 && Number.isInteger(a.goalId))
  for (const a of valid) {
    const [goal] = await db.select().from(goals).where(eq(goals.id, a.goalId)).limit(1)
    if (!goal || goal.kind !== 'savings') continue
    const before = await currentSavingsValue(goal.id)
    const delta = sign * (Math.round(a.amount * 100) / 100)
    await db.insert(goalEntries).values({
      goalId: goal.id,
      kind: 'contribution',
      amount: delta.toFixed(2),
      transactionId: txn.id,
      occurredAt: txn.txnDate,
      note,
    })
    await notifyGoalChange(goal, before, before + delta)
  }
}

/**
 * Resolve a dashboard transfer review.
 *
 * Outbound ('out' — money moving to investments):
 *  - 'expense'  → keep it an Investment expense; tag the allocations to goals.
 *  - 'neutral'  → re-flag as a transfer (better-interest move; leaves analytics);
 *                 still tag the allocations so the goal value grows.
 *  - 'mortgage' → not a goal: recategorize to Home / Mortgage (extra principal).
 *  - 'real-expense' → it wasn't an investment move at all (most withdrawal
 *                 reviews: an e-transfer to a person, a cash withdrawal). Keeps
 *                 the merchant, keeps flow 'expense', and just files it under
 *                 the category the owner picked, plus an optional free-text note
 *                 ("pizza at a friend's house"). No goal allocations.
 *
 * Inbound ('in' — money returning from investments):
 *  - 'goal'     → keep it income (category Goal Spend) so it offsets the real
 *                 purchase; tag the allocations to REDUCE those goals.
 *  - 'income'   → keep it as plain Other Income, not tied to any goal.
 *  - 'ignore'   → re-flag as a transfer (an investment move we don't track).
 *
 * Both: 'dismiss' → leave the transaction as-is.
 */
export async function resolveTransferReview(input: {
  reviewId: number
  treatment: 'expense' | 'real-expense' | 'neutral' | 'mortgage' | 'goal' | 'income' | 'ignore' | 'transfer' | 'dismiss'
  allocations?: ReviewAllocation[]
  /** Required for 'real-expense': the expense category to file the row under. */
  categoryId?: number | null
  /** 'real-expense' only: free-text reminder of what the money was for. */
  note?: string | null
  /** Outbound only: tag this transfer as a contribution to a TFSA/RESP account so
   *  its contribution room / grant recalculates. A pure overlay — does not change
   *  the transaction's flow or category. */
  registeredAccountId?: number | null
}): Promise<void> {
  await requireAuth()
  const [review] = await db.select().from(transferReviews).where(eq(transferReviews.id, input.reviewId)).limit(1)
  if (!review || review.status !== 'pending') return
  const [txn] = await db.select().from(transactions).where(eq(transactions.id, review.transactionId)).limit(1)
  if (!txn) return

  const resolve = (status: 'resolved' | 'dismissed') =>
    db.update(transferReviews).set({ status, resolvedAt: new Date() }).where(eq(transferReviews.id, review.id))

  if (input.treatment === 'dismiss') {
    await resolve('dismissed')
    revalidateGoals()
    return
  }

  // Plain internal transfer between the owner's own accounts (either leg) — not
  // income, not a goal. flow=transfer keeps it out of spend/runway/safe-to-move
  // while the Emergency Fund still moves the account balance (it ignores flow).
  if (input.treatment === 'transfer') {
    const transferId = await categoryIdByName('Transfer')
    await db.update(transactions).set({ flow: 'transfer', categoryId: transferId }).where(eq(transactions.id, txn.id))
    await resolve('resolved')
    revalidateGoals()
    return
  }

  if (review.direction === 'in') {
    if (input.treatment === 'goal') {
      const goalSpendId = await categoryIdByName('Goal Spend')
      await db.update(transactions).set({ flow: 'income', categoryId: goalSpendId }).where(eq(transactions.id, txn.id))
      await allocateToGoals(input.allocations ?? [], txn, -1, 'Goal spend')
    } else if (input.treatment === 'ignore') {
      const transferId = await categoryIdByName('Transfer')
      await db.update(transactions).set({ flow: 'transfer', categoryId: transferId }).where(eq(transactions.id, txn.id))
    } else {
      // 'income' → keep it as plain Other Income, not tied to a goal.
      const otherId = await categoryIdByName('Other Income')
      await db.update(transactions).set({ flow: 'income', categoryId: otherId }).where(eq(transactions.id, txn.id))
    }
    await resolve('resolved')
    revalidateGoals()
    return
  }

  // Outbound.
  // Not an investment move at all — an ordinary expense the bank labelled
  // ambiguously (E-Transfer Out, Bank Withdrawal, Cheque Withdrawal). Keep the
  // merchant and the 'expense' flow, only file it under the right category.
  if (input.treatment === 'real-expense') {
    if (input.categoryId && Number.isInteger(input.categoryId)) {
      await db
        .update(transactions)
        .set({ flow: 'expense', categoryId: input.categoryId, note: input.note?.trim() || null })
        .where(eq(transactions.id, txn.id))
    }
    await resolve('resolved')
    revalidateGoals()
    return
  }

  if (input.treatment === 'mortgage') {
    const homeId = await categoryIdByName('Home')
    const merchantId = await merchantIdByName('Mortgage', 'Home')
    await db
      .update(transactions)
      .set({ flow: 'expense', categoryId: homeId, merchantId })
      .where(eq(transactions.id, txn.id))
    await resolve('resolved')
    revalidateGoals()
    return
  }

  // expense | neutral. Both mean "this was NOT extra principal", so a row the
  // classifier put on the Mortgage payee (an outsized "Mb-Transfer" lump) also
  // has to leave that payee — otherwise the payoff projection keeps counting it.
  const investMerchantId = await merchantIdByName('Investment (iTrade)', 'Investment')
  const offMortgage = { merchantId: investMerchantId }
  const wasMortgage = await isMortgageTxn(txn.merchantId)
  if (input.treatment === 'neutral') {
    const transferId = await categoryIdByName('Transfer')
    await db
      .update(transactions)
      .set({ flow: 'transfer', categoryId: transferId, ...(wasMortgage ? offMortgage : {}) })
      .where(eq(transactions.id, txn.id))
  } else {
    const investId = await categoryIdByName('Investment')
    await db
      .update(transactions)
      .set({ flow: 'expense', categoryId: investId, ...(wasMortgage ? offMortgage : {}) })
      .where(eq(transactions.id, txn.id))
  }
  await allocateToGoals(input.allocations ?? [], txn, 1, 'From transfer')
  // Tag the transfer to a registered account (TFSA/RESP) if chosen, so the
  // contribution room / grant recalculates. Pure overlay — flow/category above
  // are unchanged. Uses the transfer's absolute amount (outbound is stored +).
  if (input.registeredAccountId && Number.isInteger(input.registeredAccountId)) {
    await recordTransferContribution({
      accountId: input.registeredAccountId,
      transactionId: txn.id,
      amount: Math.abs(Number(txn.amount)),
      occurredAt: txn.txnDate,
    })
  }
  await resolve('resolved')
  revalidateGoals()
}

// ---------------------------------------------------------------------------
// Gift cards — stored value (BUSINESS_RULES.md §10c)
//
// Buying an Amazon gift card on the Amex is not really *spending* on Amazon; it
// is moving money into a balance that gets consumed later, silently, with no
// card record. So the two halves are booked separately:
//
//  - LOAD  (`loadGiftCard`): the real card purchase is flipped to `transfer`, so
//    it leaves spend analytics, and the same amount lands in the gift-card
//    ledger. Category is left untouched so the undo is lossless.
//  - SPEND (`spendFromGiftCard`): a manual expense row in the category the money
//    actually went to, plus a negative ledger entry. No bank/card is involved
//    (`source: 'manual'`), so balances and the cashflow schedule ignore it while
//    the category analytics see the real purchase.
//
// Net effect: the month you buy the card is neutral, and the months you use it
// carry the spending, categorised properly. Nothing is counted twice.
// ---------------------------------------------------------------------------

export type GiftCardOption = { id: number; name: string; emoji: string; color: string; value: number }

/** Active gift cards with their current balance — the "Load gift card" picker. */
export async function loadGiftCardOptions(): Promise<GiftCardOption[]> {
  if (await isDemoSession()) return []
  const rows = await db
    .select()
    .from(goals)
    .where(and(eq(goals.kind, 'giftcard'), eq(goals.archived, false)))
    .orderBy(asc(goals.sortOrder), asc(goals.id))
  const items: GiftCardOption[] = []
  for (const g of rows) {
    items.push({ id: g.id, name: g.name, emoji: g.emoji, color: g.color, value: await currentSavingsValue(g.id) })
  }
  return items
}

export type GiftCardLoad = { entryId: number; goalId: number; goalName: string; goalEmoji: string; amount: number }

/** Which purchases were booked as gift-card loads, so the Activity row can show
 *  the badge and offer an undo. Keyed by transaction id. */
export async function loadGiftCardLoadsByTxn(): Promise<Record<number, GiftCardLoad[]>> {
  if (await isDemoSession()) return {}
  const rows = await db
    .select({
      entryId: goalEntries.id,
      goalId: goals.id,
      goalName: goals.name,
      goalEmoji: goals.emoji,
      amount: goalEntries.amount,
      transactionId: goalEntries.transactionId,
    })
    .from(goalEntries)
    .innerJoin(goals, eq(goals.id, goalEntries.goalId))
    .where(and(eq(goals.kind, 'giftcard'), isNotNull(goalEntries.transactionId)))
  const byTxn: Record<number, GiftCardLoad[]> = {}
  for (const r of rows) {
    if (r.transactionId == null) continue
    const amount = Number(r.amount)
    // Only loads (positive); gift-card spends carry their own manual txn.
    if (amount <= 0) continue
    ;(byTxn[r.transactionId] ??= []).push({
      entryId: r.entryId,
      goalId: r.goalId,
      goalName: r.goalName,
      goalEmoji: r.goalEmoji,
      amount,
    })
  }
  return byTxn
}

/**
 * "This purchase loaded my gift card." Flips the real card charge to a transfer
 * (out of spend analytics) and credits the gift-card balance with the same
 * amount. The transaction keeps its category so `undoGiftCardLoad` can restore
 * it exactly. Idempotent: a purchase already loaded onto a card is ignored.
 */
export async function loadGiftCard(input: { transactionId: number; goalId: number }): Promise<void> {
  await requireAuth()
  if (await isDemoSession()) return
  const [goal] = await db.select().from(goals).where(eq(goals.id, input.goalId)).limit(1)
  if (!goal || goal.kind !== 'giftcard') return
  const [txn] = await db.select().from(transactions).where(eq(transactions.id, input.transactionId)).limit(1)
  if (!txn || txn.isPayment) return
  // Never load from a synthetic goal row (that would loop the ledger).
  if (txn.externalId.startsWith('goal:')) return
  const amount = Math.round(Math.abs(Number(txn.amount)) * 100) / 100
  if (!(amount > 0)) return

  const [already] = await db
    .select({ id: goalEntries.id })
    .from(goalEntries)
    .where(and(eq(goalEntries.goalId, goal.id), eq(goalEntries.transactionId, txn.id)))
    .limit(1)
  if (already) return

  const before = await currentSavingsValue(goal.id)
  await db.update(transactions).set({ flow: 'transfer' }).where(eq(transactions.id, txn.id))
  await db.insert(goalEntries).values({
    goalId: goal.id,
    kind: 'contribution',
    amount: amount.toFixed(2),
    transactionId: txn.id,
    occurredAt: txn.txnDate,
    note: `Loaded from ${txn.rawDescription}`.slice(0, 200),
  })
  await notifyGoalChange(goal, before, before + amount)
  // Now a transfer, so it can't stay in a payment plan.
  await reconcilePlanItems({ txnIds: [txn.id] })
  revalidateGoals()
  revalidatePath('/transactions')
}

/** Undo a gift-card load: drop the balance again and put the purchase back to a
 *  normal expense (its original category was never touched). */
export async function undoGiftCardLoad(transactionId: number, entryId?: number): Promise<void> {
  await requireAuth()
  if (await isDemoSession()) return
  const rows = await db
    .select({ id: goalEntries.id, goalId: goalEntries.goalId, amount: goalEntries.amount })
    .from(goalEntries)
    .innerJoin(goals, eq(goals.id, goalEntries.goalId))
    .where(and(eq(goals.kind, 'giftcard'), eq(goalEntries.transactionId, transactionId)))
    // Loads only — a gift-card *spend* also links a (manual) transaction.
    .then((r) => r.filter((x) => Number(x.amount) > 0))
  const targets = entryId ? rows.filter((r) => r.id === entryId) : rows
  if (targets.length === 0) return
  for (const r of targets) {
    await db.delete(goalEntries).where(eq(goalEntries.id, r.id))
  }
  const left = rows.length - targets.length
  if (left === 0) {
    await db.update(transactions).set({ flow: 'expense' }).where(eq(transactions.id, transactionId))
  }
  revalidateGoals()
  revalidatePath('/transactions')
}

/**
 * Record what a gift card was actually used for. Unlike `spendFromGoal` (which
 * offsets a purchase that already hit a card), nothing was imported here — the
 * balance was consumed invisibly at the merchant — so this *creates* the expense:
 * a manual row under `merchantName` (default: the card's name) in `categoryId`,
 * plus a negative ledger entry. Capped at the remaining balance.
 */
export async function spendFromGiftCard(input: {
  goalId: number
  amount: number
  occurredAt?: string
  categoryId?: number | null
  merchantName?: string
  note?: string
  /**
   * Optional savings goal that *funds* this purchase (§10c). The card says where
   * the money was held; this says which envelope it was earmarked from — buying
   * camping gear on an Amazon card against the Camping goal. Omit for a plain
   * expense. `payTransactionFromGoal` refuses `goal:` rows to stop the ledger
   * looping, so this routes to `spendFromGoal` directly: the giftspend row is a
   * real purchase, not goal bookkeeping.
   */
  payFromGoalId?: number | null
}): Promise<void> {
  await requireAuth()
  if (await isDemoSession()) return
  const requested = Math.round(input.amount * 100) / 100
  if (!Number.isFinite(requested) || requested <= 0) return
  const [goal] = await db.select().from(goals).where(eq(goals.id, input.goalId)).limit(1)
  if (!goal || goal.kind !== 'giftcard') return
  const before = await currentSavingsValue(goal.id)
  if (before <= 0) return
  const amount = Math.min(requested, before)
  const occurredAt = input.occurredAt || todayIso()

  const categoryId = await validCategoryId(input.categoryId)
  const merchantId = await merchantIdByName(input.merchantName?.trim() || goal.name)
  const [txn] = await db
    .insert(transactions)
    .values({
      source: 'manual',
      flow: 'expense',
      categoryId,
      externalId: `goal:${goal.id}:giftspend:${randomUUID().slice(0, 8)}`,
      txnDate: occurredAt,
      rawDescription: `${goal.name} — ${input.note?.trim() || 'used'}`.slice(0, 200),
      merchantId,
      amount: amount.toFixed(2),
    })
    .returning({ id: transactions.id })

  await db.insert(goalEntries).values({
    goalId: goal.id,
    kind: 'contribution',
    amount: (-amount).toFixed(2),
    transactionId: txn.id,
    occurredAt,
    note: input.note?.trim() || 'Gift card spend',
  })

  // Funded from an envelope: books the offsetting income + negative contribution,
  // capped at what that goal holds. `undoGoalPayment` unwinds it like any other
  // "paid with goal", since it hangs off `spent_on_transaction_id`.
  if (input.payFromGoalId != null) {
    await spendFromGoal({
      goalId: input.payFromGoalId,
      amount,
      occurredAt,
      categoryId,
      note: `Paid ${goal.name} — ${input.note?.trim() || 'used'}`.slice(0, 200),
      asIncome: true,
      spentOnTransactionId: txn.id,
    })
  }

  await notifyGoalChange(goal, before, before - amount)
  revalidateGoals()
  revalidatePath('/transactions')
}

/** One line of "what was contributed" in a given month. */
export type MonthContributionRow = {
  key: string
  goalId: number
  goalName: string
  goalEmoji: string
  goalColor: string
  occurredAt: string
  amount: number
  note: string
  /** 'entry' = a goal ledger contribution; 'mortgage-extra' = extra principal;
   *  'netzero' = the month's net remainder that reduces the year deficit. */
  source: 'entry' | 'mortgage-extra' | 'netzero'
}

export type GoalMonthDetail = {
  ym: string
  total: number
  prevTotal: number
  perGoal: { goalId: number; name: string; emoji: string; amount: number }[]
  rows: MonthContributionRow[]
}

/**
 * The "invested in <month>" hero, for ANY month — the same basis as
 * loadGoalsData's monthStats (contribution entries on savings/mortgage goals,
 * keyed by `occurredAt`, plus extra mortgage principal keyed by txn month), but
 * anchored on the month the owner picked and itemized down to each entry.
 * Withdrawals (negative contributions) show as negatives so the total nets out.
 */
export async function loadGoalMonth(ym: string): Promise<GoalMonthDetail> {
  await requireAuth()
  const empty: GoalMonthDetail = { ym, total: 0, prevTotal: 0, perGoal: [], rows: [] }
  if (await isDemoSession()) return empty

  const goalRows = await db.select().from(goals).orderBy(asc(goals.sortOrder), asc(goals.createdAt))
  const byId = new Map(goalRows.map((g) => [g.id, g]))
  const fundable = new Set(goalRows.filter((g) => g.kind === 'savings' || g.kind === 'mortgage').map((g) => g.id))
  const nzGoal = goalRows.find((g) => g.kind === 'netzero' && !g.archived) ?? null
  if (fundable.size === 0 && !nzGoal) return empty

  const prevYm = prevMonth(ym)
  const entries = fundable.size
    ? await db
        .select()
        .from(goalEntries)
        .where(inArray(goalEntries.goalId, [...fundable]))
        .orderBy(asc(goalEntries.occurredAt), asc(goalEntries.id))
    : []

  const rows: MonthContributionRow[] = []
  let total = 0
  let prevTotal = 0
  for (const e of entries) {
    if (e.kind !== 'contribution') continue
    const eYm = e.occurredAt.slice(0, 7)
    const amount = Number(e.amount)
    if (eYm === prevYm) prevTotal += amount
    if (eYm !== ym) continue
    total += amount
    const g = byId.get(e.goalId)!
    rows.push({
      key: `e${e.id}`,
      goalId: e.goalId,
      goalName: g.name,
      goalEmoji: g.emoji,
      goalColor: g.color,
      occurredAt: e.occurredAt,
      amount,
      note: e.note ?? '',
      source: 'entry',
    })
  }

  // Extra mortgage principal counts as investing toward Mortgage Freedom (see
  // loadGoalsData) — itemize the actual transactions rather than the month total.
  const mortgageGoal = goalRows.find((g) => g.kind === 'mortgage')
  const flows = mortgageGoal || nzGoal ? await loadAllFlows() : []
  if (mortgageGoal) {
    for (const t of flows) {
      if (!isExtraMortgagePayment(t)) continue
      const tYm = t.txnDate.slice(0, 7)
      if (tYm === prevYm) prevTotal += t.amount
      if (tYm !== ym) continue
      total += t.amount
      rows.push({
        key: `m${t.id}`,
        goalId: mortgageGoal.id,
        goalName: mortgageGoal.name,
        goalEmoji: mortgageGoal.emoji,
        goalColor: mortgageGoal.color,
        occurredAt: t.txnDate,
        amount: t.amount,
        note: t.rawDescription,
        source: 'mortgage-extra',
      })
    }
  }

  // Net-Zero is funded by the *remainder*: whatever a month nets after the
  // savings carves is exactly what shrinks the year's deficit, so it never has
  // goal_entries of its own (see the surplus prompt). Surface it as one row so
  // the month's breakdown accounts for every dollar. A negative month shows
  // negative — it pushed Net-Zero further into the red.
  if (nzGoal) {
    const nzAmount = netOverRange(flows, ym, ym)
    prevTotal += netOverRange(flows, prevYm, prevYm)
    total += nzAmount
    if (Math.abs(nzAmount) >= 0.005) {
      rows.push({
        key: 'nz',
        goalId: nzGoal.id,
        goalName: nzGoal.name,
        goalEmoji: nzGoal.emoji,
        goalColor: nzGoal.color,
        occurredAt: lastDayOfMonth(ym),
        amount: nzAmount,
        note: 'Month net after goal allocations — cuts the year deficit',
        source: 'netzero',
      })
    }
  }

  rows.sort((a, b) => (a.occurredAt === b.occurredAt ? b.amount - a.amount : a.occurredAt < b.occurredAt ? 1 : -1))

  const perGoalMap = new Map<number, number>()
  for (const r of rows) perGoalMap.set(r.goalId, (perGoalMap.get(r.goalId) ?? 0) + r.amount)
  const perGoal = [...perGoalMap.entries()]
    .map(([goalId, amount]) => ({
      goalId,
      name: byId.get(goalId)!.name,
      emoji: byId.get(goalId)!.emoji,
      amount: round2(amount),
    }))
    .sort((a, b) => b.amount - a.amount)

  return { ym, total: round2(total), prevTotal: round2(prevTotal), perGoal, rows }
}

function round2(n: number): number {
  return Math.round(n * 100) / 100
}

function lastDayOfMonth(ym: string): string {
  const [y, m] = ym.split('-').map(Number)
  return `${ym}-${String(new Date(y, m, 0).getDate()).padStart(2, '0')}`
}
