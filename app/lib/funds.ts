/**
 * Funding (BUSINESS_RULES.md §30) — the pure engine. No database, no auth.
 *
 * A fund is money given for ONE purpose (a program, a grant) for a period: the
 * program approves a total, pays it in one or more deposits, and every dollar
 * has to be spent on that purpose and proven with a receipt. None of it is the
 * household's own money, so:
 *   - a tagged deposit leaves income entirely, and
 *   - a tagged charge leaves spending for the part the fund covers.
 * The fund covers charges up to `max(approved, received)`, oldest first. A charge
 * beyond that is the household's own money and keeps counting as normal spend.
 * Covering up to the APPROVED total (not just what has arrived) is deliberate:
 * the money comes in parts as it gets spent, so the household fronts the gap
 * for a while — that gap is shown ("you fronted $X") instead of flipping the
 * charge into the budget and back out when the next payment lands.
 */
import type { EnrichedTxn } from '@/app/lib/analytics'

export type FundRole = 'funding' | 'spend'
export type FundAccount = 'scotia' | 'tangerine' | 'elsewhere'

export type FundDef = {
  id: number
  name: string
  emoji: string
  color: string
  /** What the program approved for the period; null = only what has arrived. */
  approvedTotal: number | null
  startDate: string
  spendBy: string | null
  retentionYears: number
  heldIn: FundAccount
  archived: boolean
}

export type FundItem = {
  id: number
  fundId: number
  transactionId: number | null
  role: FundRole
  txnDate: string
  label: string
  /** Signed like the transaction: a deposit is negative, a charge positive, a refund negative. */
  amount: number
  purpose: string | null
  note: string | null
  needsReview: boolean
  receiptCount: number
}

export type FundRule = {
  id: number
  fundId: number
  merchantId: number
  role: FundRole
  description: string | null
  amount: number | null
  purpose: string | null
}

export type FundLedger = { funds: FundDef[]; items: FundItem[] }

/** What a flow row carries once it's tagged (see `annotateFundRows`). */
export type FundMark = {
  fundId: number
  fundName: string
  fundEmoji: string
  itemId: number
  role: FundRole
  /** The part of the row the fund pays for (signed like the row). */
  covered: number
}

const round2 = (n: number) => Math.round(n * 100) / 100
const toCents = (n: number) => Math.round(n * 100)
const DAY_MS = 86_400_000
const AVG_MONTH_DAYS = 30.44

function dayIndex(iso: string): number {
  return Math.floor(Date.UTC(Number(iso.slice(0, 4)), Number(iso.slice(5, 7)) - 1, Number(iso.slice(8, 10))) / DAY_MS)
}

/** ISO date `days` after `iso` (negative goes back). */
export function addDaysIso(iso: string, days: number): string {
  return new Date((dayIndex(iso) + days) * DAY_MS).toISOString().slice(0, 10)
}

/** Same day `years` later (Feb 29 → Feb 28 in a non-leap year). */
export function addYearsIso(iso: string, years: number): string {
  const y = Number(iso.slice(0, 4)) + years
  const m = Number(iso.slice(5, 7))
  const d = Math.min(Number(iso.slice(8, 10)), new Date(Date.UTC(y, m, 0)).getUTCDate())
  return `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`
}

/** Default end of a one-year window: the day before the same date next year. */
export function defaultSpendBy(startDate: string): string {
  return addDaysIso(addYearsIso(startDate, 1), -1)
}

/** Which side of a fund a transaction can be on (null = it can't join one). */
export function roleForTxn(flow: 'expense' | 'income' | 'transfer', amount: number): FundRole | null {
  if (toCents(amount) === 0) return null
  if (flow === 'expense') return 'spend'
  // A deposit of fund money: normally income, but one already marked "don't count"
  // (a transfer) can still be the money that arrived.
  if (amount < 0) return 'funding'
  return null
}

const itemsOf = (fund: FundDef, items: FundItem[]) => items.filter((i) => i.fundId === fund.id)

/** Fund money that arrived (positive): the deposits, net of anything sent back. */
export function receivedTotal(fund: FundDef, items: FundItem[]): number {
  return round2(-itemsOf(fund, items).filter((i) => i.role === 'funding').reduce((s, i) => s + i.amount, 0))
}

/** The most the fund can cover: the approved total, or what arrived if more. */
export function coverageCap(fund: FundDef, items: FundItem[]): number {
  return Math.max(fund.approvedTotal ?? 0, receivedTotal(fund, items))
}

/**
 * How much of each spend item the fund pays for, oldest first, until the cap is
 * used up. A refund goes back to the fund whole (and frees room for later
 * charges). Deposits cover themselves entirely. Signed like the item.
 */
export function fundCoverage(fund: FundDef, items: FundItem[]): Map<number, number> {
  const out = new Map<number, number>()
  const mine = itemsOf(fund, items)
  for (const i of mine) if (i.role === 'funding') out.set(i.id, i.amount)
  const cap = toCents(coverageCap(fund, items))
  const spend = mine
    .filter((i) => i.role === 'spend')
    .sort((a, b) => a.txnDate.localeCompare(b.txnDate) || a.id - b.id)
  let used = 0
  for (const i of spend) {
    const a = toCents(i.amount)
    let c: number
    if (a >= 0) {
      c = Math.min(a, Math.max(0, cap - used))
      used += c
    } else {
      c = a
      used = Math.max(0, used + a)
    }
    out.set(i.id, c / 100)
  }
  return out
}

export type FundSummary = {
  fund: FundDef
  approved: number | null
  received: number
  /** Charges the fund paid for, net of refunds. */
  spent: number
  /** Tagged charges beyond what the fund can cover — they count as normal spending. */
  overflow: number
  /** What can still be spent from the fund (cap − spent). */
  leftToSpend: number
  /** Received − spent. Negative = the household fronted the money; a later payment covers it. */
  cashOnHand: number
  /** Approved but not paid out yet (null when no approved total is set). */
  toCome: number | null
  spentPct: number
  /** Share of the money that ARRIVED that has been spent (the next payment follows spending). */
  spentOfReceivedPct: number | null
  missingReceipts: FundItem[]
  needsReview: FundItem[]
  itemCount: number
  receiptCount: number
  daysLeft: number | null
  /** Whole months left in the window (≥ 1 while it's open). */
  monthsLeft: number | null
  ended: boolean
  notStarted: boolean
  /** Spend this much a month to use everything by `spendBy`. */
  perMonthToFinish: number | null
  /** Recent pace: fund-paid spend over the last 90 days (or since the start), per month. */
  pacePerMonth: number | null
  /** At that pace, what would be left unused at `spendBy`. */
  projectedUnused: number | null
  /** Keep every record until this date (end of window + retention years). */
  keepUntil: string
  /** Unspent fund money sitting in a tracked chequing account (never negative). */
  restrictedCash: number
}

export function summarizeFund(fund: FundDef, items: FundItem[], todayIso: string): FundSummary {
  const mine = itemsOf(fund, items)
  const cov = fundCoverage(fund, items)
  const spend = mine.filter((i) => i.role === 'spend')
  const received = receivedTotal(fund, items)
  const cap = coverageCap(fund, items)
  const spent = round2(spend.reduce((s, i) => s + (cov.get(i.id) ?? 0), 0))
  const overflow = round2(spend.reduce((s, i) => s + (i.amount - (cov.get(i.id) ?? 0)), 0))
  const leftToSpend = round2(Math.max(0, cap - spent))
  const cashOnHand = round2(received - spent)
  const approved = fund.approvedTotal
  const toCome = approved != null ? round2(Math.max(0, approved - received)) : null

  const today = dayIndex(todayIso)
  const notStarted = today < dayIndex(fund.startDate)
  const end = fund.spendBy ? dayIndex(fund.spendBy) : null
  const daysLeft = end != null ? end - today + 1 : null
  const ended = daysLeft != null && daysLeft <= 0
  const monthsLeft = daysLeft != null && daysLeft > 0 ? Math.max(1, Math.ceil(daysLeft / AVG_MONTH_DAYS)) : null
  const perMonthToFinish = monthsLeft ? round2(leftToSpend / monthsLeft) : null

  // Pace needs a couple of weeks of history to mean anything.
  const daysSinceStart = today - dayIndex(fund.startDate) + 1
  const basisDays = Math.min(90, daysSinceStart)
  let pacePerMonth: number | null = null
  if (basisDays >= 14) {
    const from = today - basisDays + 1
    const recent = spend
      .filter((i) => {
        const d = dayIndex(i.txnDate)
        return d >= from && d <= today
      })
      .reduce((s, i) => s + (cov.get(i.id) ?? 0), 0)
    pacePerMonth = round2((recent / basisDays) * AVG_MONTH_DAYS)
  }
  const projectedUnused =
    pacePerMonth != null && daysLeft != null && daysLeft > 0
      ? round2(Math.max(0, leftToSpend - (pacePerMonth * daysLeft) / AVG_MONTH_DAYS))
      : null

  const windowEnd = fund.spendBy ?? defaultSpendBy(fund.startDate)
  return {
    fund,
    approved,
    received,
    spent,
    overflow,
    leftToSpend,
    cashOnHand,
    toCome,
    spentPct: cap > 0 ? Math.min(100, (spent / cap) * 100) : 0,
    spentOfReceivedPct: received > 0 ? Math.min(100, (spent / received) * 100) : null,
    missingReceipts: spend
      .filter((i) => i.amount > 0 && i.receiptCount === 0)
      .sort((a, b) => a.txnDate.localeCompare(b.txnDate) || a.id - b.id),
    needsReview: mine.filter((i) => i.needsReview).sort((a, b) => b.txnDate.localeCompare(a.txnDate)),
    itemCount: mine.length,
    receiptCount: mine.reduce((s, i) => s + i.receiptCount, 0),
    daysLeft,
    monthsLeft,
    ended,
    notStarted,
    perMonthToFinish,
    pacePerMonth,
    projectedUnused,
    keepUntil: addYearsIso(windowEnd, fund.retentionYears),
    restrictedCash: fund.heldIn === 'elsewhere' || fund.archived ? 0 : round2(Math.max(0, cashOnHand)),
  }
}

/**
 * Unspent fund money as of a date (deposits − fund-paid charges up to then),
 * never negative. Used for the emergency-fund history line.
 */
export function cashOnHandAsOf(fund: FundDef, items: FundItem[], asOfIso: string): number {
  const cov = fundCoverage(fund, items)
  let total = 0
  for (const i of itemsOf(fund, items)) {
    if (i.txnDate > asOfIso) continue
    total += i.role === 'funding' ? -i.amount : -(cov.get(i.id) ?? 0)
  }
  return round2(Math.max(0, total))
}

export type RestrictedLine = { fundId: number; name: string; emoji: string; account: 'scotia' | 'tangerine'; amount: number }

/**
 * Fund money still sitting in each tracked chequing account — not the
 * household's to spend, so the emergency fund and safe-to-move leave it out.
 * Archived funds and money kept elsewhere don't count.
 */
export function restrictedLines(ledger: FundLedger, asOfIso: string): RestrictedLine[] {
  const out: RestrictedLine[] = []
  for (const f of ledger.funds) {
    if (f.archived || f.heldIn === 'elsewhere') continue
    const amount = cashOnHandAsOf(f, ledger.items, asOfIso)
    if (toCents(amount) > 0) out.push({ fundId: f.id, name: f.name, emoji: f.emoji, account: f.heldIn, amount })
  }
  return out
}

export function restrictedByAccount(lines: RestrictedLine[]): { scotia: number; tangerine: number } {
  const sum = (a: 'scotia' | 'tangerine') => round2(lines.filter((l) => l.account === a).reduce((s, l) => s + l.amount, 0))
  return { scotia: sum('scotia'), tangerine: sum('tangerine') }
}

/** Total fund money held in tracked chequing accounts as of a date. */
export function restrictedTotalAsOf(ledger: FundLedger, asOfIso: string): number {
  return round2(restrictedLines(ledger, asOfIso).reduce((s, l) => s + l.amount, 0))
}

/** Per transaction id: which fund it belongs to and how much of it the fund covers. */
export function fundMarks(ledger: FundLedger): Map<number, FundMark> {
  const out = new Map<number, FundMark>()
  for (const f of ledger.funds) {
    const cov = fundCoverage(f, ledger.items)
    for (const i of itemsOf(f, ledger.items)) {
      if (i.transactionId == null) continue
      out.set(i.transactionId, {
        fundId: f.id,
        fundName: f.name,
        fundEmoji: f.emoji,
        itemId: i.id,
        role: i.role,
        covered: cov.get(i.id) ?? 0,
      })
    }
  }
  return out
}

/** Attach each row's fund mark (amounts untouched — the raw, as-imported view). */
export function annotateFundRows(rows: EnrichedTxn[], marks: Map<number, FundMark>): EnrichedTxn[] {
  if (marks.size === 0) return rows
  return rows.map((t) => {
    const fund = marks.get(t.id)
    return fund ? { ...t, fund } : t
  })
}

/**
 * The budget view: a tagged row keeps its date (so the anchor month never moves)
 * but only the part the fund does NOT cover still counts — $0 for a deposit and
 * for a fully covered charge, the overflow for a charge past the fund's cap.
 */
export function applyFundMarks(rows: EnrichedTxn[]): EnrichedTxn[] {
  let changed = false
  const out = rows.map((t) => {
    if (!t.fund || toCents(t.fund.covered) === 0) return t
    changed = true
    return { ...t, amount: round2(t.amount - t.fund.covered) }
  })
  return changed ? out : rows
}

// ---------------------------------------------------------------------------
// Auto-tag rules
// ---------------------------------------------------------------------------

export function normalizeDescription(s: string): string {
  return s.toLowerCase().replace(/\s+/g, ' ').trim()
}

export type RuleTxn = {
  id: number
  merchantId: number
  rawDescription: string
  amount: number
  txnDate: string
  flow: 'expense' | 'income' | 'transfer'
}

/**
 * The rule (and fund) a freshly imported transaction falls under, or null. A
 * rule only fires inside its fund's window and for the matching side (a deposit
 * rule never tags a charge). The most specific rule wins (amount + description
 * > description > merchant), then the newest.
 */
export function matchFundRule(
  rules: FundRule[],
  funds: FundDef[],
  txn: RuleTxn
): { rule: FundRule; fund: FundDef } | null {
  const role = roleForTxn(txn.flow, txn.amount)
  if (!role) return null
  const desc = normalizeDescription(txn.rawDescription)
  const fundById = new Map(funds.map((f) => [f.id, f]))
  const candidates = rules
    .filter(
      (r) =>
        r.merchantId === txn.merchantId &&
        r.role === role &&
        (r.description == null || normalizeDescription(r.description) === desc) &&
        (r.amount == null || toCents(r.amount) === toCents(txn.amount))
    )
    .flatMap((rule) => {
      const fund = fundById.get(rule.fundId)
      if (!fund || fund.archived) return []
      if (txn.txnDate < fund.startDate) return []
      if (fund.spendBy && txn.txnDate > fund.spendBy) return []
      return [{ rule, fund }]
    })
  const specificity = (r: FundRule) => (r.description != null ? 2 : 0) + (r.amount != null ? 1 : 0)
  candidates.sort((a, b) => specificity(b.rule) - specificity(a.rule) || b.rule.id - a.rule.id)
  return candidates[0] ?? null
}

/**
 * What an "always tag" rule keys on. A real merchant is enough. A catch-all bank
 * label (E-Transfer Out, Other Deposit…) is shared by unrelated payments, so the
 * rule also needs the bank's description — and the exact amount when even the
 * description is generic (the same text on many different payments).
 */
export function ruleShapeFor(
  txn: { rawDescription: string; amount: number },
  catchAll: boolean,
  genericDescription: boolean
): { description: string | null; amount: number | null } {
  if (!catchAll) return { description: null, amount: null }
  return { description: txn.rawDescription, amount: genericDescription ? round2(txn.amount) : null }
}

/** One plain line describing what a rule matches, for the fund page and the tag form. */
export function describeRule(r: { description: string | null; amount: number | null }, merchantName: string): string {
  if (r.description == null) return `every charge from ${merchantName}`
  const desc = `“${r.description}”`
  return r.amount != null
    ? `${merchantName} of exactly $${Math.abs(r.amount).toFixed(2)} (${desc})`
    : `${merchantName} described as ${desc}`
}

// ---------------------------------------------------------------------------
// Expense report (CSV) — grouped by provider, as funders ask receipts sorted
// ---------------------------------------------------------------------------

export type ReportRow = {
  provider: string
  date: string
  amount: number
  covered: number
  purpose: string | null
  note: string | null
  receipts: string[]
  status: string
}

function csvCell(v: string | number | null): string {
  const s = v == null ? '' : String(v)
  return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s
}

/** Rows for the expense report: every spend item, by provider then date, with a subtotal per provider. */
export function expenseReportRows(fund: FundDef, items: FundItem[], receiptNames: Map<number, string[]>): ReportRow[] {
  const cov = fundCoverage(fund, items)
  return itemsOf(fund, items)
    .filter((i) => i.role === 'spend')
    .map((i) => ({
      provider: i.label,
      date: i.txnDate,
      amount: i.amount,
      covered: cov.get(i.id) ?? 0,
      purpose: i.purpose,
      note: i.note,
      receipts: receiptNames.get(i.id) ?? [],
      status:
        i.amount > 0 && (receiptNames.get(i.id) ?? []).length === 0
          ? 'RECEIPT MISSING'
          : i.needsReview
            ? 'auto-tagged, not confirmed'
            : 'ok',
    }))
    .sort((a, b) => a.provider.localeCompare(b.provider) || a.date.localeCompare(b.date))
}

export function expenseReportCsv(fund: FundDef, items: FundItem[], receiptNames: Map<number, string[]>): string {
  const rows = expenseReportRows(fund, items, receiptNames)
  const lines = [['Provider', 'Date', 'Amount', 'Paid by fund', 'What for', 'Note', 'Receipts', 'Status'].join(',')]
  let current: string | null = null
  let subtotal = 0
  const flush = () => {
    if (current != null) lines.push(['', '', '', round2(subtotal).toFixed(2), `Subtotal — ${current}`, '', '', ''].map(csvCell).join(','))
  }
  for (const r of rows) {
    if (r.provider !== current) {
      flush()
      current = r.provider
      subtotal = 0
    }
    subtotal += r.covered
    lines.push(
      [r.provider, r.date, r.amount.toFixed(2), r.covered.toFixed(2), r.purpose, r.note, r.receipts.join(' | '), r.status]
        .map(csvCell)
        .join(',')
    )
  }
  flush()
  const deposits = itemsOf(fund, items).filter((i) => i.role === 'funding')
  if (deposits.length) {
    lines.push('')
    lines.push(['Money received', 'Date', 'Amount'].join(','))
    for (const d of deposits.sort((a, b) => a.txnDate.localeCompare(b.txnDate))) {
      lines.push([d.label, d.txnDate, (-d.amount).toFixed(2)].map(csvCell).join(','))
    }
  }
  return lines.join('\n') + '\n'
}

/** A filesystem/Drive-safe name for a receipt: date, provider, amount, ids. */
export function receiptFileName(
  item: { id: number; txnDate: string; label: string; amount: number },
  receipt: { id: number; filename: string }
): string {
  const ext = (receipt.filename.match(/\.([a-z0-9]{1,5})$/i)?.[1] ?? 'bin').toLowerCase()
  const label = item.label.replace(/[^A-Za-z0-9 &.-]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 60) || 'item'
  return `${item.txnDate} ${label} $${Math.abs(item.amount).toFixed(2)} (item ${item.id}, receipt ${receipt.id}).${ext}`
}
