import {
  type EnrichedTxn,
  anchorMonth,
  periodWindow,
  addMonths,
  monthKey,
  isExcludedFromBiggest,
} from '@/app/lib/analytics'
import { formatCurrency } from '@/app/lib/format'
import {
  buildSubscriptionWatch,
  type AlertDismissal,
  type PriceAlert,
} from '@/app/lib/subscription-watch'

export type InsightTone = 'good' | 'warn' | 'up' | 'down' | 'neutral'
export type InsightCard = { title: string; detail: string; tone: InsightTone; href?: string }

export type Insights = {
  cards: InsightCard[]
  newMerchants: { name: string; amount: number }[]
  movers: { name: string; color: string; current: number; previous: number; delta: number }[]
  subscriptions: { name: string; amount: number; chargedThisPeriod: boolean }[]
  outliers: { merchant: string; amount: number; date: string; typical: number }[]
  /** Stable-price subscriptions whose latest charge changed (watchdog, §12). */
  priceAlerts: PriceAlert[]
}

function sum(nums: number[]): number {
  return nums.reduce((a, b) => a + b, 0)
}

export function buildInsights(
  all: EnrichedTxn[],
  months: number,
  excludeSpecial: boolean,
  exactMonth?: string | null,
  alertDismissals: AlertDismissal[] = []
): Insights {
  const anchor = anchorMonth(all)
  if (!anchor) {
    return { cards: [], newMerchants: [], movers: [], subscriptions: [], outliers: [], priceAlerts: [] }
  }
  const data = excludeSpecial ? all.filter((t) => !t.isSpecial) : all

  let start: string, end: string
  if (exactMonth) {
    start = exactMonth
    end = exactMonth
  } else {
    ;({ start, end } = periodWindow(anchor, months))
  }
  const inCur = (t: EnrichedTxn) => monthKey(t.txnDate) >= start && monthKey(t.txnDate) <= end

  const prevEnd = addMonths(start, -1)
  const prevStart = exactMonth ? prevEnd : addMonths(prevEnd, -(months - 1))
  const inPrev = (t: EnrichedTxn) =>
    monthKey(t.txnDate) >= prevStart && monthKey(t.txnDate) <= prevEnd

  const cur = data.filter((t) => inCur(t) && t.amount > 0)
  const prev = data.filter((t) => inPrev(t) && t.amount > 0)
  const beforeCur = data.filter((t) => monthKey(t.txnDate) < start)

  const curTotal = sum(cur.map((t) => t.amount))
  const prevTotal = sum(prev.map((t) => t.amount))

  const cards: InsightCard[] = []

  // 1. Price-creep watchdog: a subscription whose stable price just changed.
  // Computed on full history (not the period window) so the alert doesn't
  // vanish when the user flips ranges; it clears once the next charge confirms
  // the new price. First card — it's the most actionable warning here.
  const priceAlerts = buildSubscriptionWatch(data, alertDismissals).alerts
  if (priceAlerts[0]) {
    const a = priceAlerts[0]
    const up = a.delta > 0
    const rest = priceAlerts.length > 1 ? ` +${priceAlerts.length - 1} more change${priceAlerts.length > 2 ? 's' : ''}.` : ''
    cards.push({
      title: `${a.name} price ${up ? 'increase' : 'drop'}`,
      detail: `Charged ${formatCurrency(a.current)}, was ${formatCurrency(a.previous)} (${a.pctDelta > 0 ? '+' : ''}${a.pctDelta}%) — ${up ? '+' : '−'}${formatCurrency(Math.abs(a.annualizedDelta))}/yr.${rest}`,
      tone: up ? 'warn' : 'good',
      href: '/reports/subscriptions',
    })
  }

  const txnHref = (extra = '') =>
    `/transactions${start ? `?month=${start}${extra}` : extra ? `?${extra.slice(1)}` : ''}`

  // Overall spending direction now lives as subtext on the Total-spend KPI tile
  // (see the dashboard), so it's intentionally omitted from the insight cards.

  // 2. Top spending theme (category).
  const catTotals = new Map<string, { color: string; amount: number }>()
  for (const t of cur) {
    const e = catTotals.get(t.categoryName) ?? { color: t.categoryColor, amount: 0 }
    e.amount += t.amount
    catTotals.set(t.categoryName, e)
  }
  const topCat = [...catTotals.entries()].sort((a, b) => b[1].amount - a[1].amount)[0]
  if (topCat && curTotal > 0) {
    cards.push({
      title: `${topCat[0]} led your spending`,
      detail: `${formatCurrency(topCat[1].amount)} (${Math.round((topCat[1].amount / curTotal) * 100)}% of total) went to ${topCat[0]}.`,
      tone: 'neutral',
      href: txnHref(`&category=${encodeURIComponent(topCat[0])}`),
    })
  }

  // 3. Category movers (biggest change vs previous period).
  const prevCat = new Map<string, number>()
  for (const t of prev) prevCat.set(t.categoryName, (prevCat.get(t.categoryName) ?? 0) + t.amount)
  const moverNames = new Set([...catTotals.keys(), ...prevCat.keys()])
  const movers = [...moverNames]
    .map((name) => {
      const current = catTotals.get(name)?.amount ?? 0
      const previous = prevCat.get(name) ?? 0
      const color = catTotals.get(name)?.color ?? '#94a3b8'
      return { name, color, current, previous, delta: current - previous }
    })
    .filter((m) => Math.abs(m.delta) > 1)
    .sort((a, b) => Math.abs(b.delta) - Math.abs(a.delta))
    .slice(0, 6)

  if (prevTotal > 0 && movers[0] && Math.abs(movers[0].delta) > 20) {
    const m = movers[0]
    cards.push({
      title: `Biggest change: ${m.name}`,
      detail:
        m.delta > 0
          ? `Up ${formatCurrency(m.delta)} vs the previous period.`
          : `Down ${formatCurrency(Math.abs(m.delta))} vs the previous period.`,
      tone: m.delta > 0 ? 'up' : 'good',
      href: txnHref(`&category=${encodeURIComponent(m.name)}`),
    })
  }

  // 4. New merchants (first ever seen in this period).
  const seenBefore = new Set(beforeCur.map((t) => t.merchantName))
  const newMerchMap = new Map<string, number>()
  for (const t of cur) {
    // A payment-plan instalment's virtual payee is never a "new merchant", and
    // neither is a provider a fund pays for in full (§30) — $0 in the budget.
    if (t.plan) continue
    if (t.fund && t.amount === 0) continue
    if (!seenBefore.has(t.merchantName)) {
      newMerchMap.set(t.merchantName, (newMerchMap.get(t.merchantName) ?? 0) + t.amount)
    }
  }
  const newMerchants = [...newMerchMap.entries()]
    .map(([name, amount]) => ({ name, amount }))
    .sort((a, b) => b.amount - a.amount)
  if (newMerchants.length > 0) {
    cards.push({
      title: `${newMerchants.length} new merchant${newMerchants.length > 1 ? 's' : ''}`,
      detail: `First-time spending at ${newMerchants
        .slice(0, 3)
        .map((m) => m.name)
        .join(', ')}${newMerchants.length > 3 ? '…' : ''}.`,
      tone: 'neutral',
      href: txnHref(),
    })
  }

  // 5. Concentration. Exclude fixed bills (mortgage, property tax, dental) so the
  // headline reflects discretionary merchants, not unavoidable monthly charges.
  const merchTotals = new Map<string, number>()
  for (const t of cur) {
    if (isExcludedFromBiggest(t)) continue
    merchTotals.set(t.merchantName, (merchTotals.get(t.merchantName) ?? 0) + t.amount)
  }
  const topMerch = [...merchTotals.entries()].sort((a, b) => b[1] - a[1]).slice(0, 3)
  // Share of REAL purchases: a payment-plan instalment isn't a merchant, so it
  // can't be in the numerator and mustn't dilute the denominator either.
  const realTotal = sum(cur.filter((t) => !t.plan).map((t) => t.amount))
  const topShare = realTotal > 0 ? sum(topMerch.map((m) => m[1])) / realTotal : 0
  if (topShare >= 0.4 && topMerch.length > 0) {
    cards.push({
      title: `Top 3 merchants = ${Math.round(topShare * 100)}% of spend`,
      detail: `${topMerch
        .map(([name, amount]) => `${name} (${formatCurrency(amount)})`)
        .join(', ')} dominate your spending this period.`,
      tone: 'warn',
      href: txnHref(),
    })
  }

  // 6. Outliers: a purchase much larger than that merchant's usual amount.
  const merchHistory = new Map<string, number[]>()
  for (const t of data.filter((t) => t.amount > 0 && !t.plan)) {
    const arr = merchHistory.get(t.merchantName) ?? []
    arr.push(t.amount)
    merchHistory.set(t.merchantName, arr)
  }
  const outliers = cur
    .filter((t) => !t.plan)
    .map((t) => {
      const hist = merchHistory.get(t.merchantName) ?? []
      const others = hist.length > 1 ? hist : []
      const typical = others.length ? sum(others) / others.length : 0
      return { merchant: t.merchantName, amount: t.amount, date: t.txnDate, typical }
    })
    .filter((o) => o.typical > 0 && o.amount >= o.typical * 2 && o.amount >= 80)
    .sort((a, b) => b.amount - a.amount)
    .slice(0, 6)
  if (outliers[0]) {
    cards.push({
      title: 'Unusual purchase spotted',
      detail: `${formatCurrency(outliers[0].amount)} at ${outliers[0].merchant} is well above its usual ${formatCurrency(outliers[0].typical)}.`,
      tone: 'warn',
      href: txnHref(),
    })
  }

  // 7. Subscriptions: recurring merchants seen historically, charged or not this period.
  const recurringNames = new Set(data.filter((t) => t.isRecurring).map((t) => t.merchantName))
  const subscriptions = [...recurringNames]
    .map((name) => {
      const curForName = cur.filter((t) => t.merchantName === name)
      const amount = sum(curForName.map((t) => t.amount))
      return { name, amount, chargedThisPeriod: curForName.length > 0 }
    })
    .sort((a, b) => b.amount - a.amount)

  // Yearly-billed subscriptions are expected to be absent ~11 months of the
  // year, so they never belong in the "didn't appear" nag.
  const annualNames = new Set(
    data.filter((t) => t.isRecurring && t.recurringAnnual).map((t) => t.merchantName)
  )
  const notCharged = subscriptions.filter((s) => !s.chargedThisPeriod && !annualNames.has(s.name))
  if (notCharged.length > 0 && months <= 3) {
    cards.push({
      title: 'Subscription check',
      detail: `${notCharged
        .slice(0, 3)
        .map((s) => s.name)
        .join(', ')} didn't appear this period — confirm they're still active or were cancelled.`,
      tone: 'neutral',
      href: '/budget/bills',
    })
  }

  return {
    cards: cards.slice(0, 6),
    newMerchants: newMerchants.slice(0, 8),
    movers,
    subscriptions,
    outliers,
    priceAlerts,
  }
}
