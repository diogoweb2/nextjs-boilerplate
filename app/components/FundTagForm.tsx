'use client'

import Link from 'next/link'
import { useEffect, useState, useTransition } from 'react'
import { useRouter } from 'next/navigation'
import { formatCurrency, formatShortDate } from '@/app/lib/format'
import { previewFundTag, tagFundTransaction, untagFundItem, type TagPreview } from '@/app/actions/funds'
import { ReceiptAttach } from '@/app/components/ReceiptAttach'

/** An active fund for the pickers (BUSINESS_RULES.md §30). */
export type FundOption = { id: number; name: string; emoji: string; startDate: string; spendBy: string | null }

/** A transaction's fund tag, for the Activity badge and editor. */
export type FundTag = {
  itemId: number
  fundId: number
  name: string
  emoji: string
  role: 'funding' | 'spend'
  receipts: number
  needsReview: boolean
  purpose: string | null
  covered: number
}

const INPUT =
  'rounded-lg border border-[var(--border)] bg-[var(--surface)] px-2 py-1 text-xs placeholder:text-[var(--muted)] focus:outline-none focus:ring-1 focus:ring-[var(--accent)]'

/** Row badge: which fund, and whether its receipt is still missing. */
export function FundBadge({ tag }: { tag: FundTag }) {
  const missing = tag.role === 'spend' && tag.receipts === 0
  return (
    <Link
      href={`/funding/${tag.fundId}`}
      onClick={(e) => e.stopPropagation()}
      title={
        tag.role === 'funding'
          ? `${tag.name} money — not counted as income`
          : `Paid by ${tag.name} — not counted as your spending${missing ? '. The receipt is missing.' : ''}`
      }
      className={`shrink-0 rounded px-1 text-[10px] font-semibold hover:underline ${
        missing ? 'bg-[var(--negative)]/15 text-[var(--negative)]' : 'bg-blue-500/15 text-blue-500'
      }`}
    >
      {tag.emoji} {tag.name}
      {tag.role === 'funding' ? ' money' : missing ? ' · 📎 receipt missing' : ` · 📎 ${tag.receipts}`}
      {tag.needsReview ? ' · auto — check' : ''}
    </Link>
  )
}

/** Editor buttons for a tagged row: attach a receipt, untag. */
export function FundTaggedActions({ tag }: { tag: FundTag }) {
  const router = useRouter()
  const [pending, startTransition] = useTransition()
  const [error, setError] = useState<string | null>(null)
  return (
    <>
      {tag.role === 'spend' && (
        <ReceiptAttach itemId={tag.itemId} compact urgent={tag.receipts === 0} label={tag.receipts === 0 ? '📎 Attach receipt' : '📎 Add another receipt'} />
      )}
      <button
        type="button"
        disabled={pending}
        onClick={() =>
          startTransition(async () => {
            setError(null)
            try {
              await untagFundItem(tag.itemId)
              router.refresh()
            } catch (e) {
              setError(e instanceof Error ? e.message : 'Could not untag it.')
            }
          })
        }
        className="rounded-md px-2 py-1 text-xs font-medium text-[var(--muted)] hover:bg-[var(--surface-2)]"
      >
        ↩ Not {tag.name}
      </button>
      {error && <span className="text-[11px] text-[var(--negative)]">{error}</span>}
    </>
  )
}

/**
 * "Mark as <fund>": pick the fund, say what it paid for, optionally remember
 * the provider so its next charges are tagged by themselves — then attach the
 * receipt right away.
 */
export function FundTagForm({
  txnId,
  funds,
  onCancel,
}: {
  txnId: number
  funds: FundOption[]
  onCancel: () => void
}) {
  const router = useRouter()
  const [pending, startTransition] = useTransition()
  const [preview, setPreview] = useState<TagPreview | null>(null)
  const [fundId, setFundId] = useState<number>(funds[0]?.id ?? 0)
  const [purpose, setPurpose] = useState('')
  const [autoTag, setAutoTag] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [tagged, setTagged] = useState<{ itemId: number; role: 'funding' | 'spend' } | null>(null)

  useEffect(() => {
    let alive = true
    previewFundTag(txnId).then((p) => {
      if (!alive) return
      setPreview(p)
      if (p.ok && p.inWindow.length && !p.inWindow.includes(fundId)) setFundId(p.inWindow[0])
    })
    return () => {
      alive = false
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [txnId])

  const fund = funds.find((f) => f.id === fundId)

  if (tagged) {
    return (
      <div className="animate-in ml-4 flex flex-wrap items-center gap-2 rounded-lg bg-blue-500/10 px-3 py-2 text-xs">
        <span className="font-medium">
          ✓ Tagged to {fund?.emoji} {fund?.name}.
        </span>
        {tagged.role === 'spend' ? (
          <>
            <span className="text-[var(--muted)]">Now the receipt:</span>
            <ReceiptAttach itemId={tagged.itemId} compact urgent label="📎 Attach receipt" />
          </>
        ) : (
          <span className="text-[var(--muted)]">It no longer counts as income.</span>
        )}
        <button type="button" onClick={onCancel} className="ml-auto text-[var(--muted)] hover:text-[var(--foreground)]">
          Done
        </button>
      </div>
    )
  }

  const submit = () =>
    startTransition(async () => {
      setError(null)
      try {
        const res = await tagFundTransaction({ txnId, fundId, purpose, autoTag })
        setTagged(res)
        router.refresh()
      } catch (e) {
        setError(e instanceof Error ? e.message : 'Could not tag it.')
      }
    })

  return (
    <div className="animate-in ml-4 flex flex-col gap-2 rounded-lg border border-blue-500/40 bg-blue-500/5 px-3 py-2.5 text-xs">
      {preview == null ? (
        <span className="text-[var(--muted)]">Checking…</span>
      ) : !preview.ok ? (
        <span className="text-[var(--negative)]">{preview.reason}</span>
      ) : (
        <>
          <div className="flex flex-wrap items-center gap-2">
            <span className="font-medium">
              {preview.role === 'funding' ? 'Fund money that arrived' : 'Paid by the fund'} —{' '}
              {preview.merchantName} {formatCurrency(Math.abs(preview.amount))} · {formatShortDate(preview.txnDate)}
            </span>
            {funds.length > 1 && (
              <select value={fundId} onChange={(e) => setFundId(Number(e.target.value))} className={INPUT}>
                {funds.map((f) => (
                  <option key={f.id} value={f.id}>
                    {f.emoji} {f.name}
                  </option>
                ))}
              </select>
            )}
          </div>
          {fund && !preview.inWindow.includes(fund.id) && (
            <span className="text-[var(--warning)]">
              ⚠️ This date is outside {fund.name}’s spending window ({formatShortDate(fund.startDate)}
              {fund.spendBy ? ` – ${formatShortDate(fund.spendBy)}` : ''}).
            </span>
          )}
          {preview.role === 'spend' && (
            <input
              value={purpose}
              onChange={(e) => setPurpose(e.target.value)}
              placeholder="What was it for? e.g. speech therapy, camp, equipment"
              className={`${INPUT} w-full`}
              maxLength={120}
            />
          )}
          <label className="flex items-start gap-2 text-[var(--muted)]">
            <input
              type="checkbox"
              checked={autoTag && !preview.ruleExists}
              disabled={preview.ruleExists}
              onChange={(e) => setAutoTag(e.target.checked)}
              className="mt-0.5 h-3.5 w-3.5 accent-[var(--accent)]"
            />
            <span>
              {preview.ruleExists ? 'Already remembered: ' : 'Always tag '}
              <strong className="text-[var(--foreground)]">{preview.ruleText}</strong> to {fund?.name ?? 'this fund'} (you confirm each one).
            </span>
          </label>
          <div className="flex items-center justify-end gap-2">
            {error && <span className="mr-auto text-[var(--negative)]">{error}</span>}
            <button type="button" onClick={onCancel} className="px-2 py-1 text-[var(--muted)] hover:text-[var(--foreground)]">
              Cancel
            </button>
            <button
              type="button"
              disabled={pending || !fundId}
              onClick={submit}
              className="rounded-lg bg-[var(--accent)] px-3 py-1 font-medium text-[var(--accent-fg)] disabled:opacity-40"
            >
              {pending ? 'Saving…' : `${fund?.emoji ?? '💙'} Mark as ${fund?.name ?? 'fund'}`}
            </button>
          </div>
        </>
      )}
      {preview != null && !preview.ok && (
        <button type="button" onClick={onCancel} className="self-end px-2 py-1 text-[var(--muted)] hover:text-[var(--foreground)]">
          Close
        </button>
      )}
    </div>
  )
}
