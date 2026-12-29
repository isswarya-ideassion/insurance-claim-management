import { useEffect, useId, useMemo, useRef, useState } from 'react'
import * as Popover from '@radix-ui/react-popover'
import { Check, ChevronDown } from 'lucide-react'
import { filterOptions } from '@/utils/geo.js'
import { cn } from '@/lib/utils.js'

const MAX_SHOWN = 100

/**
 * Searchable dropdown. `options` are { value, label, keywords? }. With
 * `allowCustom`, text that matches no option can be used as the value (a town
 * that is not listed). A `value` that is not in `options` (an older free-text
 * entry) is shown as it is, so existing data edits cleanly.
 */
export function Combobox({ value, onChange, options, placeholder = 'Select…', searchPlaceholder = 'Search…', allowCustom = false, disabled, loading, id, className, 'aria-label': ariaLabel, emptyText = 'No matches' }) {
  const [open, setOpen] = useState(false)
  const [query, setQuery] = useState('')
  const listId = useId()
  const inputRef = useRef(null)
  const shown = useMemo(() => filterOptions(options, query), [options, query])
  const current = options.find((o) => o.value === value)
  const typed = query.trim()
  const canUseTyped = allowCustom && typed && !options.some((o) => o.label.toLowerCase() === typed.toLowerCase() || o.value.toLowerCase() === typed.toLowerCase())

  useEffect(() => {
    if (!open) setQuery('')
  }, [open])

  function pick(v) {
    onChange(v)
    setOpen(false)
  }

  return (
    <Popover.Root open={open} onOpenChange={setOpen}>
      <Popover.Trigger asChild>
        <button
          type="button"
          id={id}
          role="combobox"
          aria-expanded={open}
          aria-controls={listId}
          aria-label={ariaLabel}
          disabled={disabled}
          className={cn('flex h-9 w-full items-center justify-between gap-2 rounded-md border border-input bg-card px-3 text-sm shadow-xs focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-60', className)}
        >
          <span className={cn('min-w-0 flex-1 truncate text-left', !value && 'text-muted-foreground')}>{current?.label ?? (value || placeholder)}</span>
          <ChevronDown className="size-4 shrink-0 opacity-60" aria-hidden="true" />
        </button>
      </Popover.Trigger>
      <Popover.Portal>
        <Popover.Content align="start" sideOffset={4} onOpenAutoFocus={(e) => (e.preventDefault(), inputRef.current?.focus())} className="z-50 w-[var(--radix-popover-trigger-width)] min-w-56 rounded-md border bg-popover p-1 shadow-lg">
          <input
            ref={inputRef}
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') {
                e.preventDefault()
                if (shown[0] && !canUseTyped) pick(shown[0].value)
                else if (canUseTyped) pick(typed)
              }
            }}
            placeholder={searchPlaceholder}
            aria-label={searchPlaceholder}
            className="mb-1 h-8 w-full rounded border border-input bg-card px-2 text-sm outline-none focus-visible:ring-2 focus-visible:ring-ring"
          />
          <ul id={listId} role="listbox" className="max-h-60 overflow-y-auto">
            {loading && <li className="px-2 py-1.5 text-sm text-muted-foreground">Loading…</li>}
            {canUseTyped && (
              <li role="option" aria-selected={false} className="cursor-pointer rounded px-2 py-1.5 text-sm hover:bg-muted" onClick={() => pick(typed)}>
                Use “{typed}”
              </li>
            )}
            {shown.slice(0, MAX_SHOWN).map((o) => (
              <li key={o.value} role="option" aria-selected={o.value === value} className="flex cursor-pointer items-center justify-between gap-2 rounded px-2 py-1.5 text-sm hover:bg-muted" onClick={() => pick(o.value)}>
                <span className="truncate">{o.label}</span>
                {o.value === value && <Check className="size-4 shrink-0" aria-hidden="true" />}
              </li>
            ))}
            {!loading && shown.length === 0 && !canUseTyped && <li className="px-2 py-1.5 text-sm text-muted-foreground">{emptyText}</li>}
            {shown.length > MAX_SHOWN && <li className="px-2 py-1.5 text-xs text-muted-foreground">Keep typing to narrow {shown.length} results</li>}
          </ul>
        </Popover.Content>
      </Popover.Portal>
    </Popover.Root>
  )
}
