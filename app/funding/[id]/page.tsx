import Link from 'next/link'
import { notFound } from 'next/navigation'
import { AppShell, Card } from '@/app/components/AppShell'
import { FundPanel } from '@/app/components/FundingWidget'
import { FundForm, FundLedger, FundRules, FundSuggestions } from '@/app/components/FundingViews'
import { loadFundDetail, loadFundSuggestions, refreshFundLinks } from '@/app/actions/funds'
import { isDemoSession } from '@/app/lib/demo'

export const dynamic = 'force-dynamic'

/** One fund (BUSINESS_RULES.md §30): the full ledger, receipts, auto-tag rules and settings. */
export default async function FundPage({
  params,
  searchParams,
}: {
  params: Promise<{ id: string }>
  searchParams: Promise<Record<string, string | string[] | undefined>>
}) {
  const [{ id }, sp] = await Promise.all([params, searchParams])
  const fundId = Number(id)
  if (!Number.isInteger(fundId) || fundId <= 0) notFound()
  if (await isDemoSession()) notFound()
  await refreshFundLinks()
  const [detail, suggestions] = await Promise.all([loadFundDetail(fundId), loadFundSuggestions(fundId)])
  if (!detail) notFound()
  const f = detail.card.summary.fund

  return (
    <AppShell>
      <div className="mb-4 flex items-center justify-between gap-2">
        <Link href="/funding" className="text-sm text-[var(--muted)] hover:text-[var(--foreground)]">
          ← Funding
        </Link>
        {f.archived && <span className="rounded bg-[var(--surface-2)] px-2 py-0.5 text-xs text-[var(--muted)]">archived</span>}
      </div>
      <div className="flex flex-col gap-5">
        <FundPanel card={detail.card} showOpen={false} />

        <Card title="Fund ledger">
          <FundLedger detail={detail} onlyMissing={sp.show === 'missing'} />
        </Card>

        {suggestions.length > 0 && (
          <Card title="More like this?">
            <FundSuggestions fundId={f.id} fundName={f.name} suggestions={suggestions} />
          </Card>
        )}

        <Card title="Auto-tag rules">
          <FundRules fundId={f.id} rules={detail.rules} others={detail.others} />
        </Card>

        <Card title="Fund settings">
          <FundForm
            fundId={f.id}
            archived={f.archived}
            initial={{
              name: f.name,
              emoji: f.emoji,
              color: f.color,
              approvedTotal: f.approvedTotal != null ? String(f.approvedTotal) : '',
              startDate: f.startDate,
              spendBy: f.spendBy ?? '',
              retentionYears: String(f.retentionYears),
              heldIn: f.heldIn,
              note: detail.note ?? '',
            }}
          />
        </Card>
      </div>
    </AppShell>
  )
}
