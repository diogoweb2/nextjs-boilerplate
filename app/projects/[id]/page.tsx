import { notFound } from 'next/navigation'
import { asc, eq } from 'drizzle-orm'
import { db } from '@/db'
import { paymentPlans } from '@/db/schema'
import { isDemoSession } from '@/app/lib/demo'
import { AppShell } from '@/app/components/AppShell'
import { ProjectDetailView } from '@/app/components/ProjectDetail'
import {
  loadProjectDetail,
  loadProjectCandidates,
  loadAutoFillReviews,
} from '@/app/actions/projects'
import { getPersonNames } from '@/app/lib/cardholders'

export const dynamic = 'force-dynamic'

export default async function ProjectDetailPage({
  params,
}: {
  params: Promise<{ id: string }>
}) {
  const { id } = await params
  const projectId = Number(id)
  if (!Number.isInteger(projectId)) notFound()

  const demo = await isDemoSession()
  const [detail, candidates, autoFillReviews, { selfName, partnerName }, linkedPlans] = await Promise.all([
    loadProjectDetail(projectId),
    loadProjectCandidates(projectId),
    loadAutoFillReviews(projectId),
    Promise.resolve(getPersonNames()),
    // Payment plans linked to this project (§29): new members join them
    // automatically, and the header links to the plan instead of offering one.
    demo
      ? import('@/app/lib/demo-data').then((d) =>
          d
            .demoPaymentPlans()
            .plans.filter((p) => p.projectId === projectId)
            .map((p) => ({ id: p.id, name: p.name, emoji: p.emoji }))
        )
      : db
          .select({ id: paymentPlans.id, name: paymentPlans.name, emoji: paymentPlans.emoji })
          .from(paymentPlans)
          .where(eq(paymentPlans.projectId, projectId))
          .orderBy(asc(paymentPlans.id)),
  ])
  if (!detail) notFound()

  return (
    <AppShell>
      <ProjectDetailView
        detail={detail}
        candidates={candidates}
        autoFillReviews={autoFillReviews}
        selfName={selfName}
        partnerName={partnerName}
        linkedPlans={linkedPlans}
      />
    </AppShell>
  )
}
