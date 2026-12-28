import { useState } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, render, screen, fireEvent, waitFor } from '@testing-library/react'

const service = vi.hoisted(() => ({ upload: vi.fn(), list: vi.fn(), remove: vi.fn() }))
vi.mock('@/services/documentsService.js', () => ({ documentsService: service }))
vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn() } }))

const { DraftDocumentsList, useDraftDocumentUploads } = await import('@/components/claims/DraftDocuments.js')

const REQUIRED = ['PHOTOS']
const uploaded = { id: 'doc-1', file_name: 'photo.pdf', doc_type: 'PHOTOS', size_bytes: 2048, status: 'PENDING_REVIEW' }

/** The wizard's documents step in miniature: the list plus the required-document gate. */
function Harness({ initial = [], pick }) {
  const [documents, setDocuments] = useState(initial)
  const uploads = useDraftDocumentUploads({ claimId: 'claim-1', documents, setDocuments })
  const missing = REQUIRED.filter((t) => !documents.some((d) => d.doc_type === t && d.status !== 'REJECTED'))
  return (
    <>
      <button type="button" onClick={() => uploads.startUpload(pick)}>start</button>
      <DraftDocumentsList documents={documents} uploads={uploads.uploads} removingIds={uploads.removingIds} onCancelUpload={uploads.cancelUpload} onRemoveDocument={uploads.removeDocument} />
      <button type="button" disabled={missing.length > 0}>Continue</button>
    </>
  )
}

/** An upload that never finishes on its own and rejects like fetch when its signal aborts. */
function pendingUpload() {
  let signal
  service.upload.mockImplementation((_claimId, _fields, opts) => {
    signal = opts.signal
    return new Promise((_resolve, reject) => {
      opts.signal.addEventListener('abort', () => reject(new DOMException('The request was cancelled', 'AbortError')))
    })
  })
  return () => signal
}

beforeEach(() => {
  vi.clearAllMocks()
  service.list.mockResolvedValue([])
  service.remove.mockResolvedValue({ removed: true })
})
afterEach(() => vi.useRealTimers())

describe('claim wizard document "×" button', () => {
  it('is a non-submitting button with an accessible label on uploading and uploaded rows', async () => {
    pendingUpload()
    const file = new File(['x'], 'receipt.pdf', { type: 'application/pdf' })
    render(<Harness initial={[uploaded]} pick={{ file, docType: 'INVOICE' }} />)
    fireEvent.click(screen.getByText('start'))
    const cancel = await screen.findByRole('button', { name: 'Cancel upload for receipt.pdf' })
    const remove = screen.getByRole('button', { name: 'Remove photo.pdf' })
    for (const button of [cancel, remove]) {
      expect(button).toHaveAttribute('type', 'button')
      expect(button.className).toContain('text-[#667085]')
      expect(button.className).toContain('hover:text-[#DC2626]')
      expect(button.className).toContain('hover:bg-[#FEF3F2]')
      expect(button.className).toContain('rounded-[8px]')
      expect(button.className).toContain('focus-visible:ring-[#2457D6]')
    }
  })

  it('aborts an upload in progress and returns the slot to empty without an error', async () => {
    const signal = pendingUpload()
    const file = new File(['x'], 'photo.pdf', { type: 'application/pdf' })
    render(<Harness pick={{ file, docType: 'PHOTOS' }} />)
    fireEvent.click(screen.getByText('start'))
    expect(await screen.findByText('Uploading…')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Cancel upload for photo.pdf' }))
    expect(signal().aborted).toBe(true)
    await waitFor(() => expect(screen.queryByText('Uploading…')).not.toBeInTheDocument())
    expect(screen.getByText('No documents uploaded yet.')).toBeInTheDocument()
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Continue' })).toBeDisabled()
  })

  it('deletes a copy the server saved even though the upload was cancelled', async () => {
    vi.useFakeTimers()
    pendingUpload()
    const file = new File(['x'], 'photo.pdf', { type: 'application/pdf' })
    render(<Harness initial={[{ ...uploaded, id: 'older', file_name: 'photo.pdf' }]} pick={{ file, docType: 'PHOTOS' }} />)
    fireEvent.click(screen.getByText('start'))
    fireEvent.click(screen.getByRole('button', { name: 'Cancel upload for photo.pdf' }))
    service.list.mockResolvedValue([{ ...uploaded, id: 'older' }, { ...uploaded, id: 'late-copy' }])
    await act(() => vi.advanceTimersByTimeAsync(2000))
    expect(service.remove).toHaveBeenCalledTimes(1)
    expect(service.remove).toHaveBeenCalledWith('late-copy')
  })

  it('removes an uploaded file and immediately blocks Continue when it was required', async () => {
    render(<Harness initial={[uploaded]} />)
    expect(screen.getByRole('button', { name: 'Continue' })).toBeEnabled()
    fireEvent.click(screen.getByRole('button', { name: 'Remove photo.pdf' }))
    await waitFor(() => expect(screen.queryByText('photo.pdf')).not.toBeInTheDocument())
    expect(service.remove).toHaveBeenCalledWith('doc-1')
    expect(screen.getByRole('button', { name: 'Continue' })).toBeDisabled()
  })

  it('keeps the file when the server refuses to remove it', async () => {
    service.remove.mockRejectedValue(new Error('Documents can only be removed before the claim is submitted'))
    render(<Harness initial={[uploaded]} />)
    fireEvent.click(screen.getByRole('button', { name: 'Remove photo.pdf' }))
    await waitFor(() => expect(screen.getByRole('button', { name: 'Remove photo.pdf' })).toBeEnabled())
    expect(screen.getByText('photo.pdf')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Continue' })).toBeEnabled()
  })

  it('shows a finished upload as a document once the server has it', async () => {
    service.upload.mockResolvedValue({ document: uploaded })
    service.list.mockResolvedValue([uploaded])
    const file = new File(['x'], 'photo.pdf', { type: 'application/pdf' })
    render(<Harness pick={{ file, docType: 'PHOTOS' }} />)
    fireEvent.click(screen.getByText('start'))
    expect(await screen.findByRole('button', { name: 'Remove photo.pdf' })).toBeInTheDocument()
    expect(screen.queryByText('Uploading…')).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Continue' })).toBeEnabled()
  })
})
