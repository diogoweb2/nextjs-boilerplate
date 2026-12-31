import type { NextRequest } from 'next/server'
import { eq } from 'drizzle-orm'
import { db } from '@/db'
import { fundReceipts } from '@/db/schema'
import { isDemoSession } from '@/app/lib/demo'

/**
 * Serves one funding receipt (BUSINESS_RULES.md §30) from the database. Not
 * whitelisted in proxy.ts, so it needs the normal session cookie; demo
 * sessions never see real receipts. ?download=1 saves instead of opening.
 */
export const dynamic = 'force-dynamic'

export async function GET(request: NextRequest, { params }: { params: Promise<{ id: string }> }): Promise<Response> {
  if (await isDemoSession()) return new Response('Not found.', { status: 404 })
  const { id } = await params
  const receiptId = Number(id)
  if (!Number.isInteger(receiptId) || receiptId <= 0) return new Response('Not found.', { status: 404 })
  const [row] = await db
    .select({ filename: fundReceipts.filename, mimeType: fundReceipts.mimeType, data: fundReceipts.dataBase64 })
    .from(fundReceipts)
    .where(eq(fundReceipts.id, receiptId))
    .limit(1)
  if (!row) return new Response('Not found.', { status: 404 })

  const download = request.nextUrl.searchParams.get('download') === '1'
  const bytes = Buffer.from(row.data, 'base64')
  const ascii = row.filename.replace(/[^\x20-\x7e]+/g, '_').replace(/"/g, "'")
  return new Response(new Uint8Array(bytes), {
    status: 200,
    headers: {
      'Content-Type': row.mimeType,
      'Content-Length': String(bytes.length),
      'Content-Disposition': `${download ? 'attachment' : 'inline'}; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(row.filename)}`,
      'Cache-Control': 'private, no-store',
      'X-Content-Type-Options': 'nosniff',
    },
  })
}
