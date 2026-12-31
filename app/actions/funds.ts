'use server'

import { createHash } from 'node:crypto'
import { revalidatePath } from 'next/cache'
import { and, asc, desc, eq, inArray, isNull, sql } from 'drizzle-orm'
import { db } from '@/db'
import { funds, fundItems, fundReceipts, fundRules, merchants, transactions } from '@/db/schema'
import { requireAuth } from '@/app/lib/auth-guard'
import { isDemoSession } from '@/app/lib/demo'
import { torontoTodayIso } from '@/app/lib/anchor'
import {
  defaultSpendBy,
  describeRule,
  expenseReportCsv,
  fundCoverage,
  ruleShapeFor,
  summarizeFund,
  type FundAccount,
  type FundDef,
  type FundItem,
  type FundRole,
  type FundSummary,
} from '@/app/lib/funds'
import {
  descriptionIsGeneric,
  fundEligibility,
  loadFundLedger,
  reconcileFundItems,
  resolveReviewFor,
  toFundDef,
} from '@/app/lib/funds-store'

/**
 * Funding (BUSINESS_RULES.md §30) — Server Actions. Loaders never call
 * requireAuth (demo sessions read an empty list); every write does.
 */

const todayIso = () => torontoTodayIso()

function revalidateFunds(fundId?: number) {
  revalidatePath('/')
  revalidatePath('/funding')
  if (fundId) revalidatePath(`/funding/${fundId}`)
  revalidatePath('/transactions')
  revalidatePath('/accounts')
  revalidatePath('/budget')
  revalidatePath('/reports')
  revalidatePath('/report')
}

const ACCOUNTS: FundAccount[] = ['scotia', 'tangerine', 'elsewhere']
const ISO = /^\d{4}-\d{2}-\d{2}$/
const ACCEPTED = ['image/jpeg', 'image/png', 'image/webp', 'image/heic', 'image/heif', 'application/pdf']
const MAX_RECEIPT_BYTES = 3.8 * 1024 * 1024

const clean = (s: unknown, max = 200): string | null => {
  const t = typeof s === 'string' ? s.trim().slice(0, max) : ''
  return t ? t : null
}

// ---------------------------------------------------------------------------
// Loaders
// ---------------------------------------------------------------------------

export type FundItemView = FundItem & {
  addedVia: 'manual' | 'rule'
  receipts: { id: number; filename: string; mimeType: string; sizeBytes: number; uploadedAt: string; backedUpAt: string | null }[]
  /** Part of the charge the fund pays for (signed like the amount). */
  covered: number
}

export type FundCard = {
  summary: FundSummary
  /** Newest first, at most 6. */
  recent: FundItemView[]
  missing: FundItemView[]
  review: FundItemView[]
  lastBackupAt: string | null
  notBackedUp: number
}

/** Everything the dashboard widget and the /funding list need, per active fund. */
export async function loadFundCards(opts: { includeArchived?: boolean } = {}): Promise<FundCard[]> {
  if (await isDemoSession()) return []
  const ledger = await loadFundLedger()
  if (ledger.funds.length === 0) return []
  const receipts = await loadReceiptMeta()
  const today = todayIso()
  return ledger.funds
    .filter((f) => opts.includeArchived || !f.archived)
    .sort((a, b) => b.startDate.localeCompare(a.startDate))
    .map((f) => buildCard(f, ledger.items, receipts, today))
}

async function loadReceiptMeta() {
  const rows = await db
    .select({
      id: fundReceipts.id,
      itemId: fundReceipts.itemId,
      filename: fundReceipts.filename,
      mimeType: fundReceipts.mimeType,
      sizeBytes: fundReceipts.sizeBytes,
      uploadedAt: fundReceipts.uploadedAt,
      backedUpAt: fundReceipts.backedUpAt,
    })
    .from(fundReceipts)
    .orderBy(asc(fundReceipts.uploadedAt))
  const byItem = new Map<number, FundItemView['receipts']>()
  for (const r of rows) {
    const list = byItem.get(r.itemId) ?? []
    list.push({
      id: r.id,
      filename: r.filename,
      mimeType: r.mimeType,
      sizeBytes: r.sizeBytes,
      uploadedAt: r.uploadedAt.toISOString(),
      backedUpAt: r.backedUpAt ? r.backedUpAt.toISOString() : null,
    })
    byItem.set(r.itemId, list)
  }
  return byItem
}

async function loadAddedVia(ids: number[]): Promise<Map<number, 'manual' | 'rule'>> {
  if (ids.length === 0) return new Map()
  const rows = await db.select({ id: fundItems.id, via: fundItems.addedVia }).from(fundItems).where(inArray(fundItems.id, ids))
  return new Map(rows.map((r) => [r.id, r.via]))
}

function buildCard(
  fund: FundDef,
  items: FundItem[],
  receipts: Map<number, FundItemView['receipts']>,
  today: string,
  via: Map<number, 'manual' | 'rule'> = new Map()
): FundCard {
  const summary = summarizeFund(fund, items, today)
  const cov = fundCoverage(fund, items)
  const view = (i: FundItem): FundItemView => ({
    ...i,
    addedVia: via.get(i.id) ?? (i.needsReview ? 'rule' : 'manual'),
    receipts: receipts.get(i.id) ?? [],
    covered: cov.get(i.id) ?? 0,
  })
  const mine = items.filter((i) => i.fundId === fund.id)
  const allReceipts = mine.flatMap((i) => receipts.get(i.id) ?? [])
  const backedUp = allReceipts.map((r) => r.backedUpAt).filter((d): d is string => d != null).sort()
  return {
    summary,
    recent: [...mine].sort((a, b) => b.txnDate.localeCompare(a.txnDate) || b.id - a.id).slice(0, 6).map(view),
    missing: summary.missingReceipts.map(view),
    review: summary.needsReview.map(view),
    lastBackupAt: backedUp.at(-1) ?? null,
    notBackedUp: allReceipts.filter((r) => r.backedUpAt == null).length,
  }
}

export type FundRuleView = {
  id: number
  role: FundRole
  merchantName: string
  description: string | null
  amount: number | null
  purpose: string | null
  text: string
}

export type FundDetail = {
  card: FundCard
  items: FundItemView[]
  rules: FundRuleView[]
  /** Other funds, for "continue the rules from…" on a renewal. */
  others: { id: number; name: string; emoji: string; ruleCount: number }[]
  note: string | null
}

export async function loadFundDetail(fundId: number): Promise<FundDetail | null> {
  if (await isDemoSession()) return null
  const ledger = await loadFundLedger()
  const fund = ledger.funds.find((f) => f.id === fundId)
  if (!fund) return null
  const mine = ledger.items.filter((i) => i.fundId === fundId)
  const [receipts, via, ruleRows, ruleCounts, [noteRow]] = await Promise.all([
    loadReceiptMeta(),
    loadAddedVia(mine.map((i) => i.id)),
    db
      .select({
        id: fundRules.id,
        role: fundRules.role,
        description: fundRules.description,
        amount: fundRules.amount,
        purpose: fundRules.purpose,
        merchantName: merchants.name,
      })
      .from(fundRules)
      .innerJoin(merchants, eq(fundRules.merchantId, merchants.id))
      .where(eq(fundRules.fundId, fundId))
      .orderBy(asc(merchants.name)),
    db
      .select({ fundId: fundRules.fundId, n: sql<number>`count(*)::int` })
      .from(fundRules)
      .groupBy(fundRules.fundId),
    db.select({ note: funds.note }).from(funds).where(eq(funds.id, fundId)).limit(1),
  ])
  const card = buildCard(fund, ledger.items, receipts, todayIso(), via)
  const cov = fundCoverage(fund, ledger.items)
  const countBy = new Map(ruleCounts.map((r) => [r.fundId, Number(r.n)]))
  return {
    card,
    items: [...mine]
      .sort((a, b) => b.txnDate.localeCompare(a.txnDate) || b.id - a.id)
      .map((i) => ({
        ...i,
        addedVia: via.get(i.id) ?? 'manual',
        receipts: receipts.get(i.id) ?? [],
        covered: cov.get(i.id) ?? 0,
      })),
    rules: ruleRows.map((r) => {
      const amount = r.amount == null ? null : Number(r.amount)
      return {
        id: r.id,
        role: r.role,
        merchantName: r.merchantName,
        description: r.description,
        amount,
        purpose: r.purpose,
        text: (r.role === 'funding' ? 'Deposits: ' : '') + describeRule({ description: r.description, amount }, r.merchantName),
      }
    }),
    others: ledger.funds
      .filter((f) => f.id !== fundId)
      .map((f) => ({ id: f.id, name: f.name, emoji: f.emoji, ruleCount: countBy.get(f.id) ?? 0 })),
    note: noteRow?.note ?? null,
  }
}

/** Active funds for pickers (Activity "Mark as…", the inbound review). */
export async function loadFundOptions(): Promise<{ id: number; name: string; emoji: string; startDate: string; spendBy: string | null }[]> {
  if (await isDemoSession()) return []
  const rows = await db
    .select({ id: funds.id, name: funds.name, emoji: funds.emoji, startDate: funds.startDate, spendBy: funds.spendBy })
    .from(funds)
    .where(eq(funds.archived, false))
    .orderBy(desc(funds.startDate))
  return rows
}

/** Per transaction id: fund badge data for the Activity list. */
export async function loadFundTagsByTxn(): Promise<
  Map<number, { itemId: number; fundId: number; name: string; emoji: string; role: FundRole; receipts: number; needsReview: boolean; purpose: string | null; covered: number }>
> {
  const out = new Map<
    number,
    { itemId: number; fundId: number; name: string; emoji: string; role: FundRole; receipts: number; needsReview: boolean; purpose: string | null; covered: number }
  >()
  if (await isDemoSession()) return out
  const ledger = await loadFundLedger()
  for (const f of ledger.funds) {
    const cov = fundCoverage(f, ledger.items)
    for (const i of ledger.items) {
      if (i.fundId !== f.id || i.transactionId == null) continue
      out.set(i.transactionId, {
        itemId: i.id,
        fundId: f.id,
        name: f.name,
        emoji: f.emoji,
        role: i.role,
        receipts: i.receiptCount,
        needsReview: i.needsReview,
        purpose: i.purpose,
        covered: cov.get(i.id) ?? 0,
      })
    }
  }
  return out
}

export type TagPreview =
  | { ok: false; reason: string }
  | {
      ok: true
      role: FundRole
      merchantName: string
      amount: number
      txnDate: string
      /** What "always tag" would match, in words. */
      ruleText: string
      /** Funds whose window contains the transaction date (others are still allowed). */
      inWindow: number[]
      /** An existing rule already covers it. */
      ruleExists: boolean
    }

/** What tagging this transaction would do — for the "Mark as fund" form. */
export async function previewFundTag(txnId: number): Promise<TagPreview> {
  if (await isDemoSession()) return { ok: false, reason: 'Disabled in the demo.' }
  const e = await fundEligibility(txnId)
  if (!e.ok) return e
  const f = e.facts
  const generic = f.catchAll ? await descriptionIsGeneric(f) : false
  const shape = ruleShapeFor(f, f.catchAll, generic)
  const [activeFunds, existing] = await Promise.all([
    db.select().from(funds).where(eq(funds.archived, false)),
    db
      .select({ id: fundRules.id, description: fundRules.description, amount: fundRules.amount })
      .from(fundRules)
      .where(and(eq(fundRules.merchantId, f.merchantId), eq(fundRules.role, f.role))),
  ])
  const ruleExists = existing.some(
    (r) =>
      (r.description == null || r.description.toLowerCase().trim() === f.rawDescription.toLowerCase().trim()) &&
      (r.amount == null || Number(r.amount) === f.amount)
  )
  return {
    ok: true,
    role: f.role,
    merchantName: f.merchantName,
    amount: f.amount,
    txnDate: f.txnDate,
    ruleText: (f.role === 'funding' ? 'future deposits: ' : '') + describeRule(shape, f.merchantName),
    inWindow: activeFunds
      .map(toFundDef)
      .filter((d) => f.txnDate >= d.startDate && (!d.spendBy || f.txnDate <= d.spendBy))
      .map((d) => d.id),
    ruleExists,
  }
}

// ---------------------------------------------------------------------------
// Fund CRUD
// ---------------------------------------------------------------------------

export type FundInput = {
  name: string
  emoji?: string
  color?: string
  approvedTotal?: number | null
  startDate: string
  spendBy?: string | null
  retentionYears?: number
  heldIn?: FundAccount
  note?: string | null
}

function parseFundInput(input: Partial<FundInput>) {
  const set: Partial<typeof funds.$inferInsert> = {}
  if (input.name !== undefined) {
    const name = clean(input.name, 60)
    if (!name) throw new Error('Give the fund a name.')
    set.name = name
  }
  if (input.emoji !== undefined) set.emoji = clean(input.emoji, 8) ?? '💙'
  if (input.color !== undefined) set.color = /^#[0-9a-f]{6}$/i.test(input.color) ? input.color : '#3b82f6'
  if (input.approvedTotal !== undefined) {
    const n = input.approvedTotal
    if (n != null && (!Number.isFinite(n) || n < 0)) throw new Error('The approved total must be a positive amount.')
    set.approvedTotal = n == null || n === 0 ? null : n.toFixed(2)
  }
  if (input.startDate !== undefined) {
    if (!ISO.test(input.startDate)) throw new Error('Pick the start date.')
    set.startDate = input.startDate
  }
  if (input.spendBy !== undefined) {
    if (input.spendBy != null && input.spendBy !== '' && !ISO.test(input.spendBy)) throw new Error('Pick the spend-by date.')
    set.spendBy = input.spendBy || null
  }
  if (input.retentionYears !== undefined) {
    const y = Math.round(Number(input.retentionYears))
    if (!Number.isFinite(y) || y < 0 || y > 50) throw new Error('Keep records for 0–50 years.')
    set.retentionYears = y
  }
  if (input.heldIn !== undefined) {
    if (!ACCOUNTS.includes(input.heldIn)) throw new Error('Pick where the money is kept.')
    set.heldIn = input.heldIn
  }
  if (input.note !== undefined) set.note = clean(input.note, 500)
  return set
}

export async function createFund(input: FundInput & { fromTxnId?: number }): Promise<{ id: number }> {
  await requireAuth()
  const set = parseFundInput(input)
  if (!set.name || !set.startDate) throw new Error('A fund needs a name and a start date.')
  if (input.spendBy === undefined) set.spendBy = defaultSpendBy(set.startDate)
  if (set.spendBy && set.spendBy < set.startDate) throw new Error('The spend-by date is before the start.')
  const [row] = await db
    .insert(funds)
    .values({ ...set, name: set.name, startDate: set.startDate })
    .returning({ id: funds.id })
  if (input.fromTxnId) await tagOne({ txnId: input.fromTxnId, fundId: row.id, purpose: null, note: null, autoTag: false })
  revalidateFunds(row.id)
  return { id: row.id }
}

export async function updateFund(fundId: number, patch: Partial<FundInput> & { archived?: boolean }): Promise<void> {
  await requireAuth()
  const set = parseFundInput(patch)
  if (patch.archived !== undefined) set.archived = Boolean(patch.archived)
  const [cur] = await db.select().from(funds).where(eq(funds.id, fundId)).limit(1)
  if (!cur) throw new Error('That fund no longer exists.')
  const start = set.startDate ?? cur.startDate
  const end = set.spendBy === undefined ? cur.spendBy : set.spendBy
  if (end && end < start) throw new Error('The spend-by date is before the start.')
  if (Object.keys(set).length) await db.update(funds).set(set).where(eq(funds.id, fundId))
  revalidateFunds(fundId)
}

/** Copy the "always tag" rules of an earlier fund (a renewal: same providers). */
export async function copyFundRules(fromFundId: number, toFundId: number): Promise<{ copied: number }> {
  await requireAuth()
  if (fromFundId === toFundId) return { copied: 0 }
  const [src, dst] = await Promise.all([
    db.select().from(fundRules).where(eq(fundRules.fundId, fromFundId)),
    db.select().from(fundRules).where(eq(fundRules.fundId, toFundId)),
  ])
  const key = (r: { merchantId: number; role: string; description: string | null; amount: string | null }) =>
    `${r.merchantId}|${r.role}|${r.description ?? ''}|${r.amount ?? ''}`
  const have = new Set(dst.map(key))
  const fresh = src.filter((r) => !have.has(key(r)))
  if (fresh.length) {
    await db.insert(fundRules).values(
      fresh.map((r) => ({
        fundId: toFundId,
        merchantId: r.merchantId,
        role: r.role,
        description: r.description,
        amount: r.amount,
        purpose: r.purpose,
      }))
    )
  }
  revalidateFunds(toFundId)
  return { copied: fresh.length }
}

export async function deleteFundRule(ruleId: number): Promise<void> {
  await requireAuth()
  const [r] = await db.delete(fundRules).where(eq(fundRules.id, ruleId)).returning({ fundId: fundRules.fundId })
  revalidateFunds(r?.fundId)
}

// ---------------------------------------------------------------------------
// Tagging
// ---------------------------------------------------------------------------

async function tagOne(input: {
  txnId: number
  fundId: number
  purpose: string | null
  note: string | null
  autoTag: boolean
}): Promise<{ itemId: number; role: FundRole }> {
  const e = await fundEligibility(input.txnId)
  if (!e.ok) throw new Error(e.reason)
  const f = e.facts
  const [fund] = await db.select().from(funds).where(eq(funds.id, input.fundId)).limit(1)
  if (!fund) throw new Error('That fund no longer exists.')
  if (fund.archived) throw new Error('That fund is archived — reopen it first.')
  const [existing] = await db
    .select({ id: fundItems.id, fundId: fundItems.fundId })
    .from(fundItems)
    .where(eq(fundItems.transactionId, f.id))
    .limit(1)
  let itemId: number
  if (existing) {
    // Re-tagging: move it (receipts go with it) and confirm it.
    await db
      .update(fundItems)
      .set({
        fundId: input.fundId,
        role: f.role,
        purpose: input.purpose ?? undefined,
        note: input.note ?? undefined,
        needsReview: false,
      })
      .where(eq(fundItems.id, existing.id))
    itemId = existing.id
  } else {
    // A leftover orphan with the same bank id (undone import) is re-used, receipts and all.
    const [orphan] = await db
      .select({ id: fundItems.id })
      .from(fundItems)
      .where(and(eq(fundItems.externalId, f.externalId), isNull(fundItems.transactionId)))
      .limit(1)
    const values = {
      fundId: input.fundId,
      transactionId: f.id,
      externalId: f.externalId,
      role: f.role,
      txnDate: f.txnDate,
      label: f.merchantName,
      amount: f.amount.toFixed(2),
      purpose: input.purpose,
      note: input.note,
      addedVia: 'manual' as const,
      needsReview: false,
    }
    if (orphan) {
      await db.update(fundItems).set(values).where(eq(fundItems.id, orphan.id))
      itemId = orphan.id
    } else {
      const [row] = await db.insert(fundItems).values(values).returning({ id: fundItems.id })
      itemId = row.id
    }
  }
  if (input.autoTag) {
    const generic = f.catchAll ? await descriptionIsGeneric(f) : false
    const shape = ruleShapeFor(f, f.catchAll, generic)
    const rules = await db
      .select()
      .from(fundRules)
      .where(and(eq(fundRules.fundId, input.fundId), eq(fundRules.merchantId, f.merchantId), eq(fundRules.role, f.role)))
    const dup = rules.some(
      (r) =>
        (r.description ?? null) === shape.description &&
        (r.amount == null ? null : Number(r.amount)) === shape.amount
    )
    if (!dup) {
      await db.insert(fundRules).values({
        fundId: input.fundId,
        merchantId: f.merchantId,
        role: f.role,
        description: shape.description,
        amount: shape.amount == null ? null : shape.amount.toFixed(2),
        purpose: input.purpose,
      })
    }
  }
  await resolveReviewFor(f.id)
  return { itemId, role: f.role }
}

/** "Mark as <fund>": tag one transaction, optionally remembering the provider. */
export async function tagFundTransaction(input: {
  txnId: number
  fundId: number
  purpose?: string | null
  note?: string | null
  autoTag?: boolean
}): Promise<{ itemId: number; role: FundRole }> {
  await requireAuth()
  const res = await tagOne({
    txnId: input.txnId,
    fundId: input.fundId,
    purpose: clean(input.purpose, 120),
    note: clean(input.note, 500),
    autoTag: Boolean(input.autoTag),
  })
  revalidateFunds(input.fundId)
  return res
}

/** Untag. Refused while receipts are attached — records are never lost by accident. */
export async function untagFundItem(itemId: number): Promise<void> {
  await requireAuth()
  const [r] = await db.select({ n: sql<number>`count(*)::int` }).from(fundReceipts).where(eq(fundReceipts.itemId, itemId))
  if (Number(r?.n ?? 0) > 0) throw new Error('Delete its receipts first — then it can be untagged.')
  const [gone] = await db.delete(fundItems).where(eq(fundItems.id, itemId)).returning({ fundId: fundItems.fundId })
  revalidateFunds(gone?.fundId)
}

/** "Yes, this is fund spending" for an auto-tagged item. */
export async function confirmFundItem(itemId: number): Promise<void> {
  await requireAuth()
  const [r] = await db
    .update(fundItems)
    .set({ needsReview: false })
    .where(eq(fundItems.id, itemId))
    .returning({ fundId: fundItems.fundId })
  revalidateFunds(r?.fundId)
}

export async function updateFundItem(itemId: number, patch: { purpose?: string | null; note?: string | null }): Promise<void> {
  await requireAuth()
  const set: Partial<typeof fundItems.$inferInsert> = {}
  if (patch.purpose !== undefined) set.purpose = clean(patch.purpose, 120)
  if (patch.note !== undefined) set.note = clean(patch.note, 500)
  if (Object.keys(set).length === 0) return
  const [r] = await db.update(fundItems).set(set).where(eq(fundItems.id, itemId)).returning({ fundId: fundItems.fundId })
  revalidateFunds(r?.fundId)
}

// ---------------------------------------------------------------------------
// Receipts
// ---------------------------------------------------------------------------

export async function uploadFundReceipt(formData: FormData): Promise<{ id: number }> {
  await requireAuth()
  const itemId = Number(formData.get('itemId'))
  const file = formData.get('file')
  if (!Number.isInteger(itemId) || !(file instanceof File) || file.size === 0) throw new Error('Pick a file to attach.')
  const type = file.type || (file.name.toLowerCase().endsWith('.pdf') ? 'application/pdf' : '')
  if (!ACCEPTED.includes(type)) throw new Error('Attach a photo (JPG, PNG, HEIC) or a PDF.')
  if (file.size > MAX_RECEIPT_BYTES) throw new Error('That file is over 3.8 MB — take a smaller photo or split the PDF.')
  const [item] = await db.select({ id: fundItems.id, fundId: fundItems.fundId }).from(fundItems).where(eq(fundItems.id, itemId)).limit(1)
  if (!item) throw new Error('That item no longer exists.')
  const bytes = Buffer.from(await file.arrayBuffer())
  const sha256 = createHash('sha256').update(bytes).digest('hex')
  const [dup] = await db
    .select({ id: fundReceipts.id })
    .from(fundReceipts)
    .where(and(eq(fundReceipts.itemId, itemId), eq(fundReceipts.sha256, sha256)))
    .limit(1)
  if (dup) return { id: dup.id }
  const filename = (file.name || 'receipt').replace(/[\\/\r\n"]/g, ' ').slice(0, 120)
  const [row] = await db
    .insert(fundReceipts)
    .values({
      itemId,
      filename,
      mimeType: type,
      sizeBytes: bytes.length,
      sha256,
      dataBase64: bytes.toString('base64'),
    })
    .returning({ id: fundReceipts.id })
  // Attaching proof is a human look at the item — it no longer waits for review.
  await db.update(fundItems).set({ needsReview: false }).where(eq(fundItems.id, itemId))
  revalidateFunds(item.fundId)
  return { id: row.id }
}

export async function deleteFundReceipt(receiptId: number): Promise<void> {
  await requireAuth()
  const [r] = await db
    .select({ itemId: fundReceipts.itemId, fundId: fundItems.fundId })
    .from(fundReceipts)
    .innerJoin(fundItems, eq(fundReceipts.itemId, fundItems.id))
    .where(eq(fundReceipts.id, receiptId))
    .limit(1)
  if (!r) return
  await db.delete(fundReceipts).where(eq(fundReceipts.id, receiptId))
  revalidateFunds(r.fundId)
}

// ---------------------------------------------------------------------------
// Report + housekeeping
// ---------------------------------------------------------------------------

/** The expense report CSV (grouped by provider). Used by the download route. */
export async function buildFundReportCsv(fundId: number): Promise<{ filename: string; csv: string } | null> {
  if (await isDemoSession()) return null
  const ledger = await loadFundLedger()
  const fund = ledger.funds.find((f) => f.id === fundId)
  if (!fund) return null
  const receipts = await loadReceiptMeta()
  const names = new Map<number, string[]>()
  for (const i of ledger.items) if (i.fundId === fundId) names.set(i.id, (receipts.get(i.id) ?? []).map((r) => r.filename))
  const safe = fund.name.replace(/[^A-Za-z0-9 -]+/g, ' ').trim() || 'fund'
  return { filename: `${safe} expenses ${todayIso()}.csv`, csv: expenseReportCsv(fund, ledger.items, names) }
}

/** Keep items attached to their transactions (cheap; run when the fund page loads). */
export async function refreshFundLinks(): Promise<void> {
  if (await isDemoSession()) return
  await reconcileFundItems()
}

/** Transactions with no fund item yet from the same merchant inside a fund's window — "more like this?" */
export async function loadFundSuggestions(fundId: number): Promise<{ txnId: number; txnDate: string; merchantName: string; amount: number }[]> {
  if (await isDemoSession()) return []
  const [fund] = await db.select().from(funds).where(eq(funds.id, fundId)).limit(1)
  if (!fund) return []
  const rules = await db.select().from(fundRules).where(and(eq(fundRules.fundId, fundId), eq(fundRules.role, 'spend')))
  if (rules.length === 0) return []
  const merchantIds = [...new Set(rules.map((r) => r.merchantId))]
  const rows = await db
    .select({
      txnId: transactions.id,
      txnDate: transactions.txnDate,
      merchantId: transactions.merchantId,
      merchantName: merchants.name,
      amount: transactions.amount,
      rawDescription: transactions.rawDescription,
      flow: transactions.flow,
      tagged: fundItems.id,
    })
    .from(transactions)
    .innerJoin(merchants, eq(transactions.merchantId, merchants.id))
    .leftJoin(fundItems, eq(fundItems.transactionId, transactions.id))
    .where(
      and(
        inArray(transactions.merchantId, merchantIds),
        eq(transactions.flow, 'expense'),
        sql`${transactions.txnDate} >= ${fund.startDate}`,
        fund.spendBy ? sql`${transactions.txnDate} <= ${fund.spendBy}` : sql`true`
      )
    )
    .orderBy(desc(transactions.txnDate))
    .limit(50)
  const desc2 = (s: string) => s.toLowerCase().replace(/\s+/g, ' ').trim()
  return rows
    .filter((r) => r.tagged == null)
    .filter((r) =>
      rules.some(
        (rule) =>
          rule.merchantId === r.merchantId &&
          (rule.description == null || desc2(rule.description) === desc2(r.rawDescription)) &&
          (rule.amount == null || Number(rule.amount) === Number(r.amount))
      )
    )
    .slice(0, 10)
    .map((r) => ({ txnId: r.txnId, txnDate: r.txnDate, merchantName: r.merchantName, amount: Number(r.amount) }))
}
