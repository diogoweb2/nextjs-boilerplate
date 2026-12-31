'use client'

import Link from 'next/link'
import { useState, useTransition } from 'react'
import { useRouter } from 'next/navigation'
import { formatAgo, formatCurrency, formatCurrencyCompact, formatLongDate, formatShortDate } from '@/app/lib/format'
import { confirmFundItem, untagFundItem, type FundCard, type FundItemView } from '@/app/actions/funds'
import { ReceiptAttach } from '@/app/components/ReceiptAttach'

/**
 * Dashboard Funding card (BUSINESS_RULES.md §30) — one per active fund, near
 * the top so anyone in the family can run it: what's left, the deadline, the
 * monthly pace needed, and the two jobs that matter — attach missing receipts
 * and confirm auto-tagged charges.
 */
export function FundingWidget({ cards }: { cards: FundCard[] }) {
  if (cards.length === 0) return null
  return (
    <section id="funding" className="flex scroll-mt-20 flex-col gap-4">
      {cards.map((c) => (
        <FundPanel key={c.summary.fund.id} card={c} />
      ))}
    </section>
  )
}

const MAX_ROWS = 5

export function FundPanel({ card, showOpen = true }: { card: FundCard; showOpen?: boolean }) {
  const s = card.summary
  const f = s.fund
  const cap = Math.max(s.approved ?? 0, s.received)
  const missing = card.missing
  const review = card.review

  return (
    <div className="card animate-in overflow-hidden p-0" style={{ borderTop: `4px solid ${f.color}` }}>
      <div className="p-4 sm:p-5">
        {/* Header */}
        <div className="mb-3 flex flex-wrap items-start justify-between gap-2">
          <h2 className="flex items-center gap-2 text-base font-semibold tracking-tight">
            <span className="text-2xl leading-none">{f.emoji}</span>
            {f.name}
            {s.notStarted && (
              <span className="rounded bg-[var(--surface-2)] px-1.5 py-0.5 text-[10px] uppercase tracking-wide text-[var(--muted)]">
                starts {formatShortDate(f.startDate)}
              </span>
            )}
          </h2>
          <div className="flex items-center gap-3 text-xs">
            {f.spendBy && (
              <span className={s.ended ? 'font-medium text-[var(--negative)]' : 'text-[var(--muted)]'}>
                {s.ended
                  ? `Window ended ${formatLongDate(f.spendBy)}`
                  : `Spend by ${formatLongDate(f.spendBy)} · ${s.daysLeft} day${s.daysLeft === 1 ? '' : 's'} left`}
              </span>
            )}
            {showOpen && (
              <Link href={`/funding/${f.id}`} className="font-medium text-[var(--accent)] hover:underline">
                Open →
              </Link>
            )}
          </div>
        </div>

        {/* Headline */}
        <div className="grid gap-4 sm:grid-cols-[1fr_auto] sm:items-end">
          <div>
            <p className="text-xs uppercase tracking-wide text-[var(--muted)]">Left to spend</p>
            <p className="text-4xl font-bold tabular-nums">{formatCurrency(s.leftToSpend)}</p>
            <p className="mt-0.5 text-xs text-[var(--muted)]">
              of {formatCurrency(cap)} {s.approved != null ? 'approved' : 'received'} · {Math.round(s.spentPct)}% used
            </p>
          </div>
          <div className="grid grid-cols-3 gap-3 text-right text-xs">
            <Stat label="Received" value={formatCurrencyCompact(s.received)} />
            <Stat label="Spent" value={formatCurrencyCompact(s.spent)} />
            <Stat label="To come" value={s.toCome != null ? formatCurrencyCompact(s.toCome) : '—'} />
          </div>
        </div>
        <div className="mt-3 h-2.5 overflow-hidden rounded-full bg-[var(--surface-2)]">
          <div className="h-full rounded-full transition-all" style={{ width: `${s.spentPct}%`, background: f.color }} />
        </div>

        {/* Pace */}
        <div className="mt-3 flex flex-col gap-1 text-xs text-[var(--muted)]">
          {s.perMonthToFinish != null && s.leftToSpend > 0 && (
            <p>
              Spend about <strong className="text-[var(--foreground)]">{formatCurrencyCompact(s.perMonthToFinish)}/month</strong> to use it all
              {f.spendBy ? ` by ${formatShortDate(f.spendBy)}` : ''}.
              {s.pacePerMonth != null && <> Lately: {formatCurrencyCompact(s.pacePerMonth)}/month.</>}
            </p>
          )}
          {s.projectedUnused != null && s.projectedUnused >= 100 && s.pacePerMonth != null && (
            <p className="font-medium text-[var(--warning)]">
              ⚠️ At this pace about {formatCurrencyCompact(s.projectedUnused)} would go unused by the deadline.
            </p>
          )}
          {s.cashOnHand < -0.005 && (
            <p>
              You’ve fronted {formatCurrency(-s.cashOnHand)} of your own money — the next payment from the program covers it.
            </p>
          )}
          {s.overflow > 0.005 && (
            <p className="text-[var(--warning)]">
              {formatCurrency(s.overflow)} of tagged charges is past what the fund covers — it counts as your normal spending.
            </p>
          )}
        </div>

        {/* Missing receipts — the main job */}
        {missing.length > 0 ? (
          <div className="mt-4 rounded-xl border-2 border-[var(--negative)]/60 bg-[var(--negative)]/5 p-3">
            <p className="mb-2 text-sm font-semibold text-[var(--negative)]">
              📎 {missing.length} receipt{missing.length === 1 ? '' : 's'} missing — attach {missing.length === 1 ? 'it' : 'them'} now
            </p>
            <ul className="flex flex-col divide-y divide-[var(--border)]">
              {missing.slice(0, MAX_ROWS).map((i) => (
                <li key={i.id} className="flex items-center justify-between gap-3 py-2">
                  <ItemLine item={i} />
                  <ReceiptAttach itemId={i.id} label="📎 Attach" compact urgent />
                </li>
              ))}
            </ul>
            {missing.length > MAX_ROWS && (
              <Link href={`/funding/${f.id}?show=missing`} className="mt-1 inline-block text-xs font-medium text-[var(--negative)] hover:underline">
                and {missing.length - MAX_ROWS} more →
              </Link>
            )}
          </div>
        ) : (
          s.itemCount > 0 && (
            <p className="mt-4 rounded-lg bg-[var(--positive)]/10 px-3 py-2 text-xs font-medium text-[var(--positive)]">
              ✓ Every charge has its receipt.
            </p>
          )
        )}

        {/* Auto-tagged — waiting for a yes */}
        {review.length > 0 && (
          <div className="mt-3 rounded-xl border border-[var(--warning)]/60 bg-[var(--warning)]/5 p-3">
            <p className="mb-2 text-sm font-semibold">
              ✨ {review.length} auto-tagged — is {review.length === 1 ? 'this' : 'each'} {f.name}?
            </p>
            <ul className="flex flex-col divide-y divide-[var(--border)]">
              {review.slice(0, MAX_ROWS).map((i) => (
                <ReviewLine key={i.id} item={i} fundName={f.name} />
              ))}
            </ul>
          </div>
        )}

        {/* Recent */}
        {card.recent.length > 0 && (
          <details className="mt-3 text-xs">
            <summary className="cursor-pointer text-[var(--muted)] hover:text-[var(--foreground)]">Recent activity</summary>
            <ul className="mt-2 flex flex-col divide-y divide-[var(--border)]">
              {card.recent.map((i) => (
                <li key={i.id} className="flex items-center justify-between gap-3 py-1.5">
                  <ItemLine item={i} />
                  <span className="text-[var(--muted)]">
                    {i.role === 'funding' ? '💰 arrived' : i.receipts.length ? `📎 ${i.receipts.length}` : '📎 missing'}
                  </span>
                </li>
              ))}
            </ul>
          </details>
        )}

        {s.itemCount === 0 && (
          <p className="mt-4 rounded-lg bg-[var(--surface-2)] px-3 py-2 text-xs text-[var(--muted)]">
            Nothing tagged yet. On <Link href="/transactions" className="font-medium text-[var(--accent)]">Activity</Link>, open a
            charge and tap <strong>{f.emoji} Mark as {f.name}</strong> — tick “always” and that provider is tagged by itself next time.
          </p>
        )}
      </div>

      {/* Footer: records + backup */}
      <div className="flex flex-wrap items-center justify-between gap-2 border-t border-[var(--border)] bg-[var(--surface-2)]/60 px-4 py-2 text-[11px] text-[var(--muted)] sm:px-5">
        <span>
          🗂️ {s.receiptCount} receipt{s.receiptCount === 1 ? '' : 's'} · keep records until {formatLongDate(s.keepUntil)}
        </span>
        <span>
          {card.lastBackupAt
            ? `☁️ Copied to Google Drive ${formatAgo(card.lastBackupAt)}`
            : s.receiptCount > 0
              ? '☁️ Not in Google Drive yet — next backup copies them'
              : '☁️ Receipts are copied to Google Drive with the weekly backup'}
          {card.lastBackupAt && card.notBackedUp > 0 ? ` · ${card.notBackedUp} new waiting` : ''}
        </span>
      </div>
    </div>
  )
}

function Stat({ label, value }: { label: string; value: string }) {
  return (
    <div>
      <p className="text-[10px] uppercase tracking-wide text-[var(--muted)]">{label}</p>
      <p className="text-sm font-semibold tabular-nums">{value}</p>
    </div>
  )
}

function ItemLine({ item }: { item: FundItemView }) {
  return (
    <span className="min-w-0 text-xs">
      <span className="text-[var(--muted)]">{formatShortDate(item.txnDate)}</span>{' '}
      <span className="font-medium">{item.label}</span>{' '}
      <span className="tabular-nums">{formatCurrency(Math.abs(item.amount))}</span>
      {item.purpose && <span className="text-[var(--muted)]"> · {item.purpose}</span>}
      {item.transactionId == null && <span className="text-[var(--warning)]"> · bank row missing</span>}
    </span>
  )
}

function ReviewLine({ item, fundName }: { item: FundItemView; fundName: string }) {
  const router = useRouter()
  const [pending, startTransition] = useTransition()
  const [error, setError] = useState<string | null>(null)
  const run = (fn: () => Promise<void>) =>
    startTransition(async () => {
      setError(null)
      try {
        await fn()
        router.refresh()
      } catch (e) {
        setError(e instanceof Error ? e.message : 'Something went wrong.')
      }
    })
  return (
    <li className={`flex flex-wrap items-center justify-between gap-2 py-2 ${pending ? 'opacity-50' : ''}`}>
      <ItemLine item={item} />
      <span className="flex items-center gap-1.5">
        <button
          type="button"
          disabled={pending}
          onClick={() => run(() => confirmFundItem(item.id))}
          className="rounded-lg bg-[var(--accent)] px-2 py-1 text-xs font-medium text-[var(--accent-fg)]"
        >
          ✓ Yes
        </button>
        <button
          type="button"
          disabled={pending}
          onClick={() => run(() => untagFundItem(item.id))}
          className="rounded-lg border border-[var(--border)] px-2 py-1 text-xs text-[var(--muted)] hover:text-[var(--foreground)]"
        >
          Not {fundName}
        </button>
      </span>
      {error && <span className="w-full text-right text-[11px] text-[var(--negative)]">{error}</span>}
    </li>
  )
}
