import { notFound } from 'next/navigation'
import { asc, eq } from 'drizzle-orm'
import { db } from '@/db'
import { categories } from '@/db/schema'
import { AppShell } from '@/app/components/AppShell'
import { PaymentPlanDetailView } from '@/app/components/PaymentPlanDetail'
import { loadPaymentPlanDetail } from '@/app/actions/payment-plans'
import { runPaymentPlanSweep } from '@/app/lib/payment-plans-store'
import { isDemoSession } from '@/app/lib/demo'

export const dynamic = 'force-dynamic'

export default async function PaymentPlanPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params
  const planId = Number(id)
  if (!Number.isInteger(planId) || planId <= 0) notFound()
  const demo = await isDemoSession()
  if (!demo) await runPaymentPlanSweep()
  const [detail, cats] = await Promise.all([
    loadPaymentPlanDetail(planId),
    demo
      ? import('@/app/lib/demo-data').then((d) =>
          d.demoCategoryRows().filter((c) => c.kind === 'expense').map((c) => ({ id: c.id, name: c.name, color: c.color }))
        )
      : db
          .select({ id: categories.id, name: categories.name, color: categories.color })
          .from(categories)
          .where(eq(categories.kind, 'expense'))
          .orderBy(asc(categories.name)),
  ])
  if (!detail) notFound()
  return (
    <AppShell>
      <PaymentPlanDetailView detail={detail} categories={cats} />
    </AppShell>
  )
}
