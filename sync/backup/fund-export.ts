/**
 * Funding records → Google Drive (BUSINESS_RULES.md §30). Run by backup.sh
 * after the database dump, or by hand:
 *
 *   npx dotenv -e .env.local -- tsx sync/backup/fund-export.ts            # export + upload
 *   npx dotenv -e .env.local -- tsx sync/backup/fund-export.ts --dry-run  # write files only
 *
 * The dump already holds every receipt, but a dump needs Postgres to read. This
 * writes each fund as plain files anyone can open years later, for an audit:
 *
 *   <remote>/Funding/<fund name> <start date>/
 *     expense-report.csv            every charge by provider + subtotals, money received
 *     about.txt                     the fund's terms and the keep-until date
 *     receipts/<year>/<date> <provider> $<amount> (item N, receipt M).<ext>
 *
 * `rclone copy` only adds and updates: nothing in Drive is ever deleted or
 * pruned (a receipt deleted in the app stays in Drive). File times are set to
 * the upload time so unchanged receipts aren't uploaded again. On success every
 * exported receipt is stamped `backed_up_at`, which the dashboard card shows.
 */
import { execFileSync } from 'node:child_process'
import { mkdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { inArray } from 'drizzle-orm'
import { db } from '../../db'
import { fundReceipts } from '../../db/schema'
import { loadFundLedger } from '../../app/lib/funds-store'
import { addYearsIso, defaultSpendBy, expenseReportCsv, receiptFileName, summarizeFund } from '../../app/lib/funds'
import { torontoTodayIso } from '../../app/lib/anchor'

const DRY = process.argv.includes('--dry-run')
const RCLONE = process.env.RCLONE || '/opt/homebrew/bin/rclone'
const REMOTE = `${process.env.BACKUP_REMOTE || 'gdrive:BudgetBackups'}/Funding`
const OUT = join(homedir(), 'Library/Application Support/budget-sync/tmp/funding-export')

const safe = (s: string) => s.replace(/[^A-Za-z0-9 &._-]+/g, ' ').replace(/\s+/g, ' ').trim() || 'fund'

async function main(): Promise<void> {
  const ledger = await loadFundLedger()
  if (ledger.funds.length === 0) {
    console.log('[funding] no funds — nothing to export')
    return
  }
  rmSync(OUT, { recursive: true, force: true })
  mkdirSync(OUT, { recursive: true })
  const today = torontoTodayIso()
  const exported: number[] = []

  for (const fund of ledger.funds) {
    const dir = join(OUT, `${safe(fund.name)} ${fund.startDate}`)
    mkdirSync(join(dir, 'receipts'), { recursive: true })
    const items = ledger.items.filter((i) => i.fundId === fund.id)
    const itemById = new Map(items.map((i) => [i.id, i]))
    const receipts = items.length
      ? await db
          .select()
          .from(fundReceipts)
          .where(inArray(fundReceipts.itemId, items.map((i) => i.id)))
      : []

    const names = new Map<number, string[]>()
    for (const r of receipts) {
      const item = itemById.get(r.itemId)
      if (!item) continue
      const name = receiptFileName(item, { id: r.id, filename: r.filename })
      const yearDir = join(dir, 'receipts', item.txnDate.slice(0, 4))
      mkdirSync(yearDir, { recursive: true })
      const path = join(yearDir, name)
      writeFileSync(path, Buffer.from(r.dataBase64, 'base64'))
      utimesSync(path, r.uploadedAt, r.uploadedAt)
      names.set(r.itemId, [...(names.get(r.itemId) ?? []), name])
      exported.push(r.id)
    }

    writeFileSync(join(dir, 'expense-report.csv'), expenseReportCsv(fund, ledger.items, names))
    const s = summarizeFund(fund, ledger.items, today)
    const end = fund.spendBy ?? defaultSpendBy(fund.startDate)
    writeFileSync(
      join(dir, 'about.txt'),
      [
        `${fund.name}`,
        ``,
        `Spending window: ${fund.startDate} to ${end}`,
        `Approved total: ${fund.approvedTotal != null ? `$${fund.approvedTotal.toFixed(2)}` : '(not set)'}`,
        `Received so far: $${s.received.toFixed(2)}`,
        `Paid by the fund: $${s.spent.toFixed(2)}`,
        `Left to spend: $${s.leftToSpend.toFixed(2)}`,
        `Receipts: ${receipts.length} (${s.missingReceipts.length} charge(s) still missing one)`,
        `Keep these records until: ${addYearsIso(end, fund.retentionYears)}`,
        ``,
        `Exported ${new Date().toISOString()} by the family budget app's weekly backup.`,
        ``,
      ].join('\n')
    )
    console.log(`[funding] ${fund.name}: ${receipts.length} receipt(s), ${items.length} item(s)`)
  }

  if (DRY) {
    console.log(`[funding] dry run — files in ${OUT}`)
    return
  }
  console.log(`[funding] uploading to ${REMOTE} (add/update only, never deletes)...`)
  execFileSync(RCLONE, ['copy', OUT, REMOTE, '--checksum'], { stdio: 'inherit' })
  if (exported.length) {
    await db.update(fundReceipts).set({ backedUpAt: new Date() }).where(inArray(fundReceipts.id, exported))
  }
  rmSync(OUT, { recursive: true, force: true })
  console.log(`[funding] done — ${exported.length} receipt(s) in Drive`)
}

main().catch((err) => {
  console.error('[funding] export failed:', err instanceof Error ? err.message : err)
  process.exit(1)
})
