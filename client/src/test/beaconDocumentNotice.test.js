import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'

const review = vi.fn(async (id) => ({ id, status: 'REJECTED' }))
vi.mock('@/services/documentsService.js', () => ({ documentsService: { review: (...a) => review(...a) } }))
vi.mock('@/context/AuthContext.js', () => ({ useAuth: () => ({ can: () => true }) }))

const { UnnecessaryDocumentNotice, groupIrrelevantAlerts } = await import('@/components/automation/UnnecessaryDocumentNotice.js')

afterEach(() => {
  cleanup()
  review.mockClear()
})

describe('Beacon unnecessary-document notice wording', () => {
  it('names the submitted type instead of the old generic sentence', () => {
    render(<UnnecessaryDocumentNotice documentId="d1" docType="REPAIR_ESTIMATE" reason="UNRELATED_TEXT" />)
    expect(screen.getByRole('heading', { name: 'No repair estimate details found' })).toBeInTheDocument()
    expect(screen.getByText(/itemized repair costs, garage\/vendor details, or estimate totals expected for a Repair Estimate/)).toBeInTheDocument()
    expect(screen.getByText('Beacon read the text in this file, but the extracted text does not match a Repair Estimate.')).toBeInTheDocument()
    expect(screen.queryByText(/Unnecessary \/ Non-Claim Document/)).toBeNull()
    expect(screen.queryByText(/invoice, medical, repair, or policy/)).toBeNull()
  })

  it('tells an unreadable scan apart, reading the reason from an older stored detail', () => {
    render(<UnnecessaryDocumentNotice documentId="d1" docType="PROOF_OF_LOSS" detail="No legible bill, report or form text was found in this file." />)
    expect(screen.getByRole('heading', { name: 'No Proof of Loss details found' })).toBeInTheDocument()
    expect(screen.getByText(/could not be read clearly/)).toBeInTheDocument()
  })

  it('shows a photo-specific message for Photos, never one about missing text', () => {
    render(<UnnecessaryDocumentNotice documentId="d1" docType="PHOTOS" reason="SCREEN_CAPTURE" />)
    expect(screen.getByRole('heading', { name: 'Image does not appear to show claim-related damage' })).toBeInTheDocument()
    expect(screen.getByRole('status').textContent).not.toMatch(/legible|form text|could not be read/i)
  })

  it('rejects with a reason that names the required type and the specific problem', async () => {
    render(<UnnecessaryDocumentNotice documentId="d1" docType="REPAIR_ESTIMATE" reason="UNREADABLE" />)
    fireEvent.click(screen.getByRole('button', { name: /reject document/i }))
    await waitFor(() => expect(review).toHaveBeenCalledTimes(1))
    expect(review).toHaveBeenCalledWith('d1', {
      decision: 'REJECT',
      rejectionReason: 'Uploaded file does not match the required Repair Estimate — the file could not be read clearly (it may be blurry, blank, a poor scan, or contain no text)',
      comment: expect.stringMatching(/^Rejected from the Beacon AI notice: /),
      beaconFlag: 'IRRELEVANT_DOCUMENT',
    })
  })

  it('rejects each copy of one file with the reason for its own slot', async () => {
    const alert = (documentId, docType) => ({ documentId, docType, fileName: 'resume.png', sha256: 'a'.repeat(64), relevance: 'IRRELEVANT', relevanceReason: 'UNRELATED_TEXT', evidence: [] })
    const [g] = groupIrrelevantAlerts([alert('d1', 'REPAIR_ESTIMATE'), alert('d2', 'INVOICE')])
    expect(g.docTypeById).toEqual({ d1: 'REPAIR_ESTIMATE', d2: 'INVOICE' })
    render(<UnnecessaryDocumentNotice documentIds={g.documentIds} docTypeById={g.docTypeById} reason={g.reason} />)
    fireEvent.click(screen.getByRole('button', { name: /reject 2 documents/i }))
    await waitFor(() => expect(review).toHaveBeenCalledTimes(2))
    expect(review.mock.calls[0][1].rejectionReason).toBe('Uploaded file does not match the required Repair Estimate — the extracted text does not match a Repair Estimate')
    expect(review.mock.calls[1][1].rejectionReason).toBe('Uploaded file does not match the required Invoice — the extracted text does not match an Invoice')
  })
})
