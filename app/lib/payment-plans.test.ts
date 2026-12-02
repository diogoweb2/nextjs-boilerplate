/**
 * Payment plans — the accounting rule and the recalculation logic
 * (BUSINESS_RULES.md §29). Run: `npm test`.
 */
import { test, describe } from 'node:test'
import assert from 'node:assert/strict'
import type { EnrichedTxn } from '@/app/lib/analytics'
import {
  applyPaymentPlans,
  computeSchedule,
  creditOwed,
  describeChange,
  monthsToFreeze,
  suggestPlan,
  withFrozen,
  type LedgerPlan,
  type PlanEntry,
  type PlanTerms,
} from '@/app/lib/payment-plans'

const amountTerms = (monthly: number, start = '2027-01'): PlanTerms => ({
  mode: 'amount',
  monthlyAmount: monthly,
  endMonth: null,
  startMonth: start,
  pausedAfter: null,
})
const endTerms = (end: string, start = '2027-01'): PlanTerms => ({
  mode: 'end',
  monthlyAmount: null,
  endMonth: end,
  startMonth: start,
  pausedAfter: null,
})
const totals = (s: ReturnType<typeof computeSchedule>) => s.months.map((m) => [m.month, m.total])
const sumTotals = (s: ReturnType<typeof computeSchedule>) =>
  Math.round(s.months.reduce((a, m) => a + m.total, 0) * 100) / 100

describe('computeSchedule — fixed monthly amount', () => {
  test('end date is computed and the last payment absorbs the remainder', () => {
    const s = computeSchedule(5000, amountTerms(450), [], '2026-12')
    assert.equal(s.months.length, 12)
    assert.equal(s.months[0].month, '2027-01')
    assert.equal(s.months[10].total, 450)
    assert.equal(s.months[11].total, 50) // 5000 − 11 × 450
    assert.equal(s.endMonth, '2027-12')
    assert.equal(s.regularPayment, 450)
    assert.equal(sumTotals(s), 5000)
    assert.equal(s.state, 'scheduled')
    assert.equal(s.paidToDate, 0)
    assert.equal(s.remaining, 5000)
  })

  test('plans crossing years keep counting month by month', () => {
    const s = computeSchedule(1200, amountTerms(500, '2026-11'), [], '2026-11')
    assert.deepEqual(totals(s), [
      ['2026-11', 500],
      ['2026-12', 500],
      ['2027-01', 200],
    ])
    assert.equal(s.months[0].status, 'current')
    assert.equal(s.paidToDate, 500)
    assert.equal(s.remaining, 700)
    assert.equal(s.monthsLeft, 2)
    assert.equal(s.state, 'active')
  })
})

describe('computeSchedule — finish by a date', () => {
  test('amount is computed; the last payment absorbs the cents', () => {
    const s = computeSchedule(5000, endTerms('2027-12'), [], '2026-12')
    assert.equal(s.months.length, 12)
    assert.equal(s.months[0].total, 416.66)
    assert.equal(s.months[11].total, 416.74)
    assert.equal(sumTotals(s), 5000)
    assert.equal(s.regularPayment, 416.66)
  })

  test('awkward cents never go negative', () => {
    const s = computeSchedule(0.15, endTerms('2027-10'), [], '2026-12')
    assert.equal(sumTotals(s), 0.15)
    for (const m of s.months) assert.ok(m.total >= 0)
  })

  test('an end month already charged rolls the balance into the next month', () => {
    // Frozen through the end month, then $1,000 more arrives.
    const entries: PlanEntry[] = [
      { month: '2027-01', kind: 'scheduled', amount: 500 },
      { month: '2027-02', kind: 'scheduled', amount: 500 },
    ]
    const s = computeSchedule(2000, endTerms('2027-02'), entries, '2027-02')
    assert.deepEqual(totals(s).slice(-1), [['2027-03', 1000]])
    assert.equal(s.endMonth, '2027-03')
  })
})

describe('recalculation never rewrites months already charged', () => {
  test('fixed amount: adding a charge moves the end date, not the payment', () => {
    const terms = amountTerms(500)
    const before = computeSchedule(5000, terms, [], '2027-03')
    // Freeze Jan–Mar (Mar is the current month: already charged on the 1st).
    const entries = withFrozen(5000, terms, [], '2027-03')
    assert.deepEqual(
      entries.map((e) => [e.month, e.amount]),
      [
        ['2027-01', 500],
        ['2027-02', 500],
        ['2027-03', 500],
      ]
    )
    const after = computeSchedule(6000, terms, entries, '2027-03')
    assert.deepEqual(totals(after).slice(0, 3), totals(before).slice(0, 3))
    assert.equal(before.endMonth, '2027-10')
    assert.equal(after.endMonth, '2027-12')
    assert.equal(after.regularPayment, 500)
    assert.equal(sumTotals(after), 6000)
    assert.equal(
      describeChange(before, after, '2027-03'),
      'End date moved from Oct 2027 to Dec 2027'
    )
  })

  test('fixed end date: adding a charge raises the payment from next month on', () => {
    const terms = endTerms('2027-10')
    const before = computeSchedule(5000, terms, [], '2027-01')
    const entries = withFrozen(5000, terms, [], '2027-01')
    const after = computeSchedule(6000, terms, entries, '2027-01')
    assert.equal(after.months[0].total, 500) // January keeps its payment
    assert.equal(after.months[1].total, 611.11) // 5500 / 9
    assert.equal(after.endMonth, '2027-10')
    assert.equal(sumTotals(after), 6000)
    assert.equal(
      describeChange(before, after, '2027-01'),
      'Payment went from $500 to $611.11 starting Feb 2027'
    )
  })

  test('reshaping a plan that starts this month names this month', () => {
    const before = computeSchedule(761.16, amountTerms(200, '2026-12'), [], '2026-12')
    const after = computeSchedule(761.16, endTerms('2027-06', '2026-12'), [], '2026-12')
    assert.equal(after.months[0].total, 108.73)
    assert.equal(
      describeChange(before, after, '2026-12'),
      'Payment went from $200 to $108.73 starting Dec 2026 and end date moved from Mar 2027 to Jun 2027'
    )
  })

  test('freezing is idempotent and only covers start → current month', () => {
    const terms = amountTerms(500)
    assert.deepEqual(monthsToFreeze(5000, terms, [], '2026-12'), []) // not started
    const once = withFrozen(5000, terms, [], '2027-02')
    assert.deepEqual(monthsToFreeze(5000, terms, once, '2027-02'), [])
  })

  test('the schedule is the same whenever it is computed (derived, not stored)', () => {
    const terms = endTerms('2027-06', '2027-01')
    const jan = computeSchedule(3000, terms, [], '2027-01')
    const may = computeSchedule(3000, terms, [], '2027-05')
    assert.deepEqual(
      jan.months.map((m) => [m.month, m.total]),
      may.months.map((m) => [m.month, m.total])
    )
  })
})

describe('lump sums, credits, pause', () => {
  test('paying early shortens a fixed-amount plan', () => {
    const terms = amountTerms(500)
    const frozen = withFrozen(5000, terms, [], '2027-02')
    const entries: PlanEntry[] = [...frozen, { month: '2027-02', kind: 'extra', amount: 2000 }]
    const s = computeSchedule(5000, terms, entries, '2027-02')
    assert.equal(s.paidToDate, 3000)
    assert.equal(s.remaining, 2000)
    assert.equal(s.endMonth, '2027-06')
    assert.equal(sumTotals(s), 5000)
  })

  test('a lump sum that only trims the last payment says so', () => {
    const terms = amountTerms(200, '2026-12')
    const before = computeSchedule(761.16, terms, [], '2026-12')
    const frozen = withFrozen(761.16, terms, [], '2026-12')
    const after = computeSchedule(761.16, terms, [...frozen, { month: '2026-12', kind: 'extra', amount: 100 }], '2026-12')
    assert.equal(after.endMonth, '2027-03')
    assert.equal(
      describeChange(before, after, '2026-12'),
      'Payments stay at $200; the last one (Mar 2027) went from $161.16 to $61.16'
    )
  })

  test('paying off the full balance completes the plan', () => {
    const terms = endTerms('2027-10')
    const frozen = withFrozen(5000, terms, [], '2027-03')
    const entries: PlanEntry[] = [...frozen, { month: '2027-03', kind: 'extra', amount: 3500 }]
    const s = computeSchedule(5000, terms, entries, '2027-03')
    assert.equal(s.remaining, 0)
    assert.equal(s.monthsLeft, 0)
    assert.equal(s.state, 'complete')
  })

  test('removing every charge after paying credits the difference back this month', () => {
    const terms = amountTerms(500)
    const frozen = withFrozen(5000, terms, [], '2027-02') // Jan + Feb counted = $1,000
    assert.equal(creditOwed(0, frozen), 1000)
    const entries: PlanEntry[] = [...frozen, { month: '2027-02', kind: 'credit', amount: -1000 }]
    const s = computeSchedule(0, terms, entries, '2027-02', { hasItems: false })
    assert.equal(s.paidToDate, 0)
    assert.equal(s.remaining, 0)
    assert.equal(s.state, 'empty')
    // Past months keep what they counted; the credit balances it.
    assert.equal(s.months.find((m) => m.month === '2027-01')!.total, 500)
    assert.equal(s.months.find((m) => m.month === '2027-02')!.total, -500)
  })

  test('a paused plan charges nothing until resumed', () => {
    const terms = { ...amountTerms(500), pausedAfter: '2027-02' }
    const entries = withFrozen(5000, amountTerms(500), [], '2027-02')
    const s = computeSchedule(5000, terms, entries, '2027-04')
    assert.equal(s.state, 'paused')
    assert.equal(s.monthsLeft, 0)
    assert.equal(s.remaining, 4000)
    assert.equal(s.paidToDate, 1000)
  })
})

describe('suggestPlan', () => {
  test('half of a typical surplus, rounded up to $10', () => {
    const s = suggestPlan(5000, '2027-01', {
      expectedIncome: 9200,
      typicalSpend: 8360,
      monthsSampled: 6,
      otherPlansMonthly: 0,
    })
    assert.equal(s.basis, 'surplus')
    assert.equal(s.monthlyAmount, 420)
    assert.equal(s.months, 12)
    assert.equal(s.endMonth, '2027-12')
    assert.match(s.reason, /half of what a typical month leaves over/)
  })

  test('other plans reduce what is free, and long plans cap at 24 months', () => {
    const s = suggestPlan(10000, '2027-01', {
      expectedIncome: 9000,
      typicalSpend: 8700,
      monthsSampled: 6,
      otherPlansMonthly: 100,
    })
    assert.equal(s.months, 24)
    assert.ok(s.monthlyAmount * 24 >= 10000)
    assert.match(s.reason, /other plans/)
  })

  test('no surplus → spread evenly over 12 months, explained', () => {
    const s = suggestPlan(6000, '2027-01', {
      expectedIncome: 8000,
      typicalSpend: 9000,
      monthsSampled: 6,
      otherPlansMonthly: 0,
    })
    assert.equal(s.basis, 'even')
    assert.equal(s.months, 12)
    assert.equal(s.monthlyAmount, 500)
    assert.match(s.reason, /isn't leaving a surplus/)
  })
})

// ---------------------------------------------------------------------------
// The accounting rule on flow rows
// ---------------------------------------------------------------------------

function txn(id: number, txnDate: string, amount: number, extra: Partial<EnrichedTxn> = {}): EnrichedTxn {
  return {
    id,
    source: 'amex',
    flow: 'expense',
    txnDate,
    rawDescription: `T${id}`,
    amount,
    merchantId: id,
    merchantName: `Merchant ${id}`,
    categoryId: 7,
    categoryName: 'Travel',
    categoryColor: '#0ea5e9',
    categoryKind: 'expense',
    isRecurring: false,
    recurringAnnual: false,
    isSpecial: false,
    batchId: 1,
    ...extra,
  }
}

function plan(principal: number, terms: PlanTerms, entries: PlanEntry[] = []): LedgerPlan {
  return {
    id: 3,
    name: 'Trip to X 2027',
    categoryId: 7,
    categoryName: 'Travel',
    categoryColor: '#0ea5e9',
    categoryKind: 'expense',
    terms,
    principal,
    entries,
    itemCount: 2,
  }
}

const spendIn = (rows: EnrichedTxn[], ym: string) =>
  Math.round(
    rows.filter((t) => t.flow === 'expense' && t.txnDate.startsWith(ym)).reduce((s, t) => s + t.amount, 0) * 100
  ) / 100
const totalSpend = (rows: EnrichedTxn[]) =>
  Math.round(rows.filter((t) => t.flow === 'expense').reduce((s, t) => s + t.amount, 0) * 100) / 100

describe('applyPaymentPlans — the accounting rule', () => {
  const raw = [
    txn(1, '2026-12-03', 6000), // flight
    txn(2, '2026-12-10', 2000), // hotel
    txn(3, '2026-12-11', 120, { categoryName: 'Dining', categoryId: 8 }),
    txn(4, '2026-12-15', -9000, { flow: 'income', categoryName: 'Salary', categoryKind: 'income' }),
  ]
  // $3,000 of the flight is covered by a goal → the plan spreads $5,000.
  const ledger = {
    plans: [plan(5000, amountTerms(500))],
    items: [
      { planId: 3, transactionId: 1, movedAmount: 3000 },
      { planId: 3, transactionId: 2, movedAmount: 2000 },
    ],
  }

  test('planned charges stop counting in their original month (rows stay)', () => {
    const out = applyPaymentPlans(raw, ledger, { curMonth: '2026-12', throughMonth: '2026-12' })
    assert.equal(spendIn(raw, '2026-12'), 8120)
    assert.equal(spendIn(out, '2026-12'), 3120) // the goal-covered $3,000 stays, offset by the goal income
    const flight = out.find((t) => t.id === 1)!
    assert.equal(flight.amount, 3000)
    assert.deepEqual(flight.planned, { planId: 3, planName: 'Trip to X 2027', moved: 3000 })
    assert.equal(out.find((t) => t.id === 2)!.amount, 0) // still present → the anchor can't move back
    assert.equal(out.filter((t) => t.plan).length, 0) // plan starts in January
  })

  test('each active month carries its payment in the plan category', () => {
    const out = applyPaymentPlans(raw, ledger, { curMonth: '2027-03', throughMonth: '2027-03' })
    const jan = out.filter((t) => t.plan && t.txnDate.startsWith('2027-01'))
    assert.equal(jan.length, 1)
    assert.equal(jan[0].amount, 500)
    assert.equal(jan[0].categoryName, 'Travel')
    assert.equal(jan[0].txnDate, '2027-01-01')
    assert.equal(jan[0].synthetic, true)
    assert.ok(jan[0].id < 0)
    assert.equal(spendIn(out, '2027-02'), 500)
    // Not beyond the analytics anchor.
    assert.equal(out.filter((t) => t.plan && t.txnDate > '2027-03-31').length, 0)
  })

  test('nothing disappears: total spend over the plan life is unchanged', () => {
    const out = applyPaymentPlans(raw, ledger, { curMonth: '2026-12', throughMonth: '2030-12' })
    assert.equal(totalSpend(out), totalSpend(raw))
  })

  test('refunds on planned charges reduce the plan', () => {
    const withRefund = [...raw, txn(5, '2027-01-20', -500)]
    const refundLedger = {
      plans: [plan(4500, amountTerms(500))],
      items: [...ledger.items, { planId: 3, transactionId: 5, movedAmount: -500 }],
    }
    const out = applyPaymentPlans(withRefund, refundLedger, { curMonth: '2026-12', throughMonth: '2030-12' })
    assert.equal(out.find((t) => t.id === 5)!.amount, 0) // the refund moved into the plan too
    assert.equal(spendIn(out, '2027-09'), 500)
    assert.equal(spendIn(out, '2027-10'), 0) // one month shorter
    assert.equal(totalSpend(out), totalSpend(withRefund))
  })

  test('deleting the plan returns every number to where it was', () => {
    const out = applyPaymentPlans(raw, { plans: [], items: [] }, { curMonth: '2027-03', throughMonth: '2027-03' })
    assert.deepEqual(out, raw)
  })

  test('removing all items after paying keeps spend whole through the credit', () => {
    const terms = amountTerms(500)
    const entries: PlanEntry[] = [
      ...withFrozen(5000, terms, [], '2027-02'),
      { month: '2027-02', kind: 'credit', amount: -1000 },
    ]
    const emptied = { plans: [{ ...plan(0, terms, entries), itemCount: 0 }], items: [] }
    const out = applyPaymentPlans(raw, emptied, { curMonth: '2027-02', throughMonth: '2030-12' })
    assert.equal(totalSpend(out), totalSpend(raw))
    assert.equal(spendIn(out, '2027-01'), 500) // January is never rewritten
    assert.equal(spendIn(out, '2027-02'), -500) // Feb's own $500 instalment − the $1,000 credit
  })
})
