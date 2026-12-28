import { Loader2, X } from 'lucide-react'
import { cn } from '@/lib/utils.js'

/** The "×" on a document row: cancels an upload in progress or removes an uploaded file. */
export function RemoveFileButton({ label, onClick, busy = false, className }) {
  return (
    <button
      type="button"
      aria-label={label}
      title={label}
      onClick={onClick}
      disabled={busy}
      aria-busy={busy || undefined}
      className={cn(
        'inline-flex size-8 shrink-0 items-center justify-center rounded-[8px] text-[#667085] transition-colors',
        'hover:bg-[#FEF3F2] hover:text-[#DC2626]',
        'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#2457D6] focus-visible:ring-offset-1',
        'disabled:cursor-not-allowed disabled:opacity-60 disabled:hover:bg-transparent disabled:hover:text-[#667085]',
        className,
      )}
    >
      {busy ? <Loader2 className="size-4 animate-spin" aria-hidden="true" /> : <X className="size-4" aria-hidden="true" />}
    </button>
  )
}
