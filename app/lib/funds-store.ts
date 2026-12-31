import { and, eq, inArray, isNull, ne, sql } from 'drizzle-orm'
import { db } from '@/db'
import {
  funds,
  fundItems,
  fundReceipts,
  fundRules,
  goalEntries,
  merchants,
  paymentPlanItems,
  transactions,
  transferReviews,
} from '@/db/schema'
import { AMBIGUOUS_MERCHANTS } from '@/app/lib/ambiguous-merchants'
import {
  matchFundRule,
  roleForTxn,
  summarizeFund,
  type FundDef,
  type FundItem,
  type FundLedger,
  type FundRole,
  type FundRule,
} from '@/app/lib/funds'

/**
 * Funding (BUSINESS_RULES.md §30) — database layer shared by the actions, the
 * flow loaders and the import pipeline (sync API included), so nothing here
 * checks auth. Pure math lives in app/lib/funds.ts.
 */

/** Bank labels shared by unrelated payments: an "always tag" rule needs more than the merchant. */
export const CATCH_ALL_MERCHANTS = [...AMBIGUOUS_MERCHANTS, 'Other Deposit']

export function toFundDef(r: typeof funds.$inferSelect): FundDef {
  return {
    id: r.id,
    name: r.name,
    emoji: r.emoji,
    color: r.color,
    approvedTotal: r.approvedTotal == null ? null : Number(r.approvedTotal),
    startDate: r.startDate,
    spendBy: r.spendBy,
    retentionYears: r.retentionYears,
    heldIn: r.heldIn,
    archived: r.archived,
  }
}

/**
 * Every fund and its items. A linked item reads the LIVE transaction (a split or
 * a corrected amount flows through); an orphan (its import was undone) keeps
 * its snapshot so the record and receipts stay meaningful.
 */
export async function loadFundLedger(): Promise<FundLedger> {
  const fundRows = await db.select().from(funds)
  if (fundRows.length === 0) return { funds: [], items: [] }
  const [itemRows, receiptCounts] = await Promise.all([
    db
      .select({
        id: fundItems.id,
        fundId: fundItems.fundId,
        transactionId: fundItems.transactionId,
        role: fundItems.role,
        snapDate: fundItems.txnDate,
        snapAmount: fundItems.amount,
        label: fundItems.label,
        purpose: fundItems.purpose,
        note: fundItems.note,
        needsReview: fundItems.needsReview,
        liveDate: transactions.txnDate,
        liveAmount: transactions.amount,
        liveMerchant: merchants.name,
      })
      .from(fundItems)
      .leftJoin(transactions, eq(fundItems.transactionId, transactions.id))
      .leftJoin(merchants, eq(transactions.merchantId, merchants.id)),
    db
      .select({ itemId: fundReceipts.itemId, n: sql<number>`count(*)::int` })
      .from(fundReceipts)
      .groupBy(fundReceipts.itemId),
  ])
  const countBy = new Map(receiptCounts.map((r) => [r.itemId, Number(r.n)]))
  const items: FundItem[] = itemRows.map((r) => ({
    id: r.id,
    fundId: r.fundId,
    transactionId: r.transactionId,
    role: r.role,
    txnDate: r.liveDate ?? r.snapDate,
    label: r.liveMerchant ?? r.label,
    amount: Number(r.liveAmount ?? r.snapAmount),
    purpose: r.purpose,
    note: r.note,
    needsReview: r.needsReview,
    receiptCount: countBy.get(r.id) ?? 0,
  }))
  return { funds: fundRows.map(toFundDef), items }
}

/**
 * Keep items attached to their transactions: re-link orphans whose transaction
 * came back (same external id after an undone + redone import) and refresh the
 * snapshot from linked transactions. Cheap no-op without funds; never throws.
 */
export async function reconcileFundItems(): Promise<void> {
  try {
    const orphans = await db
      .select({ id: fundItems.id, externalId: fundItems.externalId })
      .from(fundItems)
      .where(isNull(fundItems.transactionId))
    if (orphans.length) {
      const back = await db
        .select({ id: transactions.id, externalId: transactions.externalId })
        .from(transactions)
        .where(inArray(transactions.externalId, orphans.map((o) => o.externalId)))
      const byExt = new Map(back.map((t) => [t.externalId, t.id]))
      for (const o of orphans) {
        const txnId = byExt.get(o.externalId)
        if (txnId != null) {
          await db.update(fundItems).set({ transactionId: txnId }).where(eq(fundItems.id, o.id))
        }
      }
    }
    const linked = await db
      .select({
        id: fundItems.id,
        snapDate: fundItems.txnDate,
        snapAmount: fundItems.amount,
        label: fundItems.label,
        liveDate: transactions.txnDate,
        liveAmount: transactions.amount,
        liveMerchant: merchants.name,
      })
      .from(fundItems)
      .innerJoin(transactions, eq(fundItems.transactionId, transactions.id))
      .innerJoin(merchants, eq(transactions.merchantId, merchants.id))
    for (const r of linked) {
      if (r.snapDate !== r.liveDate || Number(r.snapAmount) !== Number(r.liveAmount) || r.label !== r.liveMerchant) {
        await db
          .update(fundItems)
          .set({ txnDate: r.liveDate, amount: r.liveAmount, label: r.liveMerchant })
          .where(eq(fundItems.id, r.id))
      }
    }
  } catch (err) {
    console.error('reconcileFundItems failed', err)
  }
}

export type TxnFundFacts = {
  id: number
  externalId: string
  merchantId: number
  merchantName: string
  rawDescription: string
  amount: number
  txnDate: string
  flow: 'expense' | 'income' | 'transfer'
  role: FundRole
  catchAll: boolean
}

/** Can this transaction be tagged to a fund? The facts, or the reason it can't. */
export async function fundEligibility(txnId: number): Promise<{ ok: true; facts: TxnFundFacts } | { ok: false; reason: string }> {
  const [t] = await db
    .select({
      id: transactions.id,
      externalId: transactions.externalId,
      source: transactions.source,
      flow: transactions.flow,
      amount: transactions.amount,
      txnDate: transactions.txnDate,
      rawDescription: transactions.rawDescription,
      isPayment: transactions.isPayment,
      merchantId: merchants.id,
      merchantName: merchants.name,
    })
    .from(transactions)
    .innerJoin(merchants, eq(transactions.merchantId, merchants.id))
    .where(eq(transactions.id, txnId))
    .limit(1)
  if (!t) return { ok: false, reason: 'That transaction no longer exists.' }
  if (t.isPayment) return { ok: false, reason: 'A card payment can’t be fund money — tag the charges themselves.' }
  if (t.source === 'manual' || t.externalId.startsWith('goal:')) {
    return { ok: false, reason: 'App-made goal rows can’t be tagged.' }
  }
  const amount = Number(t.amount)
  const role = roleForTxn(t.flow, amount)
  if (!role) {
    return { ok: false, reason: t.flow === 'transfer' ? 'An internal transfer isn’t spending — set its flow first.' : 'A $0 row has nothing to tag.' }
  }
  if (role === 'spend') {
    const [planned] = await db
      .select({ id: paymentPlanItems.id })
      .from(paymentPlanItems)
      .where(eq(paymentPlanItems.transactionId, txnId))
      .limit(1)
    if (planned) return { ok: false, reason: 'It’s in a payment plan — remove it from the plan first.' }
    const [goalPaid] = await db
      .select({ id: goalEntries.id })
      .from(goalEntries)
      .where(eq(goalEntries.spentOnTransactionId, txnId))
      .limit(1)
    if (goalPaid) return { ok: false, reason: 'Goal money already pays for it — undo the goal payment first.' }
  }
  return {
    ok: true,
    facts: {
      id: t.id,
      externalId: t.externalId,
      merchantId: t.merchantId,
      merchantName: t.merchantName,
      rawDescription: t.rawDescription,
      amount,
      txnDate: t.txnDate,
      flow: t.flow,
      role,
      catchAll: CATCH_ALL_MERCHANTS.includes(t.merchantName),
    },
  }
}

/**
 * Is this bank description shared by many different payments (Scotia's
 * "withdrawal · Free Interac E-Transfer")? Then a catch-all rule must also pin
 * the amount. Tangerine names the payee in the text, so its descriptions are
 * specific and can match any amount.
 */
export async function descriptionIsGeneric(facts: TxnFundFacts): Promise<boolean> {
  const [row] = await db
    .select({
      n: sql<number>`count(*)::int`,
      amounts: sql<number>`count(distinct ${transactions.amount})::int`,
    })
    .from(transactions)
    .where(
      and(
        eq(transactions.merchantId, facts.merchantId),
        sql`lower(regexp_replace(${transactions.rawDescription}, '\\s+', ' ', 'g')) = ${facts.rawDescription.toLowerCase().replace(/\s+/g, ' ').trim()}`,
        ne(transactions.id, facts.id)
      )
    )
  return Number(row?.n ?? 0) >= 3 && Number(row?.amounts ?? 0) >= 2
}

/** A pending "what was this?" review is answered once the row is fund money. */
export async function resolveReviewFor(txnId: number): Promise<void> {
  await db
    .update(transferReviews)
    .set({ status: 'resolved', resolvedAt: new Date() })
    .where(and(eq(transferReviews.transactionId, txnId), eq(transferReviews.status, 'pending')))
}

export type FundTagNotice = {
  txnId: number
  fundId: number
  fundName: string
  emoji: string
  role: FundRole
  label: string
  amount: number
}

/**
 * Import hook (end of `ingestStatement`): tag freshly imported transactions that
 * match an "always tag" rule. They count right away but wait for a human "yes"
 * (`needs_review`). Returns what was tagged so the caller can skip the review
 * queues (it's explained) and send one push. Never throws.
 */
export async function applyFundRules(txnIds: number[]): Promise<FundTagNotice[]> {
  if (txnIds.length === 0) return []
  try {
    const rules = await db.select().from(fundRules)
    if (rules.length === 0) return []
    const fundDefs = (await db.select().from(funds)).map(toFundDef)
    const ruleList: FundRule[] = rules.map((r) => ({
      id: r.id,
      fundId: r.fundId,
      merchantId: r.merchantId,
      role: r.role,
      description: r.description,
      amount: r.amount == null ? null : Number(r.amount),
      purpose: r.purpose,
    }))
    const rows = await db
      .select({
        id: transactions.id,
        externalId: transactions.externalId,
        source: transactions.source,
        merchantId: transactions.merchantId,
        merchantName: merchants.name,
        rawDescription: transactions.rawDescription,
        amount: transactions.amount,
        txnDate: transactions.txnDate,
        flow: transactions.flow,
        isPayment: transactions.isPayment,
      })
      .from(transactions)
      .innerJoin(merchants, eq(transactions.merchantId, merchants.id))
      .where(inArray(transactions.id, txnIds))

    const notices: FundTagNotice[] = []
    for (const t of rows) {
      if (t.isPayment || t.source === 'manual' || t.externalId.startsWith('goal:')) continue
      const amount = Number(t.amount)
      const hit = matchFundRule(ruleList, fundDefs, {
        id: t.id,
        merchantId: t.merchantId,
        rawDescription: t.rawDescription,
        amount,
        txnDate: t.txnDate,
        flow: t.flow,
      })
      if (!hit) continue
      const inserted = await db
        .insert(fundItems)
        .values({
          fundId: hit.fund.id,
          transactionId: t.id,
          externalId: t.externalId,
          role: hit.rule.role,
          txnDate: t.txnDate,
          label: t.merchantName,
          amount: t.amount,
          purpose: hit.rule.purpose,
          addedVia: 'rule',
          needsReview: true,
        })
        .onConflictDoNothing()
        .returning({ id: fundItems.id })
      if (inserted.length === 0) continue
      await resolveReviewFor(t.id)
      notices.push({
        txnId: t.id,
        fundId: hit.fund.id,
        fundName: hit.fund.name,
        emoji: hit.fund.emoji,
        role: hit.rule.role,
        label: t.merchantName,
        amount,
      })
    }
    return notices
  } catch (err) {
    console.error('applyFundRules failed', err)
    return []
  }
}

/**
 * One push per import that auto-tagged something: money that arrived, or a
 * charge that now needs its receipt. Best-effort — a push failure never breaks
 * the import.
 */
export async function notifyFundTags(notices: FundTagNotice[], todayIso: string): Promise<void> {
  if (notices.length === 0) return
  try {
    const { pushConfigured, sendPushToAll } = await import('@/app/lib/push')
    if (!pushConfigured()) return
    const ledger = await loadFundLedger()
    for (const fundId of new Set(notices.map((n) => n.fundId))) {
      const fund = ledger.funds.find((f) => f.id === fundId)
      if (!fund) continue
      const mine = notices.filter((n) => n.fundId === fundId)
      const s = summarizeFund(fund, ledger.items, todayIso)
      const money = (n: number) => `$${Math.abs(n).toLocaleString('en-CA', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`
      const deposits = mine.filter((n) => n.role === 'funding')
      const charges = mine.filter((n) => n.role === 'spend')
      const lines: string[] = []
      if (deposits.length) {
        lines.push(`${money(deposits.reduce((x, n) => x + n.amount, 0))} arrived — ${money(s.leftToSpend)} left to spend.`)
      }
      if (charges.length) {
        const first = charges[0]
        lines.push(
          charges.length === 1
            ? `${first.label} ${money(first.amount)} was tagged — add the receipt.`
            : `${charges.length} charges were tagged (${first.label} and more) — add the receipts.`
        )
      }
      if (s.missingReceipts.length) {
        lines.push(`📎 ${s.missingReceipts.length} receipt${s.missingReceipts.length === 1 ? '' : 's'} missing.`)
      }
      await sendPushToAll({ title: `${fund.emoji} ${fund.name}`, body: lines.join('\n'), url: '/#funding' })
    }
  } catch (err) {
    console.error('notifyFundTags failed', err)
  }
}
