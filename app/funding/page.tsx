import Link from 'next/link'
import { eq } from 'drizzle-orm'
import { db } from '@/db'
import { merchants, transactions } from '@/db/schema'
import { AppShell, Card, EmptyHint } from '@/app/components/AppShell'
import { FundingWidget } from '@/app/components/FundingWidget'
import { FundForm, FundListLink } from '@/app/components/FundingViews'
import { loadFundCards, refreshFundLinks } from '@/app/actions/funds'
import { isDemoSession } from '@/app/lib/demo'
import { defaultSpendBy } from '@/app/lib/funds'
import { torontoTodayIso } from '@/app/lib/anchor'

export const dynamic = 'force-dynamic'

/**
 * Funding (BUSINESS_RULES.md §30): money a program gives for one purpose. Each
 * fund tracks what arrived, what it paid for, the receipts, and the deadline —
 * all kept out of the household's own income and spending.
 */
export default async function FundingPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>
}) {
  const sp = await searchParams
  const demo = await isDemoSession()
  if (!demo) await refreshFundLinks()
  const cards = await loadFundCards({ includeArchived: true })
  const active = cards.filter((c) => !c.summary.fund.archived)
  const archived = cards.filter((c) => c.summary.fund.archived)

  // "Program funding…" from the deposit prompt: prefill from that deposit.
  const txnId = Number(typeof sp.txn === 'string' ? sp.txn : NaN)
  const fromTxn =
    !demo && Number.isInteger(txnId) && txnId > 0
      ? (
          await db
            .select({
              id: transactions.id,
              date: transactions.txnDate,
              amount: transactions.amount,
              label: merchants.name,
              source: transactions.source,
            })
            .from(transactions)
            .innerJoin(merchants, eq(transactions.merchantId, merchants.id))
            .where(eq(transactions.id, txnId))
            .limit(1)
        ).map((t) => ({ ...t, amount: Number(t.amount) }))[0] ?? null
      : null
  const showNew = sp.new === '1' || cards.length === 0
  const start = fromTxn?.date ?? torontoTodayIso()

  return (
    <AppShell>
      <div className="mb-5">
        <h1 className="text-xl font-bold tracking-tight">Funding</h1>
        <p className="text-sm text-[var(--muted)]">
          Money given for one purpose — it must be spent on it and proven with receipts. It never counts as your income or
          your spending, and what’s unspent is held back from your emergency fund.
        </p>
      </div>

      {demo ? (
        <Card>
          <EmptyHint>Funding isn’t part of the demo.</EmptyHint>
        </Card>
      ) : (
        <div className="flex flex-col gap-5">
          {active.length > 0 && <FundingWidget cards={active} />}

          {showNew && (
            <Card title="New fund">
              <FundForm
                fromTxn={fromTxn}
                initial={{
                  name: '',
                  emoji: '💙',
                  color: '#3b82f6',
                  approvedTotal: '',
                  startDate: start,
                  spendBy: defaultSpendBy(start),
                  retentionYears: '7',
                  // The deposit's own account, when it came from a tracked chequing account.
                  heldIn: fromTxn?.source === 'tangerine' ? 'tangerine' : 'scotia',
                  note: '',
                }}
              />
            </Card>
          )}

          {!showNew && (
            <Link
              href="/funding?new=1"
              className="self-start rounded-lg border border-[var(--border)] px-3 py-1.5 text-sm font-medium hover:bg-[var(--surface-2)]"
            >
              + New fund (a renewal or another program)
            </Link>
          )}

          {archived.length > 0 && (
            <Card title="Archived funds">
              <div className="flex flex-col">
                {archived.map((c) => (
                  <FundListLink key={c.summary.fund.id} id={c.summary.fund.id} emoji={c.summary.fund.emoji} name={c.summary.fund.name} archived />
                ))}
              </div>
            </Card>
          )}

          <Card title="How funding works">
            <ol className="ml-4 flex list-decimal flex-col gap-1.5 text-sm text-[var(--muted)]">
              <li>
                <strong className="text-[var(--foreground)]">Money arrives</strong> — on the dashboard prompt pick the fund (or mark the
                deposit on Activity). It leaves your income; the unspent part is held back from your emergency fund and safe-to-move.
              </li>
              <li>
                <strong className="text-[var(--foreground)]">Mark what it paid for</strong> — on Activity open the charge and tap “Mark
                as …”. Keep “Always tag” on and that provider’s next charges are tagged by themselves.
              </li>
              <li>
                <strong className="text-[var(--foreground)]">Attach the receipt</strong> — photo or PDF. Until then the charge shows
                “📎 receipt missing” on the dashboard, the bell and the daily digest.
              </li>
              <li>
                <strong className="text-[var(--foreground)]">Only part of a charge?</strong> Split it on Activity first, then mark the
                fund part.
              </li>
              <li>
                <strong className="text-[var(--foreground)]">Records</strong> — receipts live in the app’s database and the weekly backup
                copies every receipt plus the expense report to Google Drive (never pruned).
              </li>
            </ol>
          </Card>
        </div>
      )}
    </AppShell>
  )
}
