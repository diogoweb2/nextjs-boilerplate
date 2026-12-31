/**
 * Planned splits — which charges a rule's "Place" catches (BUSINESS_RULES.md §22).
 * Run: `npm test`.
 */
import { test, describe } from 'node:test'
import assert from 'node:assert/strict'
import { matchesPlace, type PlaceRule } from '@/app/lib/planned-split-match'

const metro = { merchantId: 1, merchantName: 'Metro', rawDescription: 'METRO' }
const exact = (merchantId: number | null, merchantLabel: string): PlaceRule => ({
  matchMode: 'exact',
  merchantId,
  merchantLabel,
})

describe('matchesPlace — exact', () => {
  test('the picked payee matches', () => {
    assert.equal(matchesPlace(exact(1, 'Metro'), metro), true)
  })

  test('a rule pinned to another payee with the same name still matches', () => {
    // Two payees were both called "Metro" and the form pinned the rule to the
    // stray one, so the real Metro charge never matched.
    assert.equal(matchesPlace(exact(2, 'Metro'), metro), true)
  })

  test('the picked payee matches after it is renamed', () => {
    assert.equal(matchesPlace(exact(1, 'Metro'), { ...metro, merchantName: 'Metro Groceries' }), true)
  })

  test('a typed name matches regardless of case and spaces', () => {
    assert.equal(matchesPlace(exact(null, '  metro '), metro), true)
  })

  test('another payee does not match', () => {
    assert.equal(matchesPlace(exact(3, 'Metro Etobicoke'), metro), false)
  })

  test('part of the name is not enough', () => {
    assert.equal(matchesPlace(exact(null, 'Metr'), metro), false)
  })
})

describe('matchesPlace — contains', () => {
  const rule: PlaceRule = { matchMode: 'contains', merchantId: null, merchantLabel: 'Costco' }

  test('a fragment of the payee matches', () => {
    assert.equal(
      matchesPlace(rule, { merchantId: 4, merchantName: 'Costco Wholesale', rawDescription: 'X' }),
      true
    )
  })

  test('a fragment of the raw statement line matches', () => {
    assert.equal(
      matchesPlace(rule, { merchantId: 5, merchantName: 'Tires', rawDescription: 'COSTCO TIRE #12' }),
      true
    )
  })

  test('anything else does not match', () => {
    assert.equal(matchesPlace(rule, metro), false)
  })
})
