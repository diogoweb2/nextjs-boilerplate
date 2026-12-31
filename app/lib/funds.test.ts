/**
 * Funding — the accounting rule, coverage cap, restricted cash, auto-tag rules
 * and the expense report (BUSINESS_RULES.md §30). Run: `npm test`.
 */
import { test, describe } from 'node:test'
import assert from 'node:assert/strict'
import type { EnrichedTxn } from '@/app/lib/analytics'
import {
  addYearsIso,
  annotateFundRows,
  applyFundMarks,
  cashOnHandAsOf,
  coverageCap,
  defaultSpendBy,
  describeRule,
  expenseReportCsv,
  fundCoverage,
  fundMarks,
  matchFundRule,
  receiptFileName,
  receivedTotal,
  restrictedLines,
  roleForTxn,
  ruleShapeFor,
  summarizeFund,
  type FundDef,
  type FundItem,
  type FundRule,
} from '@/app/lib/funds'

const fund = (over: Partial<FundDef> = {}): FundDef => ({
  id: 1,
  name: 'Program',
  emoji: '💙',
  color: '#3b82f6',
  approvedTotal: 65000,
  startDate: '2026-12-30',
  spendBy: '2027-12-29',
  retentionYears: 7,
  heldIn: 'scotia',
  archived: false,
  ...over,
})

let nextId = 1
const item = (over: Partial<FundItem>): FundItem => ({
  id: nextId++,
  fundId: 1,
  transactionId: null,
  role: 'spend',
  txnDate: '2027-01-15',
  label: 'Provider',
  amount: 100,
  purpose: null,
  note: null,
  needsReview: false,
  receiptCount: 0,
  ...over,
})
const deposit = (amount: number, txnDate = '2026-12-30', over: Partial<FundItem> = {}) =>
  item({ role: 'funding', amount: -amount, txnDate, ...over })

const row = (over: Partial<EnrichedTxn>): EnrichedTxn => ({
  id: 1,
  source: 'scotia',
  flow: 'expense',
  txnDate: '2027-01-15',
  rawDescription: 'x',
  amount: 100,
  merchantId: 1,
  merchantName: 'Provider',
  categoryId: null,
  categoryName: 'Other',
  categoryColor: '#999',
  categoryKind: null,
  isRecurring: false,
  recurringAnnual: false,
  isSpecial: false,
  batchId: null,
  categorizeDismissed: false,
  synthetic: false,
  ...over,
})

describe('roleForTxn', () => {
  test('a charge is spend, money in is funding, a transfer or $0 can’t join', () => {
    assert.equal(roleForTxn('expense', 120), 'spend')
    assert.equal(roleForTxn('expense', -30), 'spend') // a refund from the provider
    assert.equal(roleForTxn('income', -25000), 'funding')
    assert.equal(roleForTxn('transfer', -25000), 'funding')
    assert.equal(roleForTxn('transfer', 500), null)
    assert.equal(roleForTxn('expense', 0), null)
  })
})

describe('coverage', () => {
  test('covers charges up to the approved total even before the money arrives', () => {
    const f = fund()
    const items = [deposit(25000), item({ amount: 30000, txnDate: '2027-03-01' })]
    assert.equal(receivedTotal(f, items), 25000)
    assert.equal(coverageCap(f, items), 65000)
    const s = summarizeFund(f, items, '2027-03-02')
    assert.equal(s.spent, 30000)
    assert.equal(s.overflow, 0)
    assert.equal(s.cashOnHand, -5000) // the household fronted $5k until the next payment
    assert.equal(s.restrictedCash, 0)
    assert.equal(s.toCome, 40000)
    assert.equal(s.leftToSpend, 35000)
  })

  test('a charge past the cap is split: the fund covers what is left, the rest is normal spend', () => {
    const f = fund({ approvedTotal: 1000 })
    const a = item({ amount: 800, txnDate: '2027-01-01' })
    const b = item({ amount: 500, txnDate: '2027-02-01' })
    const cov = fundCoverage(f, [deposit(1000), a, b])
    assert.equal(cov.get(a.id), 800)
    assert.equal(cov.get(b.id), 200)
    const s = summarizeFund(f, [deposit(1000), a, b], '2027-02-02')
    assert.equal(s.overflow, 300)
    assert.equal(s.leftToSpend, 0)
  })

  test('without an approved total only the money that arrived is covered', () => {
    const f = fund({ approvedTotal: null })
    const a = item({ amount: 1500 })
    const items = [deposit(1000), a]
    assert.equal(fundCoverage(f, items).get(a.id), 1000)
    assert.equal(summarizeFund(f, items, '2027-01-20').toCome, null)
  })

  test('received above the approved total raises the cap', () => {
    const f = fund({ approvedTotal: 1000 })
    assert.equal(coverageCap(f, [deposit(1200)]), 1200)
  })

  test('a refund goes back to the fund whole and frees room for later charges', () => {
    const f = fund({ approvedTotal: 1000 })
    const a = item({ amount: 1000, txnDate: '2027-01-01' })
    const r = item({ amount: -400, txnDate: '2027-01-10' })
    const b = item({ amount: 600, txnDate: '2027-02-01' })
    const items = [deposit(1000), a, r, b]
    const cov = fundCoverage(f, items)
    assert.equal(cov.get(r.id), -400)
    // The refund freed $400 of room: the next $600 charge gets $400, $200 is household spend.
    assert.equal(cov.get(b.id), 400)
    const s = summarizeFund(f, items, '2027-02-02')
    assert.equal(s.spent, 1000)
    assert.equal(s.overflow, 200)
  })

  test('items of another fund are ignored', () => {
    const f = fund()
    const other = item({ fundId: 2, amount: 999 })
    assert.equal(summarizeFund(f, [deposit(100), other], '2027-01-20').spent, 0)
  })
})

describe('summary', () => {
  test('missing receipts list charges only (oldest first); a refund or a deposit never needs one', () => {
    const f = fund()
    const late = item({ amount: 50, txnDate: '2027-02-01' })
    const early = item({ amount: 70, txnDate: '2027-01-01' })
    const withReceipt = item({ amount: 90, receiptCount: 1 })
    const refund = item({ amount: -20 })
    const s = summarizeFund(f, [deposit(1000), late, early, withReceipt, refund], '2027-02-02')
    assert.deepEqual(
      s.missingReceipts.map((i) => i.id),
      [early.id, late.id]
    )
    assert.equal(s.receiptCount, 1)
  })

  test('countdown, monthly target and keep-until date', () => {
    const f = fund()
    const s = summarizeFund(f, [deposit(25000)], '2026-12-31')
    assert.equal(s.daysLeft, 364)
    assert.equal(s.monthsLeft, 12)
    assert.equal(s.perMonthToFinish, Math.round((65000 / 12) * 100) / 100)
    assert.equal(s.keepUntil, '2034-12-29')
    assert.equal(s.ended, false)
    assert.equal(s.pacePerMonth, null) // < 2 weeks of history
  })

  test('pace over the last 90 days projects what would go unused', () => {
    const f = fund({ approvedTotal: 12000, startDate: '2027-01-01', spendBy: '2027-12-31' })
    const items = [deposit(12000, '2027-01-01'), item({ amount: 900, txnDate: '2027-03-15' })]
    const s = summarizeFund(f, items, '2027-03-31')
    assert.ok(s.pacePerMonth! > 300 && s.pacePerMonth! < 310) // 900 over 90 days
    assert.ok(s.projectedUnused! > 8000)
  })

  test('after the window ends there is no monthly target', () => {
    const s = summarizeFund(fund(), [deposit(100)], '2028-01-05')
    assert.equal(s.ended, true)
    assert.equal(s.monthsLeft, null)
    assert.equal(s.perMonthToFinish, null)
  })

  test('the default window is one year minus a day; leap days clamp', () => {
    assert.equal(defaultSpendBy('2026-12-30'), '2027-12-29')
    assert.equal(addYearsIso('2028-02-29', 1), '2029-02-28')
  })
})

describe('restricted cash', () => {
  test('unspent money in a tracked account is held back, as of each date', () => {
    const f = fund()
    const items = [deposit(25000, '2026-12-30'), item({ amount: 1000, txnDate: '2027-01-10' })]
    assert.equal(cashOnHandAsOf(f, items, '2026-12-29'), 0)
    assert.equal(cashOnHandAsOf(f, items, '2026-12-31'), 25000)
    assert.equal(cashOnHandAsOf(f, items, '2027-01-31'), 24000)
    assert.deepEqual(restrictedLines({ funds: [f], items }, '2027-01-31'), [
      { fundId: 1, name: 'Program', emoji: '💙', account: 'scotia', amount: 24000 },
    ])
  })

  test('money kept elsewhere or an archived fund holds nothing back', () => {
    const items = [deposit(25000)]
    assert.deepEqual(restrictedLines({ funds: [fund({ heldIn: 'elsewhere' })], items }, '2027-01-01'), [])
    assert.deepEqual(restrictedLines({ funds: [fund({ archived: true })], items }, '2027-01-01'), [])
  })

  test('fronted money (spent more than arrived) never goes negative', () => {
    const f = fund()
    assert.equal(cashOnHandAsOf(f, [deposit(100), item({ amount: 500 })], '2027-12-01'), 0)
  })
})

describe('budget view', () => {
  test('a deposit and a fully covered charge drop to $0; overflow keeps counting', () => {
    const f = fund({ approvedTotal: 1000 })
    const d = deposit(1000, '2026-12-30', { transactionId: 10 })
    const a = item({ amount: 800, transactionId: 11, txnDate: '2027-01-01' })
    const b = item({ amount: 500, transactionId: 12, txnDate: '2027-02-01' })
    const rows = [
      row({ id: 10, flow: 'income', amount: -1000, txnDate: '2026-12-30' }),
      row({ id: 11, amount: 800, txnDate: '2027-01-01' }),
      row({ id: 12, amount: 500, txnDate: '2027-02-01' }),
      row({ id: 13, amount: 40 }),
    ]
    const raw = annotateFundRows(rows, fundMarks({ funds: [f], items: [d, a, b] }))
    // Raw view: amounts untouched, marks attached.
    assert.deepEqual(
      raw.map((r) => r.amount),
      [-1000, 800, 500, 40]
    )
    assert.equal(raw[0].fund?.role, 'funding')
    assert.equal(raw[3].fund, undefined)
    const budget = applyFundMarks(raw)
    assert.deepEqual(
      budget.map((r) => r.amount),
      [0, 0, 300, 40]
    )
    // Dates (and so anchor months) never move.
    assert.deepEqual(
      budget.map((r) => r.txnDate),
      rows.map((r) => r.txnDate)
    )
  })

  test('no funds → the same array comes back', () => {
    const rows = [row({})]
    assert.equal(applyFundMarks(annotateFundRows(rows, new Map())), rows)
  })
})

describe('auto-tag rules', () => {
  const rule = (over: Partial<FundRule>): FundRule => ({
    id: 1,
    fundId: 1,
    merchantId: 7,
    role: 'spend',
    description: null,
    amount: null,
    purpose: 'Therapy',
    ...over,
  })
  const txn = {
    id: 99,
    merchantId: 7,
    rawDescription: 'PROVIDER  INC',
    amount: 150,
    txnDate: '2027-02-01',
    flow: 'expense' as const,
  }

  test('a merchant rule tags charges inside the fund window only', () => {
    const f = fund()
    assert.equal(matchFundRule([rule({})], [f], txn)?.fund.id, 1)
    assert.equal(matchFundRule([rule({})], [f], { ...txn, txnDate: '2028-01-05' }), null)
    assert.equal(matchFundRule([rule({})], [f], { ...txn, txnDate: '2026-12-01' }), null)
    assert.equal(matchFundRule([rule({})], [fund({ archived: true })], txn), null)
  })

  test('a deposit rule never tags a charge, and vice versa', () => {
    assert.equal(matchFundRule([rule({ role: 'funding' })], [fund()], txn), null)
    assert.equal(
      matchFundRule([rule({ role: 'funding' })], [fund()], { ...txn, flow: 'income', amount: -20000 })?.rule.role,
      'funding'
    )
  })

  test('catch-all labels need the description (case/space-insensitive) and the exact amount when generic', () => {
    const r = rule({ description: 'provider inc', amount: 150 })
    assert.ok(matchFundRule([r], [fund()], txn))
    assert.equal(matchFundRule([r], [fund()], { ...txn, amount: 151 }), null)
    assert.equal(matchFundRule([r], [fund()], { ...txn, rawDescription: 'OTHER' }), null)
  })

  test('the most specific rule wins', () => {
    const broad = rule({ id: 5, fundId: 1 })
    const exact = rule({ id: 2, fundId: 2, description: 'provider inc', amount: 150 })
    const hit = matchFundRule([broad, exact], [fund(), fund({ id: 2 })], txn)
    assert.equal(hit?.rule.id, 2)
  })

  test('rule shape: a real merchant needs nothing else; a catch-all adds description (+ amount if generic)', () => {
    const t = { rawDescription: 'withdrawal · Free Interac E-Transfer', amount: 120 }
    assert.deepEqual(ruleShapeFor(t, false, true), { description: null, amount: null })
    assert.deepEqual(ruleShapeFor(t, true, false), { description: t.rawDescription, amount: null })
    assert.deepEqual(ruleShapeFor(t, true, true), { description: t.rawDescription, amount: 120 })
    assert.match(describeRule({ description: null, amount: null }, 'Provider'), /every charge from Provider/)
    assert.match(describeRule({ description: 'x', amount: 120 }, 'E-Transfer Out'), /exactly \$120\.00/)
  })
})

describe('expense report', () => {
  test('grouped by provider with subtotals; missing receipts flagged; deposits listed', () => {
    const f = fund()
    const a = item({ label: 'Speech Clinic', amount: 200, txnDate: '2027-02-01' })
    const b = item({ label: 'Camp, Inc', amount: 300, txnDate: '2027-01-05' })
    const c = item({ label: 'Speech Clinic', amount: 100, txnDate: '2027-01-10' })
    const d = deposit(25000)
    const csv = expenseReportCsv(f, [a, b, c, d], new Map([[a.id, ['a.jpg']]]))
    const lines = csv.trim().split('\n')
    assert.equal(lines[0], 'Provider,Date,Amount,Paid by fund,What for,Note,Receipts,Status')
    assert.equal(lines[1], '"Camp, Inc",2027-01-05,300.00,300.00,,,,RECEIPT MISSING')
    assert.match(lines[2], /Subtotal — Camp, Inc/)
    assert.equal(lines[3], 'Speech Clinic,2027-01-10,100.00,100.00,,,,RECEIPT MISSING')
    assert.equal(lines[4], 'Speech Clinic,2027-02-01,200.00,200.00,,,a.jpg,ok')
    assert.match(lines[5], /300\.00,Subtotal — Speech Clinic/)
    assert.ok(lines.includes('Provider,2026-12-30,25000.00'))
  })

  test('receipt file names are Drive-safe and unique', () => {
    const name = receiptFileName(
      { id: 4, txnDate: '2027-01-10', label: 'Speech/Clinic: “North”', amount: 100 },
      { id: 9, filename: 'IMG_0001.HEIC' }
    )
    assert.equal(name, '2027-01-10 Speech Clinic North $100.00 (item 4, receipt 9).heic')
  })
})
