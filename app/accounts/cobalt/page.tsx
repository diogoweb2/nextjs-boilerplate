import { CobaltAnalysis } from '@/app/components/CobaltAnalysis'
import {
  computeCobaltPoints,
  computeRogersSpend,
  computeRogersCardSpend,
  computePhoneSwitchSpendBasis,
  computeRogersSpendByPerson,
  computeSpendMatrix,
} from '@/app/lib/amex-cobalt'
import { loadRawFlows } from '@/app/lib/analytics'
import { loadCardRewardContext } from '@/app/actions/amex-cobalt'
import { getPersonNames } from '@/app/lib/cardholders'
import { isDemoSession } from '@/app/lib/demo'

export const dynamic = 'force-dynamic'

export default async function AccountsCobaltPage() {
  const demo = await isDemoSession()
  const [allFlows, ctx] = demo
    ? [(await import('@/app/lib/demo-data')).demoAllFlows(), await loadCardRewardContext()]
    : // Card rewards model what the cards were really charged — the raw rows, not
      // the payment-plan budget view (a trip on a plan still earned its points).
      await Promise.all([loadRawFlows(), loadCardRewardContext()])

  const points = computeCobaltPoints(allFlows, ctx)
  // The tier chart reads the real card; the showdown below keeps the
  // all-card hypothetical, so the two sides stay like-for-like.
  const pointsOnCard = computeCobaltPoints(allFlows, ctx, { onlyOnCard: true })
  const rogersSpend = computeRogersSpend(allFlows, ctx)
  // Spend genuinely on the Mastercard, for the real-card half of §-tiers.
  const rogersCardSpend = computeRogersCardSpend(allFlows, ctx)
  const switchBasis = computePhoneSwitchSpendBasis(allFlows, ctx)

  // Names come from .env.local (never the DB or this public repo) and are
  // resolved server-side, so only the display strings cross to the client.
  const { selfName, partnerName } = getPersonNames()
  const twoCards = {
    byPerson: computeRogersSpendByPerson(allFlows, ctx),
    matrix: computeSpendMatrix(allFlows, ctx),
    selfName,
    partnerName,
  }

  return (
    <CobaltAnalysis
      points={points}
      pointsOnCard={pointsOnCard}
      rogersSpend={rogersSpend}
      rogersCardSpend={rogersCardSpend}
      switchBasis={switchBasis}
      twoCards={twoCards}
    />
  )
}
