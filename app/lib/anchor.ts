/**
 * The "current month" anchor (BUSINESS_RULES §5), kept free of DB imports so the
 * pure libs (budget, custom-reports — some bundled into client components) can
 * share one implementation.
 *
 * Data anchor = latest month with an imported row. Synthetic goal rows are dated
 * by owner action, not by a statement, so they never advance it (falling back to
 * them only if that's all there is).
 *
 * Manual month close: on days 1–3 of a month, before any new-month row has been
 * imported, the owner can close the previous month by hand (dashboard button).
 * That's stored as `budget_settings.closed_month`; `loadAllFlows` refreshes the
 * floor below on every load, so the anchor becomes the month after the closed
 * one. It only ever moves the anchor forward — once real new-month data lands
 * the floor is equal to (or behind) the data anchor and changes nothing.
 */
import type { EnrichedTxn } from '@/app/lib/analytics'

let manualAnchorFloor: string | null = null

/** Set from the stored closed month (YYYY-MM) — the anchor floor is the month after. */
export function setManualCloseFloor(closedMonth: string | null): void {
  manualAnchorFloor = closedMonth ? monthAfter(closedMonth) : null
}

export function monthAfter(ym: string): string {
  const [y, m] = ym.split('-').map(Number)
  return m === 12 ? `${y + 1}-01` : `${y}-${String(m + 1).padStart(2, '0')}`
}

export function monthBefore(ym: string): string {
  const [y, m] = ym.split('-').map(Number)
  return m === 1 ? `${y - 1}-12` : `${y}-${String(m - 1).padStart(2, '0')}`
}

/** Latest month with imported data, ignoring any manual close. */
export function dataAnchorMonth(txns: EnrichedTxn[]): string | null {
  const real = txns.filter((t) => !t.synthetic)
  const pool = real.length > 0 ? real : txns
  if (pool.length === 0) return null
  return pool.reduce((max, t) => (t.txnDate > max ? t.txnDate : max), pool[0].txnDate).slice(0, 7)
}

/** The current-month anchor: the data anchor, moved forward by a manual close. */
export function anchorMonth(txns: EnrichedTxn[]): string | null {
  const data = dataAnchorMonth(txns)
  if (!data) return null
  return manualAnchorFloor && manualAnchorFloor > data ? manualAnchorFloor : data
}

/** Toronto-local today as YYYY-MM-DD (the household's calendar, not the server's UTC). */
export function torontoTodayIso(now: Date = new Date()): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/Toronto',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(now)
}

/** Manual close is offered only on days 1–3 of the month. */
export const MANUAL_CLOSE_LAST_DAY = 3

/**
 * The month the dashboard should offer to close by hand, or null. Offered on
 * days 1–3 when the data still ends in last month (no current-month row yet)
 * and it hasn't already been closed.
 */
export function manualCloseOffer(
  dataAnchor: string | null,
  todayIso: string,
  closedMonth: string | null
): string | null {
  if (!dataAnchor) return null
  if (Number(todayIso.slice(8, 10)) > MANUAL_CLOSE_LAST_DAY) return null
  const prev = monthBefore(todayIso.slice(0, 7))
  if (dataAnchor !== prev) return null
  if (closedMonth && closedMonth >= prev) return null
  return prev
}
