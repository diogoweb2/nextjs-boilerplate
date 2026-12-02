import { AppShell } from '@/app/components/AppShell'
import { PaymentPlansView } from '@/app/components/PaymentPlansView'
import { loadPaymentPlans, loadPlanNotices } from '@/app/actions/payment-plans'
import { runPaymentPlanSweep } from '@/app/lib/payment-plans-store'
import { isDemoSession } from '@/app/lib/demo'

export const dynamic = 'force-dynamic'

/** Payment plans (BUSINESS_RULES.md §29) — every plan with what's still to count. */
export default async function PaymentPlansPage() {
  // Fold in anything that changed outside a plan action (a charge added to a
  // linked project by the camping sync, a refund, an undone import) before
  // showing numbers. Cheap no-op without plans; never throws.
  if (!(await isDemoSession())) await runPaymentPlanSweep()
  const [{ plans, curMonth }, notices] = await Promise.all([loadPaymentPlans(), loadPlanNotices()])
  return (
    <AppShell>
      <PaymentPlansView plans={plans} curMonth={curMonth} notices={notices} />
    </AppShell>
  )
}
