/**
 * Surplus prompt — goal money moved to Net-Zero already has its job, so it is
 * never offered again as surplus (BUSINESS_RULES.md §10b). Run: `npm test`.
 */
import { test, describe } from 'node:test'
import assert from 'node:assert/strict'
import type { EnrichedTxn } from '@/app/lib/analytics'

// surplus.ts reaches the DB client through analytics.ts; neon() only needs a
// well-formed URL at import time (no query is ever sent from these tests).
process.env.DATABASE_URL ??= 'postgres://test:test@localhost/test'
const load = async () => ({ ...(await import('@/app/lib/analytics')), ...(await import('@/app/lib/surplus')) })

let nextId = 1
const row = (over: Partial<EnrichedTxn>): EnrichedTxn => ({
  id: nextId++,
  source: 'scotia',
  flow: 'expense',
  txnDate: '2026-12-10',
  rawDescription: 'x',
  amount: 100,
  merchantId: 1,
  merchantName: 'Shop',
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

const pay = (amount: number, txnDate: string) =>
  row({ flow: 'income', amount: -amount, txnDate, merchantName: 'Payroll', categoryName: 'Other Income' })
const spend = (amount: number, txnDate: string) => row({ amount, txnDate })
/** "Move money → Net-Zero": a synthetic Goal Spend income row. */
const moveToNetZero = (amount: number, txnDate: string) =>
  row({ source: 'manual', flow: 'income', amount: -amount, txnDate, categoryName: 'Goal Spend', synthetic: true })

describe('surplusNet', () => {
  test('goal money moved to Net-Zero is left out of the surplus, not out of net', async () => {
    const { netOverRange, surplusNet } = await load()
    const flows = [pay(5000, '2026-12-03'), spend(3000, '2026-12-10'), moveToNetZero(3054.06, '2026-12-03')]
    assert.equal(netOverRange(flows, '2026-12', '2026-12'), 5054.06)
    assert.equal(surplusNet(flows, '2026-12'), 2000)
  })

  test('"Pay with goal" rows (the purchase’s own category) still count', async () => {
    const { surplusNet } = await load()
    const paid = row({ source: 'manual', flow: 'income', amount: -800, categoryName: 'Travel', synthetic: true })
    const flows = [pay(5000, '2026-12-03'), spend(4000, '2026-12-10'), paid]
    assert.equal(surplusNet(flows, '2026-12'), 1800)
  })

  test('a month that was only positive because of the move does not prompt', async () => {
    const { completedNetPositiveMonths } = await load()
    const flows = [pay(3000, '2026-11-05'), spend(3500, '2026-11-10'), moveToNetZero(1000, '2026-11-20'), spend(10, '2026-12-01')]
    assert.deepEqual(completedNetPositiveMonths(flows, '2026-12', '2026-06'), [])
  })

  test('the prompt and the "Available to give a job" preview agree', async () => {
    const { completedNetPositiveMonths, computePendingSurplus } = await load()
    const flows = [pay(5000, '2026-12-03'), spend(3000, '2026-12-10'), moveToNetZero(3054.06, '2026-12-03')]
    const [m] = completedNetPositiveMonths(flows, '2026-12', '2026-06', '2026-12-31')
    const preview = computePendingSurplus(flows, '2026-12', {
      todayIso: '2026-12-15',
      ytdNet: 0,
      targetNet: 0,
      monthsRemaining: 1,
    })
    assert.equal(m.net, 2000)
    assert.equal(preview?.net, 2000)
  })
})
