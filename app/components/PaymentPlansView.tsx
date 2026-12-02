import Link from 'next/link'
import { Card } from '@/app/components/AppShell'
import { PlanProgress, PlanStateBadge, ScheduleStrip } from '@/app/components/PaymentPlanBits'
import { PlanNoticesBanner } from '@/app/components/PlanNoticesBanner'
import type { PlanNotice, PlanSummary } from '@/app/actions/payment-plans'
import { addMonthsYm, monthLabel, money } from '@/app/lib/payment-plans'
import { formatCurrency } from '@/app/lib/format'

/**
 * The /plans list (BUSINESS_RULES.md §29): what's still to count across plans,
 * then one card per plan — progress, monthly amount, months left, end date,
 * category. Server-rendered; the cards are links to each plan.
 */
export function PaymentPlansView({
  plans,
  curMonth,
  notices,
}: {
  plans: PlanSummary[]
  curMonth: string
  notices: PlanNotice[]
}) {
  const live = plans.filter((p) => p.state === 'active' || p.state === 'scheduled' || p.state === 'paused')
  const done = plans.filter((p) => p.state === 'complete' || p.state === 'empty')
  const outstanding = plans.reduce((s, p) => s + Math.max(0, p.remaining), 0)
  const thisMonth = plans.reduce((s, p) => s + p.thisMonth, 0)
  const next = addMonthsYm(curMonth, 1)
  const nextMonthTotal = plans.reduce((s, p) => s + (p.strip.find((m) => m.month === next)?.total ?? 0), 0)

  return (
    <div className="flex flex-col gap-5">
      <div className="flex flex-col gap-1">
        <h1 className="text-xl font-bold tracking-tight">Payment plans</h1>
        <p className="text-sm text-[var(--muted)]">
          A big purchase, counted over the months it belongs to instead of the month you paid it. The card is paid
          as normal — the plan only decides when it counts in your budget.
        </p>
      </div>

      {notices.length > 0 && <PlanNoticesBanner notices={notices} />}

      {plans.length === 0 ? (
        <EmptyPlans />
      ) : (
        <>
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
            <SummaryTile
              label="Still to count"
              value={formatCurrency(outstanding)}
              hint={`${live.length} active plan${live.length === 1 ? '' : 's'} — already spent, counted over the coming months`}
              strong
            />
            <SummaryTile
              label={`${monthLabel(curMonth)}`}
              value={formatCurrency(thisMonth)}
              hint="what plans count this month"
            />
            <SummaryTile
              label={monthLabel(addMonthsYm(curMonth, 1))}
              value={formatCurrency(nextMonthTotal)}
              hint="what plans will count next month"
            />
          </div>

          {live.length > 0 && (
            <Card title="Active plans" action={<NewPlanHint />}>
              <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
                {live.map((p) => (
                  <PlanCard key={p.id} p={p} curMonth={curMonth} />
                ))}
              </div>
            </Card>
          )}

          {done.length > 0 && (
            <Card title="Finished plans">
              <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
                {done.map((p) => (
                  <PlanCard key={p.id} p={p} curMonth={curMonth} muted />
                ))}
              </div>
            </Card>
          )}
          {live.length === 0 && (
            <p className="text-center text-sm text-[var(--muted)]">
              Nothing left to count. <NewPlanHint />
            </p>
          )}
        </>
      )}
    </div>
  )
}

function SummaryTile({ label, value, hint, strong = false }: { label: string; value: string; hint: string; strong?: boolean }) {
  return (
    <div className={strong ? 'hero-stat p-4' : 'card p-4'}>
      <div className={`text-xs font-medium ${strong ? 'hero-muted' : 'text-[var(--muted)]'}`}>{label}</div>
      <div className="font-display mt-1 text-2xl font-bold tabular-nums">{value}</div>
      <div className={`mt-1 text-xs ${strong ? 'hero-muted' : 'text-[var(--muted)]'}`}>{hint}</div>
    </div>
  )
}

function NewPlanHint() {
  return (
    <Link href="/transactions" className="text-xs text-[var(--muted)] hover:text-[var(--foreground)]">
      + new plan from Activity →
    </Link>
  )
}

function PlanCard({ p, curMonth, muted = false }: { p: PlanSummary; curMonth: string; muted?: boolean }) {
  const pctPaid = p.principal > 0 ? Math.round((p.paidToDate / p.principal) * 100) : 0
  const terms =
    p.state === 'paused'
      ? `Paused · ${formatCurrency(p.remaining)} left`
      : p.state === 'complete'
        ? `Paid off${p.endMonth ? ` · last payment ${monthLabel(p.endMonth)}` : ''}`
        : p.state === 'empty'
          ? 'No charges in it'
          : `${p.regularPayment != null ? `${money(p.regularPayment)}/mo` : '—'} · ${p.monthsLeft} month${p.monthsLeft === 1 ? '' : 's'} left${p.endMonth ? ` · ends ${monthLabel(p.endMonth)}` : ''}`
  return (
    <Link
      href={`/plans/${p.id}`}
      className={`card card-lift flex flex-col gap-3 p-4 ${muted ? 'opacity-75' : ''}`}
      aria-label={`${p.name}: ${terms}`}
    >
      <div className="flex items-start justify-between gap-3">
        <div className="flex min-w-0 items-center gap-2">
          <span
            className="grid h-9 w-9 shrink-0 place-items-center rounded-xl text-lg"
            style={{ background: `color-mix(in srgb, ${p.categoryColor} 18%, transparent)` }}
            aria-hidden="true"
          >
            {p.emoji}
          </span>
          <div className="min-w-0">
            <div className="truncate font-semibold">{p.name}</div>
            <div className="flex flex-wrap items-center gap-1.5 text-xs text-[var(--muted)]">
              <span className="inline-flex items-center gap-1">
                <span className="h-2 w-2 rounded-full" style={{ background: p.categoryColor }} aria-hidden="true" />
                {p.categoryName}
              </span>
              {p.projectName && <span>· 🔗 {p.projectName}</span>}
            </div>
          </div>
        </div>
        <PlanStateBadge state={p.state} startMonth={p.startMonth} />
      </div>
      <div>
        <div className="mb-1.5 flex items-baseline justify-between gap-2 text-sm">
          <span>
            <span className="font-semibold tabular-nums">{formatCurrency(p.paidToDate)}</span>
            <span className="text-[var(--muted)]"> of {formatCurrency(p.principal)} counted</span>
          </span>
          <span className="text-xs tabular-nums text-[var(--muted)]">{pctPaid}%</span>
        </div>
        <PlanProgress paid={p.paidToDate} total={p.principal} color={p.categoryColor} thisMonth={p.thisMonth} />
      </div>
      <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
        <span className="text-[var(--foreground)]">{terms}</span>
        {p.coveredByGoals > 0 && (
          <span className="text-[var(--muted)]">+ {formatCurrency(p.coveredByGoals)} paid by goals</span>
        )}
      </div>
      {!muted && p.state !== 'empty' && p.nextPayment && (
        <PlanMiniStrip p={p} curMonth={curMonth} />
      )}
    </Link>
  )
}

/** A tiny "here's where we are" strip — counted months solid, coming ones outlined. */
function PlanMiniStrip({ p, curMonth }: { p: PlanSummary; curMonth: string }) {
  return <ScheduleStrip months={p.strip} color={p.categoryColor} curMonth={curMonth} compact />
}

function EmptyPlans() {
  return (
    <Card title="Active plans">
      <div className="flex flex-col items-center gap-4 py-6 text-center">
        <span className="grid h-12 w-12 place-items-center rounded-full bg-[var(--surface-2)] text-2xl" aria-hidden="true">
          💳
        </span>
        <div className="max-w-md">
          <p className="font-semibold">No payment plans yet</p>
          <p className="mt-1 text-sm text-[var(--muted)]">
            Bought something big that belongs to later months — a trip next year, a new appliance? Spread it so the
            month you paid doesn’t look like a disaster, and every month it belongs to carries its share.
          </p>
        </div>
        <ol className="flex flex-col gap-1 text-left text-sm text-[var(--muted)]">
          <li>1. Open Activity and tap <strong className="text-[var(--foreground)]">Select</strong>.</li>
          <li>2. Tick the charges (flight, hotel, deposit…).</li>
          <li>
            3. Tap <strong className="text-[var(--foreground)]">💳 Move to payment plan</strong> and choose how to pay.
          </li>
        </ol>
        <Link
          href="/transactions"
          className="rounded-lg bg-[var(--accent)] px-4 py-2 text-sm font-semibold text-[var(--accent-fg)]"
        >
          Go to Activity
        </Link>
      </div>
    </Card>
  )
}
