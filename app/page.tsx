import { desc, eq } from 'drizzle-orm'
import { db } from '@/db'
import { importBatches, categories, budgetGoals, syncRuns, backupRuns, digestRuns, dailyDigestPushes, liveBalances } from '@/db/schema'
import { AppShell, Card, EmptyHint } from '@/app/components/AppShell'
import { UploadDialog } from '@/app/components/UploadDialog'
import { PeriodSelector } from '@/app/components/PeriodSelector'
import { NotificationBell } from '@/app/components/NotificationBell'
import { notificationSignature, type NotificationItem } from '@/app/lib/notifications'
import { loadNotificationSeenSig } from '@/app/actions/notifications'
import { backupStale } from '@/app/lib/backup'
import { SYNC_SOURCES, mostRecentIso, formatSyncAge, syncStale } from '@/app/lib/sync'
import { SpendSummaryGrid } from '@/app/components/charts/SpendSummaryGrid'
import { InsightCard } from '@/app/components/InsightCard'
import { NetBudgetTrajectory } from '@/app/components/NetBudgetTrajectory'
import { PaceSummary } from '@/app/components/PaceSummary'
import { MonthRecapCard } from '@/app/components/MonthRecapCard'
import { PendingSurplusCard } from '@/app/components/PendingSurplusCard'
import { computePendingSurplus } from '@/app/lib/surplus'
import { loadFlowViews, buildOverview, availableMonths, anchorMonth, categoryCredits } from '@/app/lib/analytics'
import { runPaymentPlanSweep } from '@/app/lib/payment-plans-store'
import { loadPaymentPlans, loadPlanNotices } from '@/app/actions/payment-plans'
import { PlanNoticesBanner } from '@/app/components/PlanNoticesBanner'
import { PlansOutstandingStrip } from '@/app/components/PlansOutstandingStrip'
import { dataAnchorMonth, manualCloseOffer, torontoTodayIso } from '@/app/lib/anchor'
import { ManualMonthCloseBanner } from '@/app/components/ManualMonthCloseBanner'
import { buildInsights, type InsightCard as InsightCardData } from '@/app/lib/insights'
import { loadAlertDismissals, loadRenewalDismissals } from '@/app/actions/subscriptions'
import { buildRenewalWarnings } from '@/app/lib/renewal-watch'
import { RenewalWarningBanner } from '@/app/components/RenewalWarningBanner'
import { parsePeriodParams } from '@/app/lib/params'
import { categoryAverages, computeBudget, computeMonthRecap, FIXED_CATEGORIES, type CategoryMeta } from '@/app/lib/budget'
import { computeMonthBurndown, discretionaryByCategory, monthlyUnavoidable, unavoidableMerchantIds, type BurndownData } from '@/app/lib/projection'
import { getBudgetSettings } from '@/app/actions/budget'
import { loadProjectionRules } from '@/app/actions/projection'
import { recentCharges } from '@/app/lib/digest'
import { loadPendingReviews, loadGoalsData, mortgageSyncHealth } from '@/app/actions/goals'
import { loadSurplusPrompts } from '@/app/actions/surplus'
import { loadDashboardProjects } from '@/app/actions/projects'
import { ProjectReminderBanner } from '@/app/components/ProjectReminderBanner'
import { PlannedSplitBanner } from '@/app/components/PlannedSplitBanner'
import { loadPlannedSplitAlerts } from '@/app/actions/planned-splits'
import { loadEmergencyFund } from '@/app/actions/emergency'
import { loadCcPaymentHistory, loadBillDismissals, loadCcExpectedPayment } from '@/app/actions/bills'
import { buildBillCalendar, buildBillReminders } from '@/app/lib/bill-calendar'
import { BillsCalendar } from '@/app/components/BillsCalendar'
import { isDemoSession } from '@/app/lib/demo'
import { TransferReview } from '@/app/components/TransferReview'
import { FundingWidget } from '@/app/components/FundingWidget'
import { loadFundCards } from '@/app/actions/funds'
import { OtherCategoryBanner } from '@/app/components/OtherCategoryBanner'
import { ReportReminder } from '@/app/components/ReportReminder'
import { YearReportReminder } from '@/app/components/YearReportReminder'
import { InvestmentReportReminder } from '@/app/components/InvestmentReportReminder'
import { loadInvestmentReportDue } from '@/app/actions/investmentReport'
import { completedReportMonth, completedYearReportYear } from '@/app/lib/reportSchedule'
import { SurplusAllocation } from '@/app/components/SurplusAllocation'
import { GoalsSummary } from '@/app/components/GoalsSummary'
import { CobaltOverviewCard } from '@/app/components/CobaltOverviewCard'
import { RogersOverviewCard } from '@/app/components/RogersOverviewCard'
import { computeCobaltAnalysis, computeRogersCardSpend } from '@/app/lib/amex-cobalt'
import { cashbackFromSpend } from '@/app/lib/amex-cobalt-core'
import { loadCardRewardContext } from '@/app/actions/amex-cobalt'
import { buildBudgetInsights } from '@/app/lib/dashboard-insights'
import { computePaceAlerts } from '@/app/lib/pace-alerts'
import { PaceAlertModal } from '@/app/components/PaceAlertModal'
import {
  formatCurrency,
  formatCurrencyCompact,
} from '@/app/lib/format'

export const dynamic = 'force-dynamic'

export default async function Home({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>
}) {
  const rawParams = await searchParams
  const { excludeSpecial, month } = parsePeriodParams(rawParams)

  const lastSyncQuery = (source: (typeof SYNC_SOURCES)[number]['source']) =>
    db
      .select({ createdAt: importBatches.createdAt })
      .from(importBatches)
      .where(eq(importBatches.source, source))
      .orderBy(desc(importBatches.createdAt))
      .limit(1)
      .then((rows) => rows[0]?.createdAt?.toISOString() ?? null)

  const lastBackupQuery = () =>
    db
      .select({ lastSuccessAt: backupRuns.lastSuccessAt })
      .from(backupRuns)
      .where(eq(backupRuns.status, 'ok'))
      .orderBy(desc(backupRuns.lastSuccessAt))
      .limit(1)
      .then((rows) => rows[0]?.lastSuccessAt?.toISOString() ?? null)

  const lastDigestRunQuery = () =>
    db
      .select({ status: digestRuns.status, lastRunAt: digestRuns.lastRunAt, error: digestRuns.error })
      .from(digestRuns)
      .orderBy(desc(digestRuns.lastRunAt))
      .limit(1)
      .then((rows) => rows[0] ?? null)

  // Last digest notification actually pushed (dailyDigestPushes only gets a row
  // when a push goes out, so this is a true "last notified" timestamp).
  const lastDigestPushQuery = () =>
    db
      .select({ sentAt: dailyDigestPushes.sentAt })
      .from(dailyDigestPushes)
      .orderBy(desc(dailyDigestPushes.sentAt))
      .limit(1)
      .then((rows) => rows[0]?.sentAt?.toISOString() ?? null)

  const demo = await isDemoSession()
  // Fold anything that changed outside a plan action into the payment plans
  // before computing the month (§29). Cheap no-op without plans; never throws.
  if (!demo) await runPaymentPlanSweep()
  const [
    { flows: allFlows, raw: rawFlows },
    catRows,
    goalRows,
    settings,
    rules,
    syncTimes,
    syncRunRows,
    pendingReviews,
    backupLastSuccess,
    surplusPrompts,
    lastDigestRun,
    lastDigestPush,
  ] = demo
    ? await (async () => {
        const d = await import('@/app/lib/demo-data')
        return [
          await loadFlowViews(),
          d.demoCategoryRows(),
          d.demoBudgetGoalRows(),
          d.demoBudgetSettings(),
          d.demoProjectionRules(),
          d.demoSyncTimes(),
          [] as (typeof syncRuns.$inferSelect)[],
          d.demoPendingReviews(),
          null as string | null,
          d.demoSurplusPrompts(),
          null as { status: string; lastRunAt: Date; error: string | null } | null,
          null as string | null,
        ] as const
      })()
    : await Promise.all([
        // `flows` = the budget view (payment plans applied, §29); `raw` = rows as
        // imported, for the models of real card/bank movement below.
        loadFlowViews(),
        db.select().from(categories),
        db.select().from(budgetGoals),
        getBudgetSettings(),
        loadProjectionRules(),
        Promise.all(SYNC_SOURCES.map((s) => lastSyncQuery(s.source))),
        db.select().from(syncRuns),
        loadPendingReviews(),
        lastBackupQuery(),
        loadSurplusPrompts(),
        lastDigestRunQuery(),
        lastDigestPushQuery(),
      ])

  const cardRewardCtx = await loadCardRewardContext()

  type SyncFailure = {
    label: string
    lastSuccessAt: string | null
    error: string | null
    failureCount: number
  }
  const syncFailures: SyncFailure[] = SYNC_SOURCES.flatMap((s) => {
    const run = syncRunRows.find((r) => r.source === s.source)
    if (!run || run.status !== 'fail') return []
    return [{
      label: s.label,
      lastSuccessAt: run.lastSuccessAt?.toISOString() ?? null,
      error: run.error,
      failureCount: run.failureCount,
    }]
  })
  // Partial-failure warning: the Scotia sync exported its CSV fine (status 'ok')
  // but the mortgage balance scrape came up empty, so the latest balance snapshot
  // lags behind the run. Detected by comparing the newest snapshot date to
  // Scotia's last success — no extra plumbing. Only warns once a balance has been
  // recorded before (so it never fires for a mortgage that was never synced).
  const scotiaRun = syncRunRows.find((r) => r.source === 'scotia')
  const scotiaOk = scotiaRun?.status === 'ok' && scotiaRun.lastSuccessAt
  const mortgageHealth = demo ? { balanceDate: null, rateCheckedAt: null } : await mortgageSyncHealth()
  const syncWarnings: string[] = []
  if (
    scotiaOk &&
    mortgageHealth.balanceDate &&
    mortgageHealth.balanceDate < scotiaRun!.lastSuccessAt!.toISOString().slice(0, 10)
  ) {
    syncWarnings.push(
      `Scotia synced OK but the mortgage balance didn't update (last read ${mortgageHealth.balanceDate}). ` +
        `The transaction CSV imported; only the mortgage scrape is failing.`,
    )
  }
  // Rate is scraped monthly and retries daily until it works, so a rateCheckedAt
  // older than ~5 weeks (or never, while a balance is being tracked) means the
  // rate scrape is broken even though Scotia otherwise syncs.
  if (scotiaOk && mortgageHealth.balanceDate) {
    const RATE_STALE_MS = 38 * 864e5
    const ageMs = mortgageHealth.rateCheckedAt
      ? Date.now() - new Date(mortgageHealth.rateCheckedAt).getTime()
      : Infinity
    if (ageMs > RATE_STALE_MS) {
      const last = mortgageHealth.rateCheckedAt
        ? `last succeeded ${mortgageHealth.rateCheckedAt.slice(0, 10)}`
        : 'has never succeeded'
      syncWarnings.push(
        `Scotia's mortgage interest-rate check ${last} — the monthly rate scrape may be broken ` +
          `(it retries daily until it works).`,
      )
    }
  }

  // Same partial-failure pattern for the per-source live balance scrape (§12/§14):
  // the run reported OK (login + CSV worked) but the balance captured is older
  // than that success → the scrape itself is failing, and every consumer is
  // silently on its computed fallback. Only warns once a balance has been
  // recorded before, so it never fires for a source whose scrape isn't built yet.
  // Compare by DAY (not raw timestamp): within one successful run the balance is
  // captured a few seconds BEFORE the run reports 'ok', so a timestamp compare
  // would flag every healthy run. A lagging scrape means an earlier CALENDAR day.
  const liveBalanceRows = demo ? [] : await db.select().from(liveBalances)
  for (const s of SYNC_SOURCES) {
    const run = syncRunRows.find((r) => r.source === s.source)
    if (run?.status !== 'ok' || !run.lastSuccessAt) continue
    const live = liveBalanceRows.find((r) => r.source === s.source)
    if (
      live &&
      live.capturedAt.toISOString().slice(0, 10) < run.lastSuccessAt.toISOString().slice(0, 10)
    ) {
      syncWarnings.push(
        `${s.label} synced OK but its account balance didn't update (last read ` +
          `${live.capturedAt.toISOString().slice(0, 10)}). Balance-based numbers fall back to ` +
          `estimates until the scrape works again.`,
      )
    }
  }

  const failedLabels = new Set(syncFailures.map((f) => f.label))
  const syncEntries = SYNC_SOURCES.map((s, i) => {
    const run = syncRunRows.find((r) => r.source === s.source)
    const lastSync = mostRecentIso(syncTimes[i], run?.lastSuccessAt?.toISOString() ?? null)
    return { label: s.label, lastSync, failed: failedLabels.has(s.label) }
  })

  // Everything that used to be an always-visible warning banner/badge (sync
  // failures & partial-failure warnings, stale sources, overdue backup, failed
  // digest) now feeds the header NotificationBell instead.
  const notifications: NotificationItem[] = [
    ...syncFailures.map((f): NotificationItem => ({
      id: `sync-fail-${f.label}`,
      severity: 'error',
      title: `${f.label} sync failed`,
      lines: [
        `Last worked ${f.lastSuccessAt ? `${formatSyncAge(f.lastSuccessAt)} ago` : 'never'}` +
          (f.failureCount > 1 ? ` · failed ${f.failureCount}×` : ''),
        ...(f.error ? [f.error] : []),
      ],
    })),
    ...syncWarnings.map((w, i): NotificationItem => ({
      id: `sync-warn-${i}`,
      severity: 'warning',
      title: 'Sync warning',
      lines: [w],
    })),
    ...syncEntries
      .filter((e) => !e.failed && syncStale(e.lastSync))
      .map((e): NotificationItem => ({
        id: `sync-stale-${e.label}`,
        severity: 'warning',
        title: `${e.label} hasn't synced recently`,
        lines: [e.lastSync ? `Last sync ${formatSyncAge(e.lastSync)} ago.` : 'Never synced.'],
      })),
    ...(backupStale(backupLastSuccess)
      ? [
          {
            id: 'backup-stale',
            severity: 'error',
            title: backupLastSuccess ? 'Backup is overdue' : 'No backup yet',
            lines: [
              backupLastSuccess
                ? `Last successful backup was ${formatSyncAge(backupLastSuccess)} ago. The weekly backup may have stopped — run "npm run backup" to back up now.`
                : 'Your data has never been backed up to Google Drive. Run "npm run backup" (or wait for the weekly job) to create the first backup.',
            ],
          } satisfies NotificationItem,
        ]
      : []),
    ...(lastDigestRun?.status === 'fail'
      ? [
          {
            id: 'digest-fail',
            severity: 'error',
            title: 'Digest run failed',
            lines: [
              `Last attempt ${formatSyncAge(lastDigestRun.lastRunAt.toISOString())} ago failed.`,
              ...(lastDigestRun.error ? [lastDigestRun.error] : []),
            ],
            kind: 'digest-retry',
          } satisfies NotificationItem,
        ]
      : []),
  ]

  const all = allFlows.filter((t) => t.flow === 'expense')

  // Anchor = latest transaction month present in the data (§5), over ALL flows —
  // not just expenses — so a payday on the 1st of a new month rolls the period
  // forward immediately instead of waiting for the first card charge to post.
  const anchor = anchorMonth(allFlows)
  // Days 1–3 with no new-month row yet: offer to close last month by hand (§5).
  const manualCloseMonth = demo
    ? null
    : manualCloseOffer(dataAnchorMonth(allFlows), torontoTodayIso(), settings.closedMonth ?? null)
  const months_available = availableMonths(all)
  // The just-completed month (the one before the in-progress anchor), shown only
  // if it has data — the device-local report reminder nags about it until seen.
  const dueReportMonth = completedReportMonth(anchor)
  const reminderReportMonth =
    dueReportMonth && months_available.includes(dueReportMonth) ? dueReportMonth : null
  // The just-completed YEAR (the one before the anchor's), shown only if it has
  // data — the device-local Year-in-Review reminder nags until seen/dismissed.
  const dueReportYear = completedYearReportYear(anchor)
  const reminderReportYear =
    dueReportYear && months_available.some((m) => m.slice(0, 4) === dueReportYear)
      ? dueReportYear
      : null
  // Dashboard always shows a single month; default to the current (anchor) month.
  const exactMonth = month ?? anchor

  // Server-only key: the banner just needs to know whether to offer the button.
  const aiSuggestAvailable = !!process.env.OPENROUTER_API_KEY?.trim()

  const otherTxns = all.filter(
    (t) =>
      (t.categoryName === 'Other' || t.categoryName === 'Uncategorized') &&
      !t.categorizeDismissed &&
      // Never a plan instalment (virtual row), nor a charge fully moved into a plan.
      !t.plan &&
      !(t.planned && t.amount === 0) &&
      // …nor fund money / a charge a fund pays for (§30) — it's explained.
      !(t.fund && t.amount === 0) &&
      exactMonth &&
      t.txnDate.slice(0, 7) === exactMonth
  ).map((t) => ({
    id: t.id,
    merchantId: t.merchantId,
    merchantName: t.merchantName,
    amount: t.amount,
    txnDate: t.txnDate,
    category: t.categoryName,
    categoryId: t.categoryName === 'Uncategorized' ? null : t.categoryId,
  }))
  const ov = buildOverview(all, 1, excludeSpecial, exactMonth, categoryCredits(allFlows))

  const insights = buildInsights(all, 1, excludeSpecial, exactMonth, await loadAlertDismissals())

  const spendDiff = ov.gross - ov.prevGross
  const totalSpendHint =
    ov.prevGross > 0
      ? spendDiff < 0
        ? `You spent ${formatCurrency(-spendDiff)} less than the previous month (same period). Nice work.`
        : spendDiff > 0
          ? `You spent ${formatCurrency(spendDiff)} more than the previous month (same period).`
          : 'Same as the previous month (same period).'
      : ov.refunds < 0
        ? `${formatCurrency(Math.abs(ov.refunds))} refunded`
        : undefined

  const countDiff = ov.count - ov.prevCount
  const txnMonthParam = exactMonth ? `?month=${exactMonth}` : ''
  const statInsights: InsightCardData[] = [
    {
      title: `${ov.count} purchases`,
      detail:
        ov.prevCount > 0
          ? countDiff === 0
            ? 'Same as the previous month.'
            : `${Math.abs(countDiff)} ${countDiff > 0 ? 'more' : 'fewer'} than the previous month.`
          : 'purchases in this period',
      tone: 'neutral',
      href: `/transactions${txnMonthParam}`,
    },
    {
      title: `${formatCurrency(ov.avg)} average purchase`,
      detail:
        ov.prevAvg > 0
          ? `Previously ${formatCurrency(ov.prevAvg)} per purchase.`
          : 'per transaction',
      tone: 'neutral',
      href: `/transactions${txnMonthParam}`,
    },
  ]
  if (ov.topTransactions.length) {
    statInsights.push({
      title: 'Biggest purchases',
      detail: ov.topTransactions
        .slice(0, 3)
        .map((t) => `${t.merchant} · ${formatCurrencyCompact(t.amount)}`)
        .join(', '),
      tone: 'neutral',
      href: `/transactions${txnMonthParam}`,
    })
  }

  const meta: CategoryMeta[] = catRows.map((c) => ({ id: c.id, name: c.name, color: c.color, kind: c.kind }))
  const savedGoals = new Map(goalRows.map((g) => [g.categoryId, Number(g.goalAmount)]))
  const budget = computeBudget(allFlows, meta, {
    targetNet: settings.targetNet,
    periodMode: settings.periodMode,
    savedGoals,
    rules,
  })
  const goalByName = new Map(budget.categories.map((c) => [c.name, c.goal]))
  // Unavoidable must match the month the burndown displays. budget.unavoidable is
  // the anchor month's; right after a month rolls over the new anchor month has
  // barely any bills posted/projected yet, so using it while viewing a past month
  // would inflate that month's discretionary pool (and its pace %).
  const burndownMonth = exactMonth ?? anchor
  const burndownUnavoidable =
    burndownMonth && burndownMonth !== budget.anchor
      ? monthlyUnavoidable(allFlows, rules, burndownMonth, FIXED_CATEGORIES)
      : budget.unavoidable
  const todayIso = new Date().toISOString().slice(0, 10)
  // A finished calendar month gets a look-back ("How did the month go?") judged
  // against the plan as it stood THAT month — not today's cap, which in late
  // year carries the whole year's gap and paints every past month red.
  const recap =
    budget.hasData && burndownMonth && burndownMonth < torontoTodayIso().slice(0, 7)
      ? computeMonthRecap(allFlows, burndownMonth, settings.targetNet)
      : null
  const monthBudget = (recap ? recap.cap : budget.monthlyCap) - burndownUnavoidable.total
  let burndown: BurndownData | null = null
  if (budget.hasData && burndownMonth) {
    burndown = computeMonthBurndown(allFlows, rules, burndownMonth, monthBudget, FIXED_CATEGORIES, todayIso)
  }
  // Finished month: category tiles are measured against each category's own
  // 12-month average, not today's budget goals (which nearly always read red).
  const recapCategoryAvg = recap && burndownMonth ? categoryAverages(allFlows, burndownMonth) : null
  const recapTopCategories =
    recap && burndownMonth ? discretionaryByCategory(allFlows, rules, burndownMonth, FIXED_CATEGORIES).slice(0, 3) : []
  const newCharges =
    burndown && !recap
      ? await recentCharges(Date.now(), unavoidableMerchantIds(allFlows, rules, FIXED_CATEGORIES))
      : []

  // What the in-progress month has spare for the year's target — shown beside
  // the trajectory chart, allocated only when the surplus prompt fires.
  const pendingSurplus = budget.hasData
    ? computePendingSurplus(allFlows, budget.anchor, {
        todayIso,
        ytdNet: budget.ytdNet,
        targetNet: budget.targetNet,
        monthsRemaining: budget.monthsRemaining,
      })
    : null

  const emergency = await loadEmergencyFund()
  const goalsSummary = await loadGoalsData()
  const dashboardProjects = demo ? [] : await loadDashboardProjects()
  // Planned splits that just fired (confirmation) or have been waiting a week
  // without matching anything (§22).
  const plannedSplitAlerts = demo ? [] : await loadPlannedSplitAlerts()
  // The latest holdings-snapshot date to nag about (only if it's ~a month past
  // the prior snapshot) — the device-local investment report reminder (§16b).
  const investmentReportDue = demo ? null : await loadInvestmentReportDue()

  // Bills & recurring calendar (§19): every projected bill on its expected day,
  // plus a top-of-page reminder for bills expected within the next 2 days.
  const ccPayments = demo ? [] : await loadCcPaymentHistory()
  const ccExpected = demo ? null : await loadCcExpectedPayment()
  // Real bills as posted (raw rows): a plan instalment is never a bill to pay.
  const billCalendar =
    budget.hasData && exactMonth
      ? buildBillCalendar(rawFlows, rules, exactMonth, FIXED_CATEGORIES, ccPayments, todayIso, ccExpected)
      : null
  const billReminders = demo
    ? []
    : buildBillReminders(rawFlows, rules, FIXED_CATEGORIES, ccPayments, todayIso, await loadBillDismissals(), ccExpected)

  // Bills expected within the next 2 days feed the NotificationBell (§19) as
  // warning items, following the same acknowledge/badge logic as sync/backup.
  for (const r of billReminders) {
    const date = new Date(`${r.dueDate}T00:00:00`).toLocaleDateString(undefined, {
      month: 'long',
      day: 'numeric',
    })
    const due =
      r.daysUntil === 0
        ? 'expected today'
        : r.daysUntil === 1
          ? `expected tomorrow (${date})`
          : `expected in ${r.daysUntil} days (${date})`
    notifications.push({
      id: `bill-${r.billKey}-${r.dueYm}`,
      severity: 'warning',
      title: `📅 ${r.label} payment coming up`,
      lines: [`${due} — about ${formatCurrency(r.amount)}.`],
    })
  }

  // Funding (§30): charges a fund paid for still waiting for their receipt.
  // The id carries the count, so a new missing receipt re-badges the bell.
  const fundCards = demo ? [] : await loadFundCards()
  for (const c of fundCards) {
    const n = c.missing.length
    if (n === 0) continue
    const f = c.summary.fund
    notifications.push({
      id: `fund-receipts-${f.id}-${n}`,
      severity: 'warning',
      title: `📎 ${f.emoji} ${f.name}: ${n} receipt${n === 1 ? '' : 's'} missing`,
      lines: [
        ...c.missing
          .slice(0, 3)
          .map((i) => `${i.txnDate} · ${i.label} · ${formatCurrency(Math.abs(i.amount))}`),
        ...(n > 3 ? [`…and ${n - 3} more on the Funding card.`] : []),
      ],
    })
  }

  const notifSig = notificationSignature(notifications)
  const notifSeenSig = demo ? null : await loadNotificationSeenSig()
  const notifUnseen = notifications.length > 0 && notifSig !== notifSeenSig

  // Annual-subscription renewal warnings (§18b): declared-yearly subs due to
  // recharge within ~1 month, so the owner can cancel first. Skipped in the demo.
  const renewalWarnings = demo
    ? []
    : buildRenewalWarnings(
        rawFlows,
        new Date().toISOString().slice(0, 10),
        await loadRenewalDismissals()
      )

  // Tapping a digest push that carried "🔥 running hot" lines lands on
  // /?paceAlert=1 — recompute the live hot list (no hysteresis: the modal shows
  // everything currently hot, even categories already alerted) and open the modal.
  const showPaceModal = rawParams.paceAlert === '1'
  const paceAlerts = showPaceModal ? computePaceAlerts(budget) : []

  const budgetInsights = buildBudgetInsights(budget, burndown)

  // Payment plans (§29): what's already spent but not yet counted in the net,
  // shown beside the net trajectory so the net never hides it.
  const [{ plans: paymentPlanList, curMonth: planMonth }, planNotices] = await Promise.all([
    loadPaymentPlans(),
    loadPlanNotices(),
  ])
  const allInsightCards = ov.hasData ? [...budgetInsights, ...statInsights, ...insights.cards] : []

  // Chequing balances render in the nav chrome (sidebar bottom / mobile More
  // sheet) instead of taking a row of the page.
  const navBalances = emergency.hasData
    ? emergency.accounts.filter((a) => a.source === 'tangerine' || a.source === 'scotia')
    : []

  return (
    <AppShell
      balances={navBalances}
      mobileTopBarExtra={
        <>
          <PeriodSelector
            monthDropdownOnly
            currentMonthDefault
            availableMonths={months_available}
          />
          <NotificationBell
            items={notifications}
            unseen={notifUnseen}
            signature={notifSig}
            syncEntries={syncEntries}
            lastNotified={lastDigestPush}
          />
        </>
      }
    >
      {showPaceModal && <PaceAlertModal alerts={paceAlerts} />}
      {/* Desktop header: title + date + controls. On mobile these live in the
          top bar (see mobileTopBarExtra), so the whole row is hidden there. */}
      <div className="mb-4 hidden items-center justify-between gap-3 sm:flex">
        <div>
          <h1 className="text-xl font-bold tracking-tight">Overview</h1>
          <p className="text-sm text-[var(--muted)]">
            {ov.anchor ? ov.periodLabel : 'Upload a statement to begin'}
          </p>
        </div>
        <div className="flex items-center gap-2">
          <NotificationBell
            items={notifications}
            unseen={notifUnseen}
            signature={notifSig}
            syncEntries={syncEntries}
            lastNotified={lastDigestPush}
          />
          <PeriodSelector
            monthDropdownOnly
            currentMonthDefault
            availableMonths={months_available}
          />
        </div>
      </div>

      <YearReportReminder year={reminderReportYear} />
      <ReportReminder month={reminderReportMonth} />
      <InvestmentReportReminder snapshotDate={investmentReportDue} />

      {plannedSplitAlerts.length > 0 && (
        <div className="mb-5">
          <PlannedSplitBanner alerts={plannedSplitAlerts} />
        </div>
      )}

      {dashboardProjects.length > 0 && (
        <div className="mb-5">
          <ProjectReminderBanner projects={dashboardProjects} />
        </div>
      )}

      {planNotices.length > 0 && (
        <div className="mb-5">
          <PlanNoticesBanner notices={planNotices} />
        </div>
      )}

      {renewalWarnings.length > 0 && (
        <div className="mb-5">
          <RenewalWarningBanner warnings={renewalWarnings} />
        </div>
      )}

      {pendingReviews.length > 0 && (
        <div className="mb-5">
          <TransferReview
            reviews={pendingReviews}
            funds={fundCards.map((c) => ({ id: c.summary.fund.id, name: c.summary.fund.name, emoji: c.summary.fund.emoji }))}
          />
        </div>
      )}

      {manualCloseMonth && (
        <div className="mb-5">
          <ManualMonthCloseBanner month={manualCloseMonth} />
        </div>
      )}

      {surplusPrompts.length > 0 && (
        <div className="mb-5">
          <SurplusAllocation prompts={surplusPrompts} />
        </div>
      )}

      {otherTxns.length > 0 && (
        <div className="mb-5">
          <OtherCategoryBanner
            transactions={otherTxns}
            month={exactMonth}
            categories={[...catRows]
              .sort((a, b) => a.name.localeCompare(b.name))
              .map((c) => ({ id: c.id, name: c.name, color: c.color }))}
            aiAvailable={aiSuggestAvailable}
          />
        </div>
      )}

      {/* Funding (§30): restricted money for one purpose — full width, near the top. */}
      {fundCards.length > 0 && (
        <div className="mb-5">
          <FundingWidget cards={fundCards} />
        </div>
      )}

      {!ov.hasData ? (
        <Card title="Get started">
          <p className="mb-4 text-sm text-[var(--muted)]">
            Upload your monthly credit-card CSV exports. We&apos;ll consolidate them, clean up
            merchant names, and surface where your money goes.
          </p>
          <UploadDialog />
          <EmptyHint>No transactions yet — your charts appear here after the first import.</EmptyHint>
        </Card>
      ) : (
        <div className="flex flex-col gap-5">
          {/* Total spend + per-category quick tiles */}
          <SpendSummaryGrid
            totalValue={formatCurrency(ov.gross)}
            totalCurrent={ov.gross}
            totalPrevious={ov.prevGross}
            totalHint={totalSpendHint}
            categoryCards={ov.categoryCards.map((c) => ({
              name: c.name,
              label: c.label,
              amount: c.amount,
              prevAmount: c.prevAmount,
              color: c.color,
              budget: recapCategoryAvg ? (recapCategoryAvg.get(c.name) ?? 0) : (goalByName.get(c.name) ?? 0),
              budgetKind: recapCategoryAvg ? 'average' : 'budget',
              href: `/transactions?category=${encodeURIComponent(c.name)}${month ? `&month=${month}` : ''}`,
              reportHref: `/category?name=${encodeURIComponent(c.name)}`,
            }))}
          />

          {/* A finished month: surplus, year target and discretionary, each on its own. */}
          {burndown && burndownMonth && recap && (
            <Card
              title="How did the month go?"
              action={
                <a href="/budget" className="text-xs text-[var(--muted)] hover:text-[var(--foreground)]">
                  goal from budget →
                </a>
              }
            >
              <MonthRecapCard
                recap={recap}
                data={burndown}
                monthIso={burndownMonth}
                periodLabel={ov.periodLabel}
                topCategories={recapTopCategories}
                unavoidableTotal={burndownUnavoidable.total}
              />
            </Card>
          )}

          {/* This month's pace — three glanceable panels, no day-by-day history. */}
          {burndown && burndownMonth && !recap && (
            <Card
              title="Where am I this month?"
              action={
                <a href="/budget" className="text-xs text-[var(--muted)] hover:text-[var(--foreground)]">
                  goal from budget →
                </a>
              }
            >
              <PaceSummary
                data={burndown}
                monthIso={burndownMonth}
                periodLabel={ov.periodLabel}
                newCharges={newCharges}
                unavoidableTotal={burndownUnavoidable.total}
              />
            </Card>
          )}

          {/* Year trajectory + what's in hand to close its gap. */}
          {budget.hasData && (
            <div className="grid grid-cols-1 gap-5 lg:grid-cols-3">
            <div className="lg:col-span-2">
            <Card
              title="Net trajectory (Year)"
              action={<span className="text-xs text-[var(--muted)]">cumulative net → Dec 31 target</span>}
            >
              <NetBudgetTrajectory
                labels={budget.monthly.labels}
                cumulativeNet={budget.monthly.cumulativeNet}
                currentIndex={budget.currentMonthIndex}
                completedBaseline={budget.completedBaseline}
                targetNet={budget.targetNet}
                monthsRemaining={budget.monthsRemaining}
                asOfDay={budget.anchorAsOfDay}
                daysInMonth={budget.anchorDaysInMonth}
                goalReturns={budget.monthly.goalReturns}
                onTrack={budget.completedBaseline + budget.monthsRemaining * (budget.income - budget.categories.reduce((s, c) => s + c.goal, 0)) >= budget.targetNet - 0.5}
                  />
                  <PlansOutstandingStrip plans={paymentPlanList} curMonth={planMonth} />
                </Card>
              </div>
              {/* Hidden once the prompt for this same month is up (its last day),
                  so the surplus isn't shown twice with two different asks. */}
              {pendingSurplus && !surplusPrompts.some((p) => p.month === pendingSurplus.month) && (
                <Card title="Available to give a job">
                  <PendingSurplusCard data={pendingSurplus} />
                </Card>
              )}
            </div>
          )}

          {/* Bills & recurring calendar — what's hitting this month and when */}
          {billCalendar && (
            <Card
              title="Bills calendar"
              action={
                <a href="/budget/bills" className="text-xs text-[var(--muted)] hover:text-[var(--foreground)]">
                  manage bills →
                </a>
              }
            >
              <BillsCalendar calendar={billCalendar} todayIso={todayIso} />
            </Card>
          )}

          {/* Goals summary — read-only mini view of /accounts */}
          <GoalsSummary goals={goalsSummary.goals} />

          {/* Cobalt points vs fee — the Rogers comparison lives on Accounts › Amex Cobalt */}
          {/* Card rewards read what the cards were really charged (raw rows) */}
          <CobaltOverviewCard
            cobalt={computeCobaltAnalysis(rawFlows, cardRewardCtx, { onlyOnCard: true })}
          />

          {/* Same idea for the Rogers Mastercard, priced on what it actually carries */}
          <RogersOverviewCard
            rogers={cashbackFromSpend(computeRogersCardSpend(rawFlows, cardRewardCtx))}
          />

          {/* Quick insights */}
          {allInsightCards.length > 0 && (
            <div>
              <h2 className="mb-2 text-sm font-semibold">Top insights</h2>
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3">
                {allInsightCards.map((c, i) => (
                  <InsightCard key={i} card={c} />
                ))}
              </div>
            </div>
          )}
        </div>
      )}
    </AppShell>
  )
}
