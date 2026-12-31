import { useEffect, useRef, useState } from 'react'
import { Download, FileUp, UploadCloud } from 'lucide-react'
import { DOCUMENT_TYPES, INTERNAL_DOCUMENT_TYPES, ALLOWED_UPLOAD_MIME_TYPES, humanize } from '@shared/constants.js'
import { documentsService, saveBlob } from '@/services/documentsService.js'
import { withRequestSignal } from '@/services/apiClient.js'
import { useAction } from '@/hooks/useApi.js'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog.js'
import { Button } from '@/components/ui/button.js'
import { Textarea } from '@/components/ui/input.js'
import { Select } from '@/components/ui/select.js'
import { FormField } from '@/components/common/FormField.js'
import { formatFileSize } from '@/utils/format.js'
import { MAX_UPLOAD_MB } from '@/constants/config.js'
import { cn } from '@/lib/utils.js'
import { DocumentImageForensicsPanel } from '@/components/automation/ImageForensicsAlert.js'
import { DocumentAiScanPanel } from '@/components/automation/DocumentAiScan.js'
import { RemoveFileButton } from './RemoveFileButton.js'

const CUSTOMER_DOC_TYPES = DOCUMENT_TYPES.filter((c) => !INTERNAL_DOCUMENT_TYPES.includes(c))

/**
 * Pass `onSubmitFile` to take the chosen file and upload it yourself (the claim
 * wizard does, so each upload can be cancelled from its document list); without
 * it the dialog uploads the file and calls `onUploaded`.
 */
export function UploadDocumentDialog({ open, onOpenChange, claimId, customer = false, defaultDocType,requiredDocTypes = [],
  uploadedDocuments = [], replaces, artifactRequirementId, onUploaded, onSubmitFile }) {
  const [docType, setDocType] = useState(defaultDocType || '')
  const [file, setFile] = useState(null)
  const [localError, setLocalError] = useState(null)
  const [dragging, setDragging] = useState(false)
  const inputRef = useRef(null)
  const action = useAction()

  useEffect(() => {
    if (open) {
      setDocType(replaces?.doc_type || defaultDocType || '')
      setFile(null)
      setLocalError(null)
    }
  }, [open, defaultDocType, replaces])

  function pick(f) {
    setLocalError(null)
    if (!f) return
    if (!ALLOWED_UPLOAD_MIME_TYPES.includes(f.type)) return setLocalError('Only PDF, JPEG, PNG or WebP files are accepted.')
    if (f.size > MAX_UPLOAD_MB * 1024 * 1024) return setLocalError(`Files must be ${MAX_UPLOAD_MB} MB or smaller.`)
    setFile(f)
  }

  /** Clears the chosen file, including the input, so the same file can be picked again. */
  function clearFile() {
    setFile(null)
    setLocalError(null)
    if (inputRef.current) inputRef.current.value = ''
  }

  async function submit() {
    if (onSubmitFile) {
      onSubmitFile({ file, docType })
      clearFile()
      onOpenChange(false)
      return
    }
    const result = await action.run(
      () => documentsService.upload(claimId, { file, docType, artifactRequirementId, replacesDocumentId: replaces?.id }),
      { success: replaces ? 'New version uploaded' : 'Document uploaded' },
    )
    if (result) {
      onUploaded?.(result)
      onOpenChange(false)
    }
  }

  const docTypes = customer ? CUSTOMER_DOC_TYPES : DOCUMENT_TYPES

// Document types already uploaded successfully
const uploadedTypes = new Set(
  uploadedDocuments
    .filter(
      (doc) =>
        doc.status !== 'REJECTED' &&
        doc.status !== 'SUPERSEDED'
    )
    .map((doc) => doc.doc_type)
)

// Required documents that are still missing
const availableRequired = requiredDocTypes.filter(
  (type) =>
    docTypes.includes(type) &&
    !uploadedTypes.has(type)
)

// Remaining customer document types are optional
const availableOptional = docTypes.filter(
  (type) =>
    !requiredDocTypes.includes(type) &&
    !uploadedTypes.has(type)
)

// Build dropdown sections
const documentSections = [
  {
    options: availableRequired.map((type) => ({
      value: type,
      label: humanize(type),
    })),
  },
  {
    label: 'Optional documents',
    options: availableOptional.map((type) => ({
      value: type,
      label: humanize(type),
    })),
  },
].filter((section) => section.options.length > 0)

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{replaces ? `Upload new version of ${humanize(replaces.doc_type)}` : 'Upload document'}</DialogTitle>
          <DialogDescription>Files are stored privately and are only visible to people authorized for this claim. PDF, JPEG, PNG or WebP up to {MAX_UPLOAD_MB} MB.</DialogDescription>
        </DialogHeader>
        <div className="space-y-4">
         <FormField label="Document type" required>
  <Select
    value={docType}
    onValueChange={setDocType}
    placeholder="Select document type"
    disabled={Boolean(replaces)}
    sections={
      customer
        ? documentSections
        : undefined
    }
    options={
      customer
        ? []
        : docTypes.map((type) => ({
            value: type,
            label: humanize(type),
          }))
    }
  />
</FormField>
          <div
            onDragOver={(e) => {
              e.preventDefault()
              setDragging(true)
            }}
            onDragLeave={() => setDragging(false)}
            onDrop={(e) => {
              e.preventDefault()
              setDragging(false)
              pick(e.dataTransfer.files?.[0])
            }}
            className={cn('flex flex-col items-center gap-2 rounded-lg border-2 border-dashed p-6 text-center', dragging ? 'border-accent bg-teal-50' : 'border-border')}
          >
            <UploadCloud className="size-8 text-muted-foreground" aria-hidden="true" />
            {file ? (
              <p className="flex items-center gap-1 text-sm">
                <span>
                  <span className="font-medium">{file.name}</span> · {formatFileSize(file.size)}
                </span>
                <RemoveFileButton label={`Remove ${file.name}`} onClick={clearFile} />
              </p>
            ) : (
              <p className="text-sm text-muted-foreground">Drag a file here or choose one</p>
            )}
            <input ref={inputRef} type="file" accept=".pdf,.jpg,.jpeg,.png,.webp" className="sr-only" id="doc-file" onChange={(e) => pick(e.target.files?.[0])} />
            <Button type="button" variant="outline" size="sm" onClick={() => inputRef.current?.click()}>
              <FileUp /> Choose file
            </Button>
          </div>
          {localError && <p className="text-sm font-medium text-destructive" role="alert">{localError}</p>}
        </div>
        <DialogFooter>
          <Button variant="outline" onClick={() => onOpenChange(false)}>
            Cancel
          </Button>
          <Button onClick={submit} loading={action.pending} disabled={!file || !docType}>
            Upload
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

export function ReviewDocumentDialog({ open, onOpenChange, document, onReviewed }) {
  const [decision, setDecision] = useState('ACCEPT')
  const [comment, setComment] = useState('')
  const [rejectionReason, setRejectionReason] = useState('')
  const action = useAction()
  // Once the reviewer picks a decision themselves, Beacon's recommendation no longer changes it.
  const decided = useRef(false)

  useEffect(() => {
    if (open) {
      decided.current = false
      setDecision('ACCEPT')
      setComment('')
      setRejectionReason('')
    }
  }, [open])

  // Beacon recommends rejecting: start on Reject (with the reason ready for the claimant) so Accept cannot be clicked by accident.
  function onRecommendation(rec) {
    if (decided.current || rec?.level !== 'REJECT') return
    setDecision('REJECT')
    setRejectionReason((r) => r || rec.rejectionReason || '')
  }
  const choose = (d) => {
    decided.current = true
    setDecision(d)
  }

  // The one-click reject on a Beacon unnecessary-document notice is a complete review.
  function rejectedByBeaconNotice(result) {
    onReviewed?.(result)
    onOpenChange(false)
  }

  async function submit() {
    const result = await action.run(() => documentsService.review(document.id, { decision, comment: comment || undefined, rejectionReason: rejectionReason || undefined }), {
      success: decision === 'ACCEPT' ? 'Document accepted' : 'Document rejected — claimant notified and follow-up task created',
    })
    if (result) {
      onReviewed?.(result)
      onOpenChange(false)
    }
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-h-[90vh] max-w-2xl overflow-y-auto">
        <DialogHeader>
          <DialogTitle>Review document</DialogTitle>
          <DialogDescription>
            {humanize(document?.doc_type)} · {document?.file_name} · version {document?.version}
          </DialogDescription>
        </DialogHeader>
        <div className="space-y-4">
          {open && <DocumentImageForensicsPanel document={document} onRejected={rejectedByBeaconNotice} />}
          {open && <DocumentAiScanPanel document={document} onRejected={rejectedByBeaconNotice} onRecommendation={onRecommendation} />}
          <div className="grid grid-cols-2 gap-2" role="radiogroup" aria-label="Decision">
            {['ACCEPT', 'REJECT'].map((d) => (
              <button
                key={d}
                type="button"
                role="radio"
                aria-checked={decision === d}
                onClick={() => choose(d)}
                className={cn(
                  'rounded-lg border p-3 text-sm font-medium',
                  decision === d ? (d === 'ACCEPT' ? 'border-emerald-500 bg-emerald-50 text-emerald-800' : 'border-red-500 bg-red-50 text-red-800') : 'hover:bg-muted',
                )}
              >
                {d === 'ACCEPT' ? 'Accept' : 'Reject'}
              </button>
            ))}
          </div>
          {decision === 'REJECT' && (
            <FormField label="Rejection reason (shared with claimant)" required hint="The claimant is notified and asked to upload a replacement.">
              <Textarea value={rejectionReason} onChange={(e) => setRejectionReason(e.target.value)} placeholder="e.g. Image too blurry to read the invoice total" />
            </FormField>
          )}
          <FormField label="Internal review comment">
            <Textarea value={comment} onChange={(e) => setComment(e.target.value)} />
          </FormField>
        </div>
        <DialogFooter>
          <Button variant="outline" onClick={() => onOpenChange(false)}>
            Cancel
          </Button>
          <Button variant={decision === 'REJECT' ? 'destructive' : 'accent'} onClick={submit} loading={action.pending} disabled={decision === 'REJECT' && rejectionReason.trim().length < 5}>
            {decision === 'ACCEPT' ? 'Accept document' : 'Reject document'}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

/** Fetches the file with the user's token and previews it from an in-memory object URL. */
export function DocumentPreviewDialog({ open, onOpenChange, document }) {
  const [url, setUrl] = useState(null)
  const [error, setError] = useState(null)

  useEffect(() => {
    if (!open || !document) return undefined
    // Closing the dialog or switching documents aborts the download; a late
    // response never creates an object URL that nobody would revoke.
    let cancelled = false
    let objectUrl
    const controller = new AbortController()
    setUrl(null)
    setError(null)
    withRequestSignal(controller.signal, () => documentsService.download(document.id, 'inline'))
      .then((blob) => {
        if (cancelled) return
        objectUrl = URL.createObjectURL(blob)
        setUrl(objectUrl)
      })
      .catch((err) => {
        if (!cancelled && err?.name !== 'AbortError') setError(err.message)
      })
    return () => {
      cancelled = true
      controller.abort()
      if (objectUrl) URL.revokeObjectURL(objectUrl)
    }
  }, [open, document])

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-h-[94vh] max-w-4xl overflow-y-auto">
        <DialogHeader>
          <DialogTitle>{document?.file_name}</DialogTitle>
          <DialogDescription>Secure preview — the file is streamed through the API after an access check.</DialogDescription>
        </DialogHeader>
        <div className="flex h-[65vh] items-center justify-center overflow-hidden rounded-lg border bg-muted">
          {error && <p className="text-sm text-destructive">{error}</p>}
          {!error && !url && <p className="text-sm text-muted-foreground">Loading preview…</p>}
          {url && document?.mime_type === 'application/pdf' && <iframe src={url} title={document.file_name} className="h-full w-full bg-white" />}
          {url && document?.mime_type?.startsWith('image/') && <img src={url} alt={document.file_name} className="max-h-full max-w-full object-contain" />}
        </div>
        {open && <DocumentImageForensicsPanel document={document} />}
        <DialogFooter>
          <Button
            variant="outline"
            onClick={async () => {
              const blob = await documentsService.download(document.id, 'attachment')
              saveBlob(blob, document.file_name)
            }}
          >
            <Download /> Download
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
