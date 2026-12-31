/**
 * Daily-digest builder. Computes a short, glanceable overview meant for a native
 * macOS notification fired by the local `sync/digest.ts` runner AFTER the day's
 * card syncs — so the owner gets a "go check the site" nudge without keeping a
 * browser tab open. Reuses the same analytics the dashboard renders.
 *
 * It reads each source's last import freshness directly (not a run-order signal),
 * so it self-reports a stale/failed sync even if one runner never fired — and a
 * new source (Tangerine) needs only an entry in SYNC_SOURCES.
 *
 * Served by GET /api/digest (token-authed, app/api/digest/route.ts).
 */
import { and, desc, eq, gte, ne } from 'drizzle-orm'
import { db } from '@/db'
import {
  importBatches,
  transactions,
  merchants,
  categories,
  budgetGoals,
  syncRuns,
  digestRuns,
  monthReportPushes,
  dailyDigestPushes,
  paceAlertPushes,
} from '@/db/schema'
import { loadAllFlows, anchorMonth, availableMonths, type EnrichedTxn } from '@/app/lib/analytics'
import { buildInsights } from '@/app/lib/insights'
import { loadAlertDismissals } from '@/app/actions/subscriptions'
import { computeBudget, FIXED_CATEGORIES, type CategoryMeta } from '@/app/lib/budget'
import { computeMonthBurndown, daysInMonth, pacePercent, unavoidableMerchantIds, type PaceLevel } from '@/app/lib/projection'
import { getBudgetSettings } from '@/app/actions/budget'
import { loadProjectionRules } from '@/app/actions/projection'
import { formatCurrency } from '@/app/lib/format'
import { SYNC_SOURCES, DIGEST_REQUIRED_SOURCES, syncStale, mostRecentIso } from '@/app/lib/sync'
import { pushConfigured, sendPushToAll } from '@/app/lib/push'
import { buildMonthReport, buildReportNotification } from '@/app/lib/monthReport'
import { buildYearReport, buildYearReportNotification } from '@/app/lib/yearReport'
import type { PriceAlert } from '@/app/lib/subscription-watch'
import { computePaceAlerts, type PaceAlert as CategoryPaceAlert } from '@/app/lib/pace-alerts'
import { completedReportMonth, completedYearReportYear } from '@/app/lib/reportSchedule'
import { loadFundLedger } from '@/app/lib/funds-store'
import { summarizeFund } from '@/app/lib/funds'
import { torontoTodayIso } from '@/app/lib/anchor'

const DAY_MS = 24 * 60 * 60 * 1000
/** Longest window we'll ever summarize, so a long push gap can't drag in a month of charges. */
const MAX_WINDOW_MS = 8 * DAY_MS

/**
 * Which days the digest push is allowed to go out, as UTC weekday numbers
 * (0 = Sunday). Twice a week — Monday and Thursday — because a daily nudge
 * stopped being read. The job itself still runs every day (event-triggered by
 * the syncs, plus the launchd fallback) and still records to `digest_runs`, so
 * failures surface on the dashboard on any day; only the *push* is gated.
 * Month/Year recaps ignore this gate — they're one-shot and rare.
 */
export const DIGEST_PUSH_WEEKDAYS = [1, 4]

/** True when `now` falls on a digest push day. UTC, to match the dedup key's UTC date. */
export function isDigestPushDay(now: number = Date.now()): boolean {
  return DIGEST_PUSH_WEEKDAYS.includes(new Date(now).getUTCDay())
}

/**
 * Start of the "new charges" window: the last digest push, so a Thursday push
 * reports everything imported since Monday's instead of only the last 24h.
 * Clamped to at least a day (a same-day retry still shows the day's charges)
 * and at most {@link MAX_WINDOW_MS}, so a long silence — push unconfigured, a
 * holiday of failed syncs — degrades to a sane window instead of a mega-digest.
 */
export async function digestWindowStart(now: number = Date.now()): Promise<Date> {
  const [last] = await db
    .select({ sentAt: dailyDigestPushes.sentAt })
    .from(dailyDigestPushes)
    .orderBy(desc(dailyDigestPushes.sentAt))
    .limit(1)
  const sinceMs = last?.sentAt ? last.sentAt.getTime() : now - DAY_MS
  return new Date(Math.min(Math.max(sinceMs, now - MAX_WINDOW_MS), now - DAY_MS))
}

export type DigestSync = { source: string; label: string; lastSync: string | null; stale: boolean }
export type DigestCharge = { merchant: string; amount: number; date: string }
export type DigestSpend = {
  total: number
  count: number
  biggest: { merchant: string; amount: number } | null
}
export type DigestPace = {
  mtd: number
  budget: number
  projected: number
  onPace: boolean
  pct: number
  level: PaceLevel
}

export type Digest = {
  /** Anything the owner should act on (a stale sync or projected overspend). */
  alert: boolean
  /** Pre-formatted for the notification — the runner stays dumb. */
  title: string
  body: string
  sync: DigestSync[]
  newSpend: DigestSpend
  pace: DigestPace | null
  newMerchants: string[]
  outlier: { merchant: string; amount: number; typical: number } | null
  /** Price-creep alerts whose changed charge arrived in this digest's window. */
  priceAlerts: PriceAlert[]
  /**
   * Categories running hot (§B5-pace) that pass the hysteresis gate: never
   * alerted this month, or spent has grown since the last alert. Recorded to
   * pace_alert_pushes only when the push actually sends.
   */
  paceAlerts: CategoryPaceAlert[]
  /** Funding (§30): active funds with receipts still missing or a near deadline. */
  funds: DigestFund[]
}

export type DigestFund = { name: string; emoji: string; missingReceipts: number; daysLeft: number | null; leftToSpend: number }

function round2(n: number): number {
  return Math.round(n * 100) / 100
}

/**
 * Discretionary charges to exclude from "new spend": the same fixed categories
 * (Home) and projected-bill merchants the burndown curve skips, so "$X new"
 * means new *discretionary* spend and lines up with the trajectory cards.
 */
export type SpendExclusion = { merchantIds: Set<number>; fixedCats: Set<string> }

/**
 * New charges since the last digest: the freshly-imported expense rows (by
 * `createdAt`, not transaction date) that the notification reports as "$X new".
 * The window runs from the last push that actually went out (see
 * {@link digestWindowStart}) — with a twice-weekly push that's ~3-4 days, not a
 * day — unless the caller passes an explicit `since`. Unavoidable spend
 * (`exclude`) is dropped so this matches the discretionary curve. Shared so the dashboard lists the exact same charges,
 * sorted largest-first.
 */
export async function recentCharges(
  now: number = Date.now(),
  exclude?: SpendExclusion,
  since?: Date
): Promise<DigestCharge[]> {
  since ??= await digestWindowStart(now)
  const recent = await db
    .select({
      amount: transactions.amount,
      merchant: merchants.name,
      merchantId: transactions.merchantId,
      category: categories.name,
      date: transactions.txnDate,
    })
    .from(transactions)
    .innerJoin(merchants, eq(transactions.merchantId, merchants.id))
    .leftJoin(categories, eq(transactions.categoryId, categories.id))
    .where(
      and(
        gte(transactions.createdAt, since),
        eq(transactions.flow, 'expense'),
        eq(transactions.isPayment, false),
        // Synthetic goal ledger rows (`source='manual'`, payee "Goal Funding",
        // externalId `goal:…`) are deliberate savings moves, not synced card/bank
        // charges — like every other source-whitelisted consumer, drop them so a
        // lump goal contribution can't inflate the "$X new" nudge. See BUSINESS_RULES.md.
        ne(transactions.source, 'manual')
      )
    )
  return recent
    .filter((r) => Number(r.amount) > 0)
    .filter(
      (r) =>
        !exclude || (!exclude.merchantIds.has(r.merchantId) && !exclude.fixedCats.has(r.category ?? ''))
    )
    .map((r) => ({ merchant: r.merchant, amount: Number(r.amount), date: r.date }))
    .sort((a, b) => b.amount - a.amount)
}

/** Roll a charge list up into the glanceable `$X new · N charges` summary. */
export function summarizeSpend(charges: DigestCharge[]): DigestSpend {
  return {
    total: round2(charges.reduce((s, c) => s + c.amount, 0)),
    count: charges.length,
    biggest: charges.length ? charges.reduce((m, c) => (c.amount > m.amount ? c : m)) : null,
  }
}

/** The digest's "$X new" summary — same window/exclusion as {@link recentCharges}. */
export async function recentSpend(
  now: number = Date.now(),
  exclude?: SpendExclusion,
  since?: Date
): Promise<DigestSpend> {
  return summarizeSpend(await recentCharges(now, exclude, since))
}

export async function buildDigest(now: number = Date.now(), failedSources: string[] = []): Promise<Digest> {
  const [allFlows, catRows, goalRows, settings, rules] = await Promise.all([
    loadAllFlows(),
    db.select().from(categories),
    db.select().from(budgetGoals),
    getBudgetSettings(),
    loadProjectionRules(),
  ])

  // Per-source run health: drives both freshness (lastSuccessAt counts empty
  // syncs that import no batch) and the failure reconciliation further down.
  const runRows = await db
    .select({ source: syncRuns.source, status: syncRuns.status, lastSuccessAt: syncRuns.lastSuccessAt })
    .from(syncRuns)
  const runBySource = new Map(runRows.map((r) => [r.source, r]))

  // 1. Sync health — last import or successful run per source, flagged stale.
  const sync: DigestSync[] = await Promise.all(
    SYNC_SOURCES.map(async ({ source, label }) => {
      const [row] = await db
        .select({ createdAt: importBatches.createdAt })
        .from(importBatches)
        .where(eq(importBatches.source, source))
        .orderBy(desc(importBatches.createdAt))
        .limit(1)
      const lastSync = mostRecentIso(
        row?.createdAt?.toISOString() ?? null,
        runBySource.get(source)?.lastSuccessAt?.toISOString() ?? null
      )
      return { source, label, lastSync, stale: syncStale(lastSync, now) }
    })
  )

  // 2. New discretionary charges since the last push that went out (see
  //    digestWindowStart), excluding the unavoidable spend the curve also ignores.
  //    Resolved once and threaded through so both charge queries share a window.
  const since = await digestWindowStart(now)
  const newSpend = await recentSpend(now, unavoidableMerchantIds(allFlows, rules, FIXED_CATEGORIES), since)

  // 3. Month pace — discretionary burn-down on the current (anchor) month.
  const expenses = allFlows.filter((t: EnrichedTxn) => t.flow === 'expense')
  const anchor = anchorMonth(expenses)
  const meta: CategoryMeta[] = catRows.map((c) => ({ id: c.id, name: c.name, color: c.color, kind: c.kind }))
  const savedGoals = new Map(goalRows.map((g) => [g.categoryId, Number(g.goalAmount)]))
  const budget = computeBudget(allFlows, meta, {
    targetNet: settings.targetNet,
    periodMode: settings.periodMode,
    savedGoals,
    rules,
  })
  let pace: DigestPace | null = null
  if (budget.hasData && anchor) {
    const monthBudget = budget.monthlyCap - budget.unavoidable.total
    const bd = computeMonthBurndown(
      allFlows,
      rules,
      anchor,
      monthBudget,
      FIXED_CATEGORIES,
      new Date().toISOString().slice(0, 10)
    )
    const asOfDay = bd.asOfIndex + 1
    // Straight-line the month-to-date discretionary burn to a month-end estimate.
    const projected = asOfDay > 0 ? round2((bd.spentToDate / asOfDay) * daysInMonth(anchor)) : bd.spentToDate
    const status = pacePercent(bd)
    pace = { mtd: bd.spentToDate, budget: bd.budget, projected, onPace: bd.onPace, pct: status.pct, level: status.level }
  }

  // 3b. Per-category pace alerts (§B5-pace), hysteresis-gated so a hot category
  // pushes once and stays quiet until *new spend* moves it — "+30%" yesterday
  // must not re-fire today, but a fresh grocery run to +31% may.
  let paceAlerts: CategoryPaceAlert[] = []
  const hotNow = computePaceAlerts(budget)
  if (hotNow.length > 0 && anchor) {
    const pushedRows = await db
      .select({ categoryId: paceAlertPushes.categoryId, spentAtPush: paceAlertPushes.spentAtPush })
      .from(paceAlertPushes)
      .where(eq(paceAlertPushes.ym, anchor))
    const pushedSpend = new Map(pushedRows.map((r) => [r.categoryId, Number(r.spentAtPush)]))
    paceAlerts = hotNow.filter((a) => {
      const prev = pushedSpend.get(a.categoryId)
      return prev === undefined || a.spent > prev + 0.005
    })
  }

  // 4. New / unusual — first-seen merchants and a larger-than-usual charge this month.
  const insights = buildInsights(expenses, 1, false, anchor, await loadAlertDismissals())
  const newMerchants = insights.newMerchants.map((m) => m.name)
  // 4b. Price-creep watchdog (§18): only alerts whose changed charge was
  // imported in this digest's window, so the push fires once per price change — the
  // dashboard card keeps showing it until the next charge confirms the price.
  // Note: the unfiltered charge list — subscriptions with projection rules are
  // "unavoidable" and would be excluded by the newSpend exclusion above.
  const freshMerchants = new Set((await recentCharges(now, undefined, since)).map((c) => c.merchant))
  const priceAlerts = insights.priceAlerts.filter((a) => freshMerchants.has(a.name))

  const outlier = insights.outliers[0]
    ? {
        merchant: insights.outliers[0].merchant,
        amount: insights.outliers[0].amount,
        typical: insights.outliers[0].typical,
      }
    : null

  // The runner reports failures from its local per-source status files, but a
  // manual re-upload marks that source ok in sync_runs. Honour that override so
  // a hand-fixed bank stops being named here.
  const clearedSources = new Set(
    runRows.filter((r) => r.status === 'ok').map((r) => r.source)
  )
  const labelToSource = new Map(SYNC_SOURCES.map((s) => [s.label, s.source]))
  const activeFailures = failedSources.filter((label) => {
    const src = labelToSource.get(label)
    return !src || !clearedSources.has(src)
  })

  // 5. Funding (§30): a missing receipt nags every digest until it's attached,
  // and a spending deadline shows in its last 60 days while money is left.
  const fundLedger = await loadFundLedger()
  const todayIso = torontoTodayIso(new Date(now))
  const fundsDigest: DigestFund[] = fundLedger.funds
    .filter((f) => !f.archived)
    .map((f) => {
      const s = summarizeFund(f, fundLedger.items, todayIso)
      return { name: f.name, emoji: f.emoji, missingReceipts: s.missingReceipts.length, daysLeft: s.daysLeft, leftToSpend: s.leftToSpend }
    })
    .filter((f) => f.missingReceipts > 0 || (f.daysLeft != null && f.daysLeft > 0 && f.daysLeft <= 60 && f.leftToSpend >= 1))

  // ----- compose the notification -----
  const overPace = pace ? pace.projected > pace.budget : false
  const alert =
    sync.some((s) => s.stale) ||
    overPace ||
    activeFailures.length > 0 ||
    priceAlerts.length > 0 ||
    paceAlerts.length > 0 ||
    fundsDigest.some((f) => f.missingReceipts > 0)

  // Title: total spent since the last import (unchanged copy).
  const title = `Budget ${alert ? '⚠️' : '✓'}${
    newSpend.count ? ` — ${formatCurrency(newSpend.total)} new` : ''
  }`

  // Body: pace verdict + headroom %, then a failed-sync line if any runners gave up.
  const PACE_LABEL: Record<PaceLevel, string> = {
    great: 'On pace ✓',
    close: 'Cutting it close ⚠',
    below: 'Behind pace ✗',
  }
  const paceStr = pace ? `${PACE_LABEL[pace.level]} · ${pace.pct >= 0 ? '+' : ''}${pace.pct}%` : ''
  const failStr = activeFailures.length > 0 ? `Failed: ${activeFailures.join(', ')}` : ''
  // One line per price change: "Netflix ↑ $16.99 → $20.99 (+$48/yr)".
  const creepStr = priceAlerts
    .slice(0, 3)
    .map(
      (a) =>
        `${a.name} ${a.delta > 0 ? '↑' : '↓'} ${formatCurrency(a.previous)} → ${formatCurrency(a.current)} (${a.delta > 0 ? '+' : '−'}${formatCurrency(Math.abs(a.annualizedDelta))}/yr)`
    )
    .join('\n')
  // One compact line for all hot categories — phone notifications truncate fast:
  // "🔥 Groceries +30% · Dining +22%". Tapping the push opens the pace modal.
  const hotStr = paceAlerts
    .slice(0, 3)
    .map((a) => `${a.name} +${a.overPct}%`)
    .join(' · ')
  // "📎 Fund: 3 receipts missing · 41 days left, $1,200 to spend"
  const fundStr = fundsDigest
    .map((f) => {
      const parts: string[] = []
      if (f.missingReceipts > 0) parts.push(`${f.missingReceipts} receipt${f.missingReceipts === 1 ? '' : 's'} missing`)
      if (f.daysLeft != null && f.daysLeft > 0 && f.daysLeft <= 60 && f.leftToSpend >= 1) {
        parts.push(`${f.daysLeft} days left, ${formatCurrency(f.leftToSpend)} to spend`)
      }
      return `${f.missingReceipts > 0 ? '📎' : '⏳'} ${f.name}: ${parts.join(' · ')}`
    })
    .join('\n')
  const body = [paceStr, hotStr ? `🔥 ${hotStr}` : '', creepStr, fundStr, failStr].filter(Boolean).join('\n')

  return { alert, title, body, sync, newSpend, pace, newMerchants, outlier, priceAlerts, paceAlerts, funds: fundsDigest }
}

type PushResult = { sent: number; failed: number; skipped?: boolean }
export type DigestRunResult =
  | { yearReport: true; year: string; note: { title: string; body: string; url?: string }; push: PushResult }
  | { monthReport: true; ym: string; note: { title: string; body: string; url?: string }; push: PushResult }
  | (Digest & { push: PushResult })

async function recordDigestRun(status: 'ok' | 'fail', error?: string): Promise<void> {
  await db.insert(digestRuns).values({ status, error: error ?? null })
}

/**
 * True once every digest-required source (Master + Amex) has a successful run
 * today (UTC date). Requires status='ok' AND lastRunAt on today's UTC calendar
 * date so that yesterday's stale 'ok' doesn't count as today's sync being done.
 * This is the hard gate `runDailyDigestJob` pushes behind: the slower accounts
 * (Scotia/Tangerine) don't block the 11:15 fallback push, so a runner that dies
 * without ever reporting in can't silence the whole day's notification.
 */
export async function allSourcesSyncedToday(): Promise<boolean> {
  const todayUtc = new Date()
  todayUtc.setUTCHours(0, 0, 0, 0)
  const rows = await db
    .select({ source: syncRuns.source, status: syncRuns.status, lastRunAt: syncRuns.lastRunAt })
    .from(syncRuns)
  return DIGEST_REQUIRED_SOURCES.every(({ source }) => {
    const row = rows.find((r) => r.source === source)
    return row?.status === 'ok' && row.lastRunAt != null && row.lastRunAt >= todayUtc
  })
}

/**
 * True once EVERY source has finished attempting today (any status) and the
 * digest-required ones are 'ok'. This is the *event-trigger* gate: the push
 * fired the moment Master+Amex were clean used to race the slower accounts —
 * a Scotia batch landing minutes later (mortgage/property-tax rows) changed
 * the pace % right after the notification reported it. Waiting until the last
 * runner reports in makes the pushed numbers match what the site shows.
 * Deliberately looser than 'ok' for Scotia/Tangerine: a source that reported
 * *fail* has still finished — its data isn't coming today, so there's nothing
 * to wait for. (A retrying runner posts 'fail' per attempt, so a later retry
 * can still land after the push — rare, and no worse than not waiting at all.)
 */
async function allSourcesFinishedToday(): Promise<boolean> {
  const todayUtc = new Date()
  todayUtc.setUTCHours(0, 0, 0, 0)
  const rows = await db
    .select({ source: syncRuns.source, status: syncRuns.status, lastRunAt: syncRuns.lastRunAt })
    .from(syncRuns)
  const required = new Set(DIGEST_REQUIRED_SOURCES.map((s) => s.source))
  return SYNC_SOURCES.every(({ source }) => {
    const row = rows.find((r) => r.source === source)
    if (row?.lastRunAt == null || row.lastRunAt < todayUtc) return false
    return required.has(source) ? row.status === 'ok' : true
  })
}

/**
 * Event-triggered digest: called (via `after()`, so it never blocks the
 * response) right after a sync source reports in — either the automated
 * runner (POST /api/sync-status) or a manual CSV upload clearing a failed
 * source (importCsv). Fires `runDailyDigestJob` the moment the last source
 * has finished for the day (see `allSourcesFinishedToday`), instead of waiting
 * for the 11:15 launchd job — so "upload the one bank that failed
 * automatically" also triggers it right away. Cheap no-op the rest of the day:
 * `dailyDigestPushes` dedup means at most one of these (or the 11:15 fallback)
 * actually pushes. Errors are swallowed — `runDailyDigestJob` already records
 * them to `digest_runs` for the dashboard banner.
 */
export async function maybeTriggerDigest(): Promise<void> {
  if (!(await allSourcesFinishedToday())) return
  await runDailyDigestJob().catch(() => {})
}

/**
 * The daily-digest job: computes the digest (or, once a prior month is final,
 * its one-shot recap) and pushes it. Shared by the token-authed POST
 * /api/digest (the local launchd runner) and the session-authed manual retry
 * (`retryDailyDigest`), so a dashboard "Retry" click runs the exact same path
 * a healthy cron run would have. Every attempt — success or thrown error — is
 * recorded to `digest_runs` so the NotificationBell can surface a failure and so
 * a fresh run can tell "the last one failed" and push through even with no
 * new spend today (see `previousRunFailed` below).
 */
export async function runDailyDigestJob(
  failedSources: string[] = [],
  now: number = Date.now()
): Promise<DigestRunResult> {
  try {
    // The month before the current anchor (latest month with data) is final the
    // moment that newer-month data lands — no pending charge can predate it. So
    // once a completed month exists, push its recap (once) and skip the daily
    // digest. Fires on the first run after new-month data; the per-`ym` dedup
    // row caps it.
    const flows = await loadAllFlows()
    const anchor = anchorMonth(flows.filter((t) => t.flow === 'expense'))

    // Year in Review (§B1): once new-year data lands, the prior year is final —
    // push its review first (the "special edition" outranks the December recap;
    // that recap goes out on the next run since this one returns early). Dedup
    // reuses month_report_pushes with a bare-YYYY key, which can never collide
    // with a YYYY-MM month row.
    const dueYear = completedYearReportYear(anchor)
    if (dueYear && availableMonths(flows).some((m) => m.slice(0, 4) === dueYear) && pushConfigured()) {
      const claimedYear = await db
        .insert(monthReportPushes)
        .values({ ym: dueYear })
        .onConflictDoNothing()
        .returning()
      if (claimedYear.length > 0) {
        const { report } = await buildYearReport(dueYear)
        if (report) {
          const note = buildYearReportNotification(report)
          const push = await sendPushToAll({ title: note.title, body: note.body, url: note.url })
          await recordDigestRun('ok')
          return { yearReport: true, year: dueYear, note, push }
        }
      }
    }

    const ym = completedReportMonth(anchor)
    if (ym && availableMonths(flows).includes(ym)) {
      const { report } = await buildMonthReport(ym)
      if (report && pushConfigured()) {
        // Insert-if-absent so later runs in the window can't double-send the recap.
        const claimed = await db
          .insert(monthReportPushes)
          .values({ ym })
          .onConflictDoNothing()
          .returning()
        if (claimed.length > 0) {
          const note = buildReportNotification(report)
          const push = await sendPushToAll({ title: note.title, body: note.body, url: note.url })
          await recordDigestRun('ok')
          return { monthReport: true, ym, note, push }
        }
      }
      // No data yet, push not configured, or already sent → fall through to the daily digest.
    }

    const digest = await buildDigest(now, failedSources)
    // Price alerts count as news: newSpend is discretionary-only, so a day whose
    // only new charge is the repriced subscription would otherwise skip the push.
    // Pace alerts count too: the first alert of the month can surface without a
    // discretionary charge in the 24h window (e.g. a goal edit tipped it hot).
    const hasNewData =
      digest.newSpend.count > 0 || digest.priceAlerts.length > 0 || digest.paceAlerts.length > 0

    // Gate on all sources having a successful run today (UTC date).
    const allSyncsOk = await allSourcesSyncedToday()
    const todayUtc = new Date()
    todayUtc.setUTCHours(0, 0, 0, 0)

    // If the last attempt failed outright, the owner may have missed real news —
    // don't let "no new spend today" suppress the notification that things are
    // working again. Doubles as what makes the dashboard Retry button actually
    // push: the failed run it's reacting to is the "previous" one.
    const [lastRun] = await db
      .select({ status: digestRuns.status })
      .from(digestRuns)
      .orderBy(desc(digestRuns.lastRunAt))
      .limit(1)
    const previousRunFailed = lastRun?.status === 'fail'

    // Twice-weekly gate (Mon/Thu): the daily nudge stopped getting read. The job
    // still runs and records daily — only the push waits for the next digest day,
    // and the window widening above means that push covers everything since the
    // last one. A failed previous run doesn't override this: the dashboard
    // Retry button is an explicit ask, so it pushes on any day.
    const pushDay = isDigestPushDay(now) || previousRunFailed

    let push: PushResult
    if (!pushDay || !allSyncsOk || (!hasNewData && !previousRunFailed) || !pushConfigured()) {
      push = { sent: 0, failed: 0, skipped: true }
    } else {
      // Daily dedup: claim today's UTC date slot; if already claimed, skip.
      const today = todayUtc.toISOString().slice(0, 10)
      const claimed = await db
        .insert(dailyDigestPushes)
        .values({ date: today })
        .onConflictDoNothing()
        .returning()
      // Tapping a digest that carries pace alerts opens the dashboard pace modal.
      const url = digest.paceAlerts.length > 0 ? '/?paceAlert=1' : '/'
      push = claimed.length > 0
        ? await sendPushToAll({ title: digest.title, body: digest.body, url })
        : { sent: 0, failed: 0, skipped: true }
      // Only a push that actually went out advances the hysteresis baseline —
      // a skipped/deduped run must stay eligible to alert tomorrow.
      if (claimed.length > 0 && digest.paceAlerts.length > 0 && anchor) {
        for (const a of digest.paceAlerts) {
          await db
            .insert(paceAlertPushes)
            .values({ ym: anchor, categoryId: a.categoryId, spentAtPush: String(a.spent), overPct: a.overPct })
            .onConflictDoUpdate({
              target: [paceAlertPushes.ym, paceAlertPushes.categoryId],
              set: { spentAtPush: String(a.spent), overPct: a.overPct, sentAt: new Date() },
            })
        }
      }
    }

    await recordDigestRun('ok')
    return { ...digest, push }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    await recordDigestRun('fail', message).catch(() => {})
    throw err
  }
}
