'use client'

import Link from 'next/link'
import { useState, useTransition } from 'react'
import { useRouter } from 'next/navigation'
import { formatCurrency, formatLongDate, formatShortDate } from '@/app/lib/format'
import {
  confirmFundItem,
  copyFundRules,
  createFund,
  deleteFundReceipt,
  deleteFundRule,
  tagFundTransaction,
  untagFundItem,
  updateFund,
  updateFundItem,
  type FundDetail,
  type FundItemView,
  type FundRuleView,
} from '@/app/actions/funds'
import { ReceiptAttach } from '@/app/components/ReceiptAttach'

/**
 * Funding pages (BUSINESS_RULES.md §30): the fund form, the full ledger with
 * receipts, the auto-tag rules and "more like this" suggestions.
 */

const INPUT =
  'w-full rounded-lg border border-[var(--border)] bg-[var(--surface)] px-2.5 py-1.5 text-sm placeholder:text-[var(--muted)] focus:outline-none focus:ring-1 focus:ring-[var(--accent)]'

function useRun() {
  const router = useRouter()
  const [pending, startTransition] = useTransition()
  const [error, setError] = useState<string | null>(null)
  const run = (fn: () => Promise<unknown>, after?: (r: unknown) => void) =>
    startTransition(async () => {
      setError(null)
      try {
        const r = await fn()
        if (after) after(r)
        router.refresh()
      } catch (e) {
        setError(e instanceof Error ? e.message : 'Something went wrong.')
      }
    })
  return { pending, error, run }
}

// ---------------------------------------------------------------------------
// Fund form (create / edit)
// ---------------------------------------------------------------------------

export type FundFormValues = {
  name: string
  emoji: string
  color: string
  approvedTotal: string
  startDate: string
  spendBy: string
  retentionYears: string
  heldIn: 'scotia' | 'tangerine' | 'elsewhere'
  note: string
}

const COLORS = ['#3b82f6', '#8b5cf6', '#10b981', '#f59e0b', '#ec4899', '#06b6d4']

export function FundForm({
  fundId,
  initial,
  fromTxn,
  archived,
}: {
  fundId?: number
  initial: FundFormValues
  /** Creating from a deposit: it becomes the fund's first payment. */
  fromTxn?: { id: number; date: string; amount: number; label: string } | null
  archived?: boolean
}) {
  const router = useRouter()
  const [v, setV] = useState<FundFormValues>(initial)
  const { pending, error, run } = useRun()
  const [saved, setSaved] = useState(false)
  const set = (patch: Partial<FundFormValues>) => {
    setSaved(false)
    setV((cur) => ({ ...cur, ...patch }))
  }

  const payload = () => ({
    name: v.name,
    emoji: v.emoji,
    color: v.color,
    approvedTotal: v.approvedTotal.trim() === '' ? null : Number(v.approvedTotal.replace(/[$,\s]/g, '')),
    startDate: v.startDate,
    spendBy: v.spendBy || null,
    retentionYears: Number(v.retentionYears),
    heldIn: v.heldIn,
    note: v.note,
  })

  const submit = () => {
    if (fundId) {
      run(() => updateFund(fundId, payload()), () => setSaved(true))
    } else {
      run(
        () => createFund({ ...payload(), fromTxnId: fromTxn?.id }),
        (r) => router.push(`/funding/${(r as { id: number }).id}`)
      )
    }
  }

  return (
    <div className="flex flex-col gap-3">
      {fromTxn && (
        <p className="rounded-lg bg-blue-500/10 px-3 py-2 text-xs">
          The {formatCurrency(Math.abs(fromTxn.amount))} deposit on {formatLongDate(fromTxn.date)} ({fromTxn.label}) becomes
          this fund’s first payment — it stops counting as income.
        </p>
      )}
      <div className="grid gap-3 sm:grid-cols-[5rem_1fr]">
        <Field label="Emoji">
          <input value={v.emoji} onChange={(e) => set({ emoji: e.target.value })} className={`${INPUT} text-center`} maxLength={8} />
        </Field>
        <Field label="Name (what the family calls it)">
          <input value={v.name} onChange={(e) => set({ name: e.target.value })} className={INPUT} placeholder="e.g. Therapy fund 2027" maxLength={60} />
        </Field>
      </div>
      <div className="grid gap-3 sm:grid-cols-3">
        <Field label="Approved for the period ($)" hint="the full amount, even if it arrives in parts">
          <input
            inputMode="decimal"
            value={v.approvedTotal}
            onChange={(e) => set({ approvedTotal: e.target.value })}
            className={`${INPUT} tabular-nums`}
            placeholder="e.g. 65000"
          />
        </Field>
        <Field label="Spending starts">
          <input type="date" value={v.startDate} onChange={(e) => set({ startDate: e.target.value })} className={INPUT} />
        </Field>
        <Field label="Spend by" hint="from the funding agreement">
          <input type="date" value={v.spendBy} onChange={(e) => set({ spendBy: e.target.value })} className={INPUT} />
        </Field>
      </div>
      <div className="grid gap-3 sm:grid-cols-3">
        <Field label="Money is kept in" hint="held back from your emergency fund">
          <select value={v.heldIn} onChange={(e) => set({ heldIn: e.target.value as FundFormValues['heldIn'] })} className={INPUT}>
            <option value="scotia">Scotia chequing</option>
            <option value="tangerine">Tangerine chequing</option>
            <option value="elsewhere">A separate account (not tracked)</option>
          </select>
        </Field>
        <Field label="Keep records for (years)" hint="after the spend-by date">
          <input
            inputMode="numeric"
            value={v.retentionYears}
            onChange={(e) => set({ retentionYears: e.target.value })}
            className={`${INPUT} tabular-nums`}
          />
        </Field>
        <Field label="Color">
          <div className="flex items-center gap-1.5 py-1">
            {COLORS.map((c) => (
              <button
                key={c}
                type="button"
                aria-label={`Color ${c}`}
                onClick={() => set({ color: c })}
                className={`h-6 w-6 rounded-full ${v.color === c ? 'ring-2 ring-[var(--foreground)] ring-offset-2 ring-offset-[var(--surface)]' : ''}`}
                style={{ background: c }}
              />
            ))}
          </div>
        </Field>
      </div>
      <Field label="Notes (agreement number, contacts, what counts…)">
        <textarea value={v.note} onChange={(e) => set({ note: e.target.value })} className={`${INPUT} min-h-[4rem]`} maxLength={500} />
      </Field>
      <div className="flex flex-wrap items-center justify-end gap-2">
        {error && <span className="mr-auto text-xs text-[var(--negative)]">{error}</span>}
        {saved && <span className="mr-auto text-xs text-[var(--positive)]">✓ Saved</span>}
        {fundId && (
          <button
            type="button"
            disabled={pending}
            onClick={() => run(() => updateFund(fundId, { archived: !archived }))}
            className="rounded-lg px-3 py-1.5 text-sm text-[var(--muted)] hover:bg-[var(--surface-2)]"
            title={archived ? 'Bring it back to the dashboard' : 'Done with this period: hide it from the dashboard (records stay)'}
          >
            {archived ? 'Reopen' : 'Archive'}
          </button>
        )}
        <button
          type="button"
          disabled={pending || !v.name.trim() || !v.startDate}
          onClick={submit}
          className="rounded-lg bg-[var(--accent)] px-4 py-1.5 text-sm font-medium text-[var(--accent-fg)] disabled:opacity-40"
        >
          {pending ? 'Saving…' : fundId ? 'Save' : 'Create fund'}
        </button>
      </div>
    </div>
  )
}

function Field({ label, hint, children }: { label: string; hint?: string; children: React.ReactNode }) {
  return (
    <label className="flex flex-col gap-1">
      <span className="text-xs font-medium text-[var(--muted)]">
        {label}
        {hint && <span className="font-normal opacity-80"> — {hint}</span>}
      </span>
      {children}
    </label>
  )
}

// ---------------------------------------------------------------------------
// Ledger
// ---------------------------------------------------------------------------

export function FundLedger({ detail, onlyMissing }: { detail: FundDetail; onlyMissing: boolean }) {
  const [filter, setFilter] = useState<'all' | 'missing' | 'deposits'>(onlyMissing ? 'missing' : 'all')
  const items = detail.items.filter((i) =>
    filter === 'missing' ? i.role === 'spend' && i.amount > 0 && i.receipts.length === 0 : filter === 'deposits' ? i.role === 'funding' : true
  )
  const missingCount = detail.card.missing.length
  return (
    <div>
      <div className="mb-3 flex flex-wrap items-center gap-1.5">
        {(
          [
            ['all', `All (${detail.items.length})`],
            ['missing', `📎 Missing receipt (${missingCount})`],
            ['deposits', '💰 Money received'],
          ] as const
        ).map(([k, label]) => (
          <button
            key={k}
            type="button"
            onClick={() => setFilter(k)}
            className={`rounded-full px-2.5 py-1 text-xs font-medium ${
              filter === k ? 'bg-[var(--accent)] text-[var(--accent-fg)]' : 'bg-[var(--surface-2)] text-[var(--muted)] hover:text-[var(--foreground)]'
            }`}
          >
            {label}
          </button>
        ))}
        <a
          href={`/api/funding/${detail.card.summary.fund.id}/report`}
          className="ml-auto rounded-lg border border-[var(--border)] px-2.5 py-1 text-xs font-medium hover:bg-[var(--surface-2)]"
          title="Every charge by provider with subtotals, what it was for, receipt files and status — for the expense report"
        >
          ⬇ Expense report (CSV)
        </a>
      </div>
      {items.length === 0 ? (
        <p className="py-6 text-center text-sm text-[var(--muted)]">
          {filter === 'missing' ? '✓ Nothing missing.' : 'Nothing here yet.'}
        </p>
      ) : (
        <ul className="flex flex-col divide-y divide-[var(--border)]">
          {items.map((i) => (
            <LedgerRow key={i.id} item={i} />
          ))}
        </ul>
      )}
    </div>
  )
}

function LedgerRow({ item }: { item: FundItemView }) {
  const { pending, error, run } = useRun()
  const [editing, setEditing] = useState(false)
  const [purpose, setPurpose] = useState(item.purpose ?? '')
  const [note, setNote] = useState(item.note ?? '')
  const missing = item.role === 'spend' && item.amount > 0 && item.receipts.length === 0
  const partial = item.role === 'spend' && Math.abs(item.covered - item.amount) > 0.004

  return (
    <li className={`flex flex-col gap-2 py-3 ${pending ? 'opacity-60' : ''}`}>
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0">
          <p className="text-sm">
            <span className="font-medium">{item.label}</span>{' '}
            <span className="tabular-nums">{formatCurrency(Math.abs(item.amount))}</span>
            {item.role === 'funding' && <span className="ml-1.5 rounded bg-[var(--positive)]/15 px-1 text-[10px] font-semibold text-[var(--positive)]">💰 money received</span>}
            {item.role === 'spend' && item.amount < 0 && <span className="ml-1.5 rounded bg-[var(--surface-2)] px-1 text-[10px]">refund — back to the fund</span>}
            {item.needsReview && <span className="ml-1.5 rounded bg-[var(--warning)]/15 px-1 text-[10px] font-semibold text-[var(--warning)]">auto-tagged — check</span>}
            {missing && <span className="ml-1.5 rounded bg-[var(--negative)]/15 px-1 text-[10px] font-semibold text-[var(--negative)]">📎 receipt missing</span>}
          </p>
          <p className="text-xs text-[var(--muted)]">
            {formatLongDate(item.txnDate)}
            {item.purpose ? ` · ${item.purpose}` : ''}
            {item.note ? ` · ${item.note}` : ''}
            {partial ? ` · fund covers ${formatCurrency(item.covered)}, the rest is your spending` : ''}
            {item.transactionId == null ? ' · ⚠️ the bank row is gone (undone import?) — kept with its receipts' : ''}
          </p>
        </div>
        <div className="flex flex-wrap items-center justify-end gap-1.5">
          {item.needsReview && (
            <button
              type="button"
              disabled={pending}
              onClick={() => run(() => confirmFundItem(item.id))}
              className="rounded-lg bg-[var(--accent)] px-2 py-1 text-xs font-medium text-[var(--accent-fg)]"
            >
              ✓ Confirm
            </button>
          )}
          {item.role === 'spend' && item.amount > 0 && (
            <ReceiptAttach itemId={item.id} compact urgent={missing} label={missing ? '📎 Attach' : '📎 Add'} />
          )}
          <button
            type="button"
            onClick={() => setEditing((e) => !e)}
            className="rounded-md px-2 py-1 text-xs text-[var(--muted)] hover:bg-[var(--surface-2)]"
          >
            ✎
          </button>
        </div>
      </div>

      {item.receipts.length > 0 && (
        <ul className="flex flex-wrap gap-1.5">
          {item.receipts.map((r) => (
            <li key={r.id} className="flex items-center gap-1 rounded-lg border border-[var(--border)] px-2 py-1 text-xs">
              <a href={`/api/funding/receipts/${r.id}`} target="_blank" rel="noreferrer" className="hover:underline">
                {r.mimeType === 'application/pdf' ? '📄' : '🖼️'} {r.filename}
              </a>
              <span className="text-[10px] text-[var(--muted)]">
                {Math.max(1, Math.round(r.sizeBytes / 1024))} KB{r.backedUpAt ? ' · ☁️' : ''}
              </span>
              {editing && (
                <button
                  type="button"
                  onClick={() => {
                    if (window.confirm(`Delete ${r.filename}? Keep receipts unless it was the wrong file.`)) {
                      run(() => deleteFundReceipt(r.id))
                    }
                  }}
                  className="text-[var(--muted)] hover:text-[var(--negative)]"
                  aria-label="Delete receipt"
                >
                  ✕
                </button>
              )}
            </li>
          ))}
        </ul>
      )}

      {editing && (
        <div className="flex flex-wrap items-center gap-2 rounded-lg bg-[var(--surface-2)] p-2">
          {item.role === 'spend' && (
            <input
              value={purpose}
              onChange={(e) => setPurpose(e.target.value)}
              placeholder="What was it for?"
              className="min-w-[10rem] flex-1 rounded-lg border border-[var(--border)] bg-[var(--surface)] px-2 py-1 text-xs"
              maxLength={120}
            />
          )}
          <input
            value={note}
            onChange={(e) => setNote(e.target.value)}
            placeholder="Note (session dates, invoice #…)"
            className="min-w-[10rem] flex-1 rounded-lg border border-[var(--border)] bg-[var(--surface)] px-2 py-1 text-xs"
            maxLength={500}
          />
          <button
            type="button"
            disabled={pending}
            onClick={() => run(() => updateFundItem(item.id, { purpose, note }), () => setEditing(false))}
            className="rounded-lg bg-[var(--accent)] px-2.5 py-1 text-xs font-medium text-[var(--accent-fg)]"
          >
            Save
          </button>
          <button
            type="button"
            disabled={pending || item.receipts.length > 0}
            title={item.receipts.length > 0 ? 'Delete its receipts first' : 'It was not paid by this fund'}
            onClick={() => run(() => untagFundItem(item.id))}
            className="rounded-lg px-2.5 py-1 text-xs text-[var(--muted)] hover:text-[var(--negative)] disabled:opacity-40"
          >
            Untag
          </button>
        </div>
      )}
      {error && <p className="text-xs text-[var(--negative)]">{error}</p>}
    </li>
  )
}

// ---------------------------------------------------------------------------
// Rules + suggestions
// ---------------------------------------------------------------------------

export function FundRules({
  fundId,
  rules,
  others,
}: {
  fundId: number
  rules: FundRuleView[]
  others: FundDetail['others']
}) {
  const { pending, error, run } = useRun()
  const [copied, setCopied] = useState<number | null>(null)
  const sources = others.filter((o) => o.ruleCount > 0)
  return (
    <div className="flex flex-col gap-2">
      {rules.length === 0 ? (
        <p className="text-sm text-[var(--muted)]">
          None yet. When you mark a charge, keep <strong>“Always tag”</strong> ticked and that provider’s next charges are tagged by
          themselves (you just confirm and attach the receipt).
        </p>
      ) : (
        <ul className="flex flex-col divide-y divide-[var(--border)]">
          {rules.map((r) => (
            <li key={r.id} className="flex items-center justify-between gap-2 py-2 text-sm">
              <span className="min-w-0">
                {r.text}
                {r.purpose && <span className="text-[var(--muted)]"> · {r.purpose}</span>}
              </span>
              <button
                type="button"
                disabled={pending}
                onClick={() => run(() => deleteFundRule(r.id))}
                className="shrink-0 rounded-md px-2 py-1 text-xs text-[var(--muted)] hover:text-[var(--negative)]"
              >
                Stop
              </button>
            </li>
          ))}
        </ul>
      )}
      {sources.length > 0 && (
        <div className="flex flex-wrap items-center gap-2 border-t border-[var(--border)] pt-2 text-xs text-[var(--muted)]">
          Renewal? Continue the providers from
          {sources.map((o) => (
            <button
              key={o.id}
              type="button"
              disabled={pending}
              onClick={() => run(() => copyFundRules(o.id, fundId), (r) => setCopied((r as { copied: number }).copied))}
              className="rounded-lg border border-[var(--border)] px-2 py-1 font-medium text-[var(--foreground)] hover:bg-[var(--surface-2)]"
            >
              {o.emoji} {o.name} ({o.ruleCount})
            </button>
          ))}
          {copied != null && <span className="text-[var(--positive)]">✓ {copied} copied</span>}
        </div>
      )}
      {error && <p className="text-xs text-[var(--negative)]">{error}</p>}
    </div>
  )
}

export function FundSuggestions({
  fundId,
  fundName,
  suggestions,
}: {
  fundId: number
  fundName: string
  suggestions: { txnId: number; txnDate: string; merchantName: string; amount: number }[]
}) {
  const { pending, error, run } = useRun()
  if (suggestions.length === 0) return null
  return (
    <div className="flex flex-col gap-1">
      <p className="mb-1 text-xs text-[var(--muted)]">
        From providers you tag, inside the spending window, not tagged yet (e.g. charges imported before the rule existed):
      </p>
      <ul className="flex flex-col divide-y divide-[var(--border)]">
        {suggestions.map((s) => (
          <li key={s.txnId} className="flex items-center justify-between gap-2 py-2 text-sm">
            <span>
              <span className="text-[var(--muted)]">{formatShortDate(s.txnDate)}</span> <span className="font-medium">{s.merchantName}</span>{' '}
              <span className="tabular-nums">{formatCurrency(Math.abs(s.amount))}</span>
            </span>
            <button
              type="button"
              disabled={pending}
              onClick={() => run(() => tagFundTransaction({ txnId: s.txnId, fundId }))}
              className="rounded-lg border border-[var(--border)] px-2 py-1 text-xs font-medium hover:bg-[var(--surface-2)]"
            >
              + Tag to {fundName}
            </button>
          </li>
        ))}
      </ul>
      {error && <p className="text-xs text-[var(--negative)]">{error}</p>}
    </div>
  )
}

export function FundListLink({ id, emoji, name, archived }: { id: number; emoji: string; name: string; archived: boolean }) {
  return (
    <Link href={`/funding/${id}`} className="flex items-center justify-between rounded-lg px-2 py-2 text-sm hover:bg-[var(--surface-2)]">
      <span>
        {emoji} {name}
      </span>
      <span className="text-xs text-[var(--muted)]">{archived ? 'archived' : 'open'} →</span>
    </Link>
  )
}
