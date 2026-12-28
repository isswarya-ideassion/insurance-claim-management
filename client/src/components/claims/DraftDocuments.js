import { useCallback, useEffect, useRef, useState } from 'react'
import { AlertTriangle, Loader2 } from 'lucide-react'
import { toast } from 'sonner'
import { humanize } from '@shared/constants.js'
import { documentsService } from '@/services/documentsService.js'
import { StatusBadge } from '@/components/common/StatusBadge.js'
import { formatFileSize } from '@/utils/format.js'
import { RemoveFileButton } from '@/components/documents/RemoveFileButton.js'

const LATE_COPY_CHECK_MS = 1500

/**
 * Uploads for a draft claim, run from the wizard's document list so each one
 * can be cancelled (AbortController) and each uploaded file removed again.
 * `documents` stays the single source the required-document check reads, so
 * removing a file updates the wizard's "Continue" state immediately.
 */
export function useDraftDocumentUploads({ claimId, documents, setDocuments }) {
  const [uploads, setUploads] = useState([])
  const [removingIds, setRemovingIds] = useState(() => new Set())
  const controllers = useRef(new Map())
  const knownIds = useRef(new Set())
  knownIds.current = new Set(documents.map((d) => d.id))

  // Leaving the wizard cancels whatever is still uploading.
  useEffect(() => {
    const active = controllers.current
    return () => {
      for (const controller of active.values()) controller.abort()
      active.clear()
    }
  }, [])

  const dropUpload = useCallback((key) => {
    controllers.current.delete(key)
    setUploads((list) => list.filter((u) => u.key !== key))
  }, [])

  const startUpload = useCallback(
    async ({ file, docType }) => {
      if (!claimId || !file || !docType) return
      const key = crypto.randomUUID()
      const controller = new AbortController()
      controller.upload = { fileName: file.name, docType, existingIds: new Set(knownIds.current) }
      controllers.current.set(key, controller)
      setUploads((list) => [...list, { key, fileName: file.name, size: file.size, docType, status: 'UPLOADING', error: null }])
      try {
        await documentsService.upload(claimId, { file, docType }, { signal: controller.signal })
        if (controller.signal.aborted) return
        const docs = await documentsService.list(claimId)
        if (controller.signal.aborted) return
        setDocuments(docs)
        dropUpload(key)
        toast.success(`${file.name} uploaded`)
      } catch (err) {
        // Cancelled by the "×": the row is already gone; nothing to report.
        if (controller.signal.aborted || err?.name === 'AbortError') return
        controllers.current.delete(key)
        setUploads((list) => list.map((u) => (u.key === key ? { ...u, status: 'FAILED', error: err?.message || 'Upload failed' } : u)))
      }
    },
    [claimId, setDocuments, dropUpload],
  )

  /**
   * A cancel that lands after the server has read the whole file cannot stop it
   * from saving. Look once more shortly afterwards and delete such a late copy,
   * so a cancelled upload never comes back as an uploaded document.
   */
  const discardLateCopy = useCallback(
    async ({ fileName, docType, existingIds }) => {
      try {
        const docs = await documentsService.list(claimId)
        const late = docs.filter((d) => !existingIds.has(d.id) && d.file_name === fileName && d.doc_type === docType)
        for (const doc of late) await documentsService.remove(doc.id)
        const removed = new Set(late.map((d) => d.id))
        if (removed.size) setDocuments((list) => list.filter((d) => !removed.has(d.id)))
      } catch {
        // Best effort: the claimant can still remove it with its own "×".
      }
    },
    [claimId, setDocuments],
  )

  /** "×" on an uploading (or failed) row: abort the request and return the slot to empty. */
  const cancelUpload = useCallback(
    (key) => {
      const controller = controllers.current.get(key)
      dropUpload(key)
      if (!controller) return
      controller.abort()
      setTimeout(() => discardLateCopy(controller.upload), LATE_COPY_CHECK_MS)
    },
    [dropUpload, discardLateCopy],
  )

  /** "×" on an uploaded row: delete it on the server, then drop it from the list. */
  const removeDocument = useCallback(
    async (doc) => {
      setRemovingIds((ids) => new Set(ids).add(doc.id))
      try {
        await documentsService.remove(doc.id)
        setDocuments((docs) => docs.filter((d) => d.id !== doc.id))
        toast.success(`${doc.file_name} removed`)
      } catch (err) {
        toast.error(err?.message || `Could not remove ${doc.file_name}`)
      } finally {
        setRemovingIds((ids) => {
          const next = new Set(ids)
          next.delete(doc.id)
          return next
        })
      }
    },
    [setDocuments],
  )

  return { uploads, removingIds, startUpload, cancelUpload, removeDocument }
}

export function DraftDocumentsList({ documents, uploads, removingIds, onCancelUpload, onRemoveDocument }) {
  if (documents.length === 0 && uploads.length === 0) {
    return <p className="rounded-lg border border-dashed p-6 text-center text-sm text-muted-foreground">No documents uploaded yet.</p>
  }
  return (
    <ul className="divide-y rounded-lg border" aria-label="Uploaded documents">
      {uploads.map((u) => (
        <li key={u.key} className="flex items-center justify-between gap-3 p-3 text-sm" aria-busy={u.status === 'UPLOADING' || undefined}>
          <span className="min-w-0 truncate">
            <strong className="font-medium">{u.fileName}</strong> · {humanize(u.docType)} · {formatFileSize(u.size)}
            {u.status === 'FAILED' && (
              <span className="mt-0.5 flex items-center gap-1 text-xs text-destructive" role="alert">
                <AlertTriangle className="size-3.5 shrink-0" aria-hidden="true" /> {u.error}
              </span>
            )}
          </span>
          <span className="flex shrink-0 items-center gap-2">
            {u.status === 'UPLOADING' ? (
              <span className="flex items-center gap-1.5 text-xs text-muted-foreground">
                <Loader2 className="size-3.5 animate-spin" aria-hidden="true" /> Uploading…
              </span>
            ) : (
              <span className="text-xs font-medium text-destructive">Upload failed</span>
            )}
            <RemoveFileButton
              label={u.status === 'UPLOADING' ? `Cancel upload for ${u.fileName}` : `Remove ${u.fileName}`}
              onClick={() => onCancelUpload(u.key)}
            />
          </span>
        </li>
      ))}
      {documents.map((d) => (
        <li key={d.id} className="flex items-center justify-between gap-3 p-3 text-sm">
          <span className="min-w-0 truncate">
            <strong className="font-medium">{d.file_name}</strong> · {humanize(d.doc_type)} · {formatFileSize(d.size_bytes)}
          </span>
          <span className="flex shrink-0 items-center gap-2">
            <StatusBadge value={d.status} />
            <RemoveFileButton label={`Remove ${d.file_name}`} busy={removingIds.has(d.id)} onClick={() => onRemoveDocument(d)} />
          </span>
        </li>
      ))}
    </ul>
  )
}
