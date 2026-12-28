import { useState } from 'react'
import { Ban, CheckCircle2, FileX2 } from 'lucide-react'
import { humanize } from '@shared/constants.js'
import { beaconDocumentCopy, relevanceReasonOf } from '@shared/beaconCopy.js'
import { documentsService } from '@/services/documentsService.js'
import { useAction } from '@/hooks/useApi.js'
import { useAuth } from '@/context/AuthContext.js'
import { Badge } from '@/components/ui/badge.js'
import { Button } from '@/components/ui/button.js'
import { cn } from '@/lib/utils.js'

/** True when a Beacon result marks the file as unrelated to the claim. */
export const isIrrelevant = (x) => x?.relevance === 'IRRELEVANT' || x?.status === 'IRRELEVANT'

const normalizeName = (name) => String(name ?? '').trim().toLowerCase().replace(/\s+/g, ' ')

/**
 * Groups unrelated-file alerts so the same file attached to several document
 * slots shows one notice. Keyed by the file's sha256, or, for alerts without
 * one, by normalised file name plus Beacon's evidence message. Order follows
 * the first appearance of each file.
 */
export function groupIrrelevantAlerts(alerts = []) {
  const groups = new Map()
  for (const a of alerts) {
    const key = a.sha256 || `${normalizeName(a.fileName)}|${a.evidence?.[0] ?? a.relevanceDetail ?? ''}`
    let g = groups.get(key)
    if (!g) {
      g = { key, fileName: a.fileName, documentIds: [], docTypes: [], docTypeById: {}, reason: null, detail: a.relevanceDetail ?? null, notes: [] }
      groups.set(key, g)
    }
    if (a.documentId && !g.documentIds.includes(a.documentId)) g.documentIds.push(a.documentId)
    if (a.documentId && a.docType) g.docTypeById[a.documentId] = a.docType
    if (!g.reason) g.reason = a.relevanceReason ?? null
    const slot = a.docType ? humanize(a.docType) : null
    if (slot && !g.docTypes.includes(slot)) g.docTypes.push(slot)
    if (!g.detail && a.relevanceDetail) g.detail = a.relevanceDetail
    for (const n of (a.evidence || []).filter((e) => e.startsWith('Also noted'))) if (!g.notes.includes(n)) g.notes.push(n)
  }
  for (const g of groups.values()) g.reason = relevanceReasonOf({ reason: g.reason, detail: g.detail })
  return [...groups.values()]
}

/** "image _1_.png (Repair Estimate, Proof Of Loss)" */
export const groupLabel = (g) => (g.docTypes.length ? `${g.fileName} (${g.docTypes.join(', ')})` : g.fileName)

/**
 * Beacon found nothing in this file that fits the document type it was filed
 * as. The wording names that type (shared/beaconCopy.js) and says whether the
 * file was unreadable or its text simply does not match. Not a fraud
 * alert: the reviewer either keeps the file or rejects it in one click (the
 * normal document rejection: claimant notified, reason recorded, audited).
 *
 * `documentStatus` is the document's review status when the caller knows it;
 * without it the button is shown and the server decides. `documentIds` covers
 * the same file filed in several slots: one notice, one click rejects each copy,
 * each with the reason for its own type (`docTypeById`, falling back to `docType`).
 * `reason` is a RELEVANCE_REASONS value; without it, it is read from `detail`.
 */
export function UnnecessaryDocumentNotice({ documentId, documentIds, docType, docTypeById = {}, reason, fileName, detail, notes = [], documentStatus, onRejected, className }) {
  const ids = documentIds?.length ? documentIds : [documentId].filter(Boolean)
  const why = relevanceReasonOf({ reason, detail })
  const typeOf = (id) => docTypeById[id] ?? docType
  const types = [...new Set((ids.length ? ids.map(typeOf) : [docType]).filter(Boolean))]
  const copies = (types.length ? types : [undefined]).map((t) => beaconDocumentCopy({ docType: t, reason: why }))
  const copy = copies[0]
  const { can } = useAuth()
  const action = useAction({ lock: true })
  const [rejectedNow, setRejectedNow] = useState(false)
  const rejected = rejectedNow || documentStatus === 'REJECTED'
  const reviewable = !documentStatus || documentStatus === 'PENDING_REVIEW'

  async function reject() {
    const result = await action.run(
      async () => {
        let last
        // One after another: each rejection may move the claim's status, so they must not race.
        for (const id of ids) {
          last = await documentsService.review(id, {
            decision: 'REJECT',
            ...(({ rejectionReason, comment }) => ({ rejectionReason, comment }))(beaconDocumentCopy({ docType: typeOf(id), reason: why })),
            beaconFlag: 'IRRELEVANT_DOCUMENT',
          })
        }
        return last
      },
      { success: ids.length > 1 ? `${ids.length} copies rejected — the claimant has been asked for the right documents` : 'Document rejected — the claimant has been asked for the right document' },
    )
    if (result) {
      setRejectedNow(true)
      onRejected?.(result)
    }
  }

  return (
    <section role="status" aria-label="Unnecessary or non-claim document" className={cn('rounded-xl border border-amber-300 bg-amber-50 p-4', className)}>
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="flex min-w-0 items-start gap-2">
          <FileX2 className="mt-0.5 size-5 shrink-0 text-amber-700" aria-hidden="true" />
          <div className="min-w-0">
            <h3 className="text-sm font-semibold text-amber-950">{copy.title}</h3>
            {copies.map((c, i) => (
              <p key={i} className="text-sm text-amber-950/80">
                {i === 0 && fileName ? <span className="break-all font-medium">{fileName}: </span> : null}
                {c.message}
              </p>
            ))}
            <p className="mt-1 text-xs text-amber-950/70">{copy.detail}</p>
            {notes.length > 0 && (
              <ul className="mt-1 space-y-0.5 text-xs text-amber-950/70">
                {notes.map((n, i) => (
                  <li key={i}>{n}</li>
                ))}
              </ul>
            )}
          </div>
        </div>
        {rejected ? (
          <Badge tone="neutral">
            <CheckCircle2 className="size-3" aria-hidden="true" /> Document rejected
          </Badge>
        ) : !reviewable ? (
          <Badge tone="neutral">Already {humanize(documentStatus).toLowerCase()}</Badge>
        ) : (
          can('documents.review') && (
            <Button size="sm" variant="outline" className="border-amber-400 bg-white" loading={action.pending} onClick={reject}>
              <Ban /> {ids.length > 1 ? `Reject ${ids.length} Documents` : 'Reject Document'}
            </Button>
          )
        )}
      </div>
      <p className="mt-2 text-xs text-muted-foreground">An indicator from Beacon's local check, not a decision. If the file is genuine, keep it and review it as usual.</p>
    </section>
  )
}
