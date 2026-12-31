'use client'

import { useRef, useState, useTransition } from 'react'
import { useRouter } from 'next/navigation'
import { uploadFundReceipt } from '@/app/actions/funds'

/**
 * Funding receipts (BUSINESS_RULES.md §30): pick or snap a photo / PDF and
 * attach it to a fund item. Photos are shrunk in the browser first (longest
 * side ≤ 2000 px, JPEG) so a phone picture fits the upload limit and the
 * database stays small; PDFs and small images go as they are.
 */

const MAX_BYTES = 3.8 * 1024 * 1024

async function shrinkPhoto(file: File): Promise<File> {
  if (!file.type.startsWith('image/')) return file
  const heic = /image\/hei[cf]/.test(file.type)
  if (file.size < 900_000 && !heic) return file
  try {
    const bitmap = await createImageBitmap(file)
    const scale = Math.min(1, 2000 / Math.max(bitmap.width, bitmap.height))
    const w = Math.max(1, Math.round(bitmap.width * scale))
    const h = Math.max(1, Math.round(bitmap.height * scale))
    const canvas = document.createElement('canvas')
    canvas.width = w
    canvas.height = h
    const ctx = canvas.getContext('2d')
    if (!ctx) return file
    ctx.fillStyle = '#fff'
    ctx.fillRect(0, 0, w, h)
    ctx.drawImage(bitmap, 0, 0, w, h)
    bitmap.close()
    const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, 'image/jpeg', 0.82))
    if (!blob || blob.size >= file.size) return file
    return new File([blob], `${file.name.replace(/\.[^.]+$/, '') || 'receipt'}.jpg`, { type: 'image/jpeg' })
  } catch {
    // The browser can't decode it (HEIC outside Safari): send the original.
    return file
  }
}

export function ReceiptAttach({
  itemId,
  label = '📎 Attach receipt',
  compact = false,
  urgent = false,
}: {
  itemId: number
  label?: string
  compact?: boolean
  urgent?: boolean
}) {
  const router = useRouter()
  const input = useRef<HTMLInputElement>(null)
  const [pending, startTransition] = useTransition()
  const [error, setError] = useState<string | null>(null)

  const onPick = (files: FileList | null) => {
    if (!files || files.length === 0) return
    const list = [...files]
    setError(null)
    startTransition(async () => {
      try {
        for (const original of list) {
          const file = await shrinkPhoto(original)
          if (file.size > MAX_BYTES) {
            throw new Error(`${original.name} is over 3.8 MB — take a smaller photo or split the PDF.`)
          }
          const fd = new FormData()
          fd.set('itemId', String(itemId))
          fd.set('file', file)
          await uploadFundReceipt(fd)
        }
        router.refresh()
      } catch (e) {
        setError(e instanceof Error ? e.message : 'Upload failed — try again.')
      } finally {
        if (input.current) input.current.value = ''
      }
    })
  }

  return (
    <span className="inline-flex flex-col items-end gap-1">
      <input
        ref={input}
        type="file"
        accept="image/*,application/pdf"
        multiple
        className="hidden"
        onChange={(e) => onPick(e.target.files)}
      />
      <button
        type="button"
        disabled={pending}
        onClick={() => input.current?.click()}
        className={`whitespace-nowrap rounded-lg font-medium transition-colors disabled:opacity-50 ${
          compact ? 'px-2 py-1 text-xs' : 'px-3 py-1.5 text-sm'
        } ${
          urgent
            ? 'bg-[var(--negative)] text-white hover:opacity-90'
            : 'border border-[var(--border)] text-[var(--foreground)] hover:bg-[var(--surface-2)]'
        }`}
      >
        {pending ? 'Uploading…' : label}
      </button>
      {error && <span className="max-w-[16rem] text-right text-[11px] text-[var(--negative)]">{error}</span>}
    </span>
  )
}
