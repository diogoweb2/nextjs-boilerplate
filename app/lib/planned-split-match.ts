/**
 * Does a planned split's "Place" catch an imported charge? (BUSINESS_RULES.md §22)
 *
 * Kept apart from `app/lib/planned-splits.ts`, which imports the database, so the
 * rule can be unit-tested (`planned-split-match.test.ts`).
 */

export type PlaceRule = {
  matchMode: 'exact' | 'contains'
  /** The payee picked in the form; null when the name was typed. */
  merchantId: number | null
  merchantLabel: string
}

export type PlaceCharge = {
  merchantId: number
  merchantName: string
  rawDescription: string | null
}

export function matchesPlace(rule: PlaceRule, charge: PlaceCharge): boolean {
  const wanted = rule.merchantLabel.trim().toLowerCase()
  if (rule.matchMode === 'contains') {
    // The posted name is unknown ahead of time ("COSTCO TIRE #12"), so a
    // fragment matches either the tidied payee or the raw statement line.
    return (
      charge.merchantName.toLowerCase().includes(wanted) ||
      (charge.rawDescription ?? '').toLowerCase().includes(wanted)
    )
  }
  // The form lists payees by name only, and two payees can share a name. The
  // form pins the rule to one of them, so the picked payee OR any payee with
  // that name counts: a rule pinned to a stray second "Metro" never fired.
  return (
    (rule.merchantId != null && charge.merchantId === rule.merchantId) ||
    charge.merchantName.trim().toLowerCase() === wanted
  )
}
