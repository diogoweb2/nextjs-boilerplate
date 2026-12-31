import { buildFundReportCsv } from '@/app/actions/funds'

/**
 * The fund's expense report as CSV (BUSINESS_RULES.md §30): every charge by
 * provider with subtotals, what it was for, its receipt files and status, then
 * the money received. Session-cookie authed via proxy.ts; empty in demo.
 */
export const dynamic = 'force-dynamic'

export async function GET(_request: Request, { params }: { params: Promise<{ id: string }> }): Promise<Response> {
  const { id } = await params
  const fundId = Number(id)
  if (!Number.isInteger(fundId) || fundId <= 0) return new Response('Not found.', { status: 404 })
  const report = await buildFundReportCsv(fundId)
  if (!report) return new Response('Not found.', { status: 404 })
  return new Response(report.csv, {
    status: 200,
    headers: {
      'Content-Type': 'text/csv; charset=utf-8',
      'Content-Disposition': `attachment; filename="${report.filename.replace(/"/g, "'")}"`,
      'Cache-Control': 'private, no-store',
    },
  })
}
