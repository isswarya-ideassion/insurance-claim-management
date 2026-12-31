import { describe, expect, it, vi } from 'vitest'
import { render, screen, waitFor } from '@testing-library/react'

const ensureExtraction = vi.fn()
vi.mock('@/services/automationService.js', () => ({ automationService: { ensureExtraction: (...a) => ensureExtraction(...a), extract: vi.fn() } }))
vi.mock('@/context/AuthContext.js', () => ({ useAuth: () => ({ can: () => true }) }))

const { DocumentAiScanPanel } = await import('@/components/automation/DocumentAiScan.js')
const { TooltipProvider } = await import('@/components/ui/misc.js')
const renderPanel = (document) => render(<TooltipProvider><DocumentAiScanPanel document={document} /></TooltipProvider>)

const field = (key, label, value, confidence = 0.7) => ({ key, label, value, confidence })
const doc = { id: 'd1', version: 1, doc_type: 'REPAIR_ESTIMATE', mime_type: 'application/pdf', status: 'PENDING_REVIEW' }

function runWith(fields) {
  return { enabled: true, scanned: true, errorCode: null, run: { id: 'r1', status: 'SUCCEEDED', created_at: '2026-12-28T08:00:00Z', result: { fields, relevance: { status: 'RELEVANT' } } } }
}

describe('What Beacon read (Review Document modal)', () => {
  it('lists the fields Beacon read from a repair estimate, including issuer, number and date', async () => {
    ensureExtraction.mockResolvedValue(
      runWith([
        field('policy_number', 'Policy number', 'HP-MOT-100231'),
        field('estimated_loss', 'Estimated loss', 12000),
        field('loss_date', 'Date of loss', '2026-12-22T12:00:00.000Z'),
        field('document_number', 'Document number', 'EST-2026-48299'),
        field('document_date', 'Document date', '2026-12-23'),
        field('vendor_name', 'Issued by (garage / hospital / vendor)', 'Harbor Collision Works'),
        field('insured_name', 'Insured name', null),
      ]),
    )
    renderPanel(doc)
    expect((await screen.findAllByText('HP-MOT-100231', { exact: false })).length).toBeGreaterThan(0)
    expect(screen.getAllByText(/12,000/).length).toBeGreaterThan(0)
    expect(screen.getByText('EST-2026-48299', { exact: false })).toBeInTheDocument()
    expect(screen.getByText('Harbor Collision Works', { exact: false })).toBeInTheDocument()
    expect(screen.getByText('Garage / Workshop')).toBeInTheDocument()
    expect(screen.queryByText(/hospital \/ vendor/)).not.toBeInTheDocument()
    expect(screen.getByText(/23 Dec 2026|Dec 23, 2026|23\/12\/2026/)).toBeInTheDocument()
    // Empty fields are left out; the empty-state message is not shown.
    expect(screen.queryByText('Insured name')).not.toBeInTheDocument()
    expect(screen.queryByText('No claim fields could be read from this document.')).not.toBeInTheDocument()
  })

  const matching = (over = {}) => [
    { ...field('policy_number', 'Policy number', 'HP-MOT-100231', 0.95), valid: true, matchesCurrent: true, currentValue: 'HP-MOT-100231' },
    { ...field('estimated_loss', 'Loss amount', 12000, 0.95), valid: true, currentValue: 12000, matchesCurrent: true },
    { ...field('loss_date', 'Loss date', '2026-12-22T12:00:00.000Z', 0.95), valid: true, currentValue: '2026-12-22T12:00:00.000Z', matchesCurrent: true, ...over },
  ]

  it('recommends Accept with a one-line reason and shows a date-only loss date without a time', async () => {
    ensureExtraction.mockResolvedValue(runWith(matching()))
    renderPanel(doc)
    expect(await screen.findByText('Recommend: Accept')).toBeInTheDocument()
    expect(screen.getByText('Policy, amount and date match the claim.')).toBeInTheDocument()
    expect(screen.getByText(/Policy HP-MOT-100231/)).toBeInTheDocument()
    expect(screen.getByText(/Date 22 Dec 2026/)).toBeInTheDocument()
    expect(screen.queryByText(/5:30/)).not.toBeInTheDocument()
  })

  it('recommends Review carefully and lists what to double-check', async () => {
    const fields = matching()
    fields[1] = { ...fields[1], value: 20000 }
    fields[2] = { ...fields[2], confidence: 0.6 }
    ensureExtraction.mockResolvedValue(runWith(fields))
    renderPanel(doc)
    expect(await screen.findByText('Recommend: Review carefully')).toBeInTheDocument()
    expect(screen.getByText(/vs claimed/)).toBeInTheDocument()
    expect(screen.getByText(/Verify readings \(60% confidence\)/)).toBeInTheDocument()
    expect(screen.queryByText(/Low confidence/)).not.toBeInTheDocument()
  })

  it('accepts with "confirm readings" and tailored chips when only confidence is low', async () => {
    ensureExtraction.mockResolvedValue(runWith([...matching().map((f) => ({ ...f, confidence: 0.7 })), field('document_number', 'Document number', 'EST-1'), field('document_date', 'Document date', '2026-12-23')]))
    renderPanel(doc)
    expect(await screen.findByText('Recommend: Accept (confirm readings)')).toBeInTheDocument()
    expect(screen.getByText(/Total ₹12,000\.00/)).toBeInTheDocument()
    expect(screen.getByText(/Verify readings \(70% confidence\)/)).toBeInTheDocument()
    expect(screen.getByText(/Garage \/ Workshop not found/)).toBeInTheDocument()
    expect(screen.getAllByText(/AI-generated/)).toHaveLength(1)
  })

  it('recommends Reject for an unrelated file', async () => {
    const r = runWith(matching())
    r.run.result.relevance = { status: 'IRRELEVANT', reason: 'UNREADABLE', detail: 'x' }
    ensureExtraction.mockResolvedValue(r)
    renderPanel(doc)
    expect(await screen.findByText('Recommend: Reject')).toBeInTheDocument()
  })

  it('shows a clean "Photo looks valid" note for a photo with no text fields', async () => {
    ensureExtraction.mockResolvedValue(runWith([field('estimated_loss', 'Loss amount', null)]))
    renderPanel({ ...doc, doc_type: 'PHOTOS', mime_type: 'image/png' })
    expect(await screen.findByText('Recommend: Accept')).toBeInTheDocument()
    expect(screen.getByText('Photo looks valid', { selector: 'p' })).toBeInTheDocument()
    expect(screen.queryByText('No claim fields could be read from this document.')).not.toBeInTheDocument()
  })

  it('says so when nothing could be read', async () => {
    ensureExtraction.mockResolvedValue(runWith([field('estimated_loss', 'Estimated loss', null)]))
    renderPanel(doc)
    expect(await screen.findByText('No claim fields could be read from this document.')).toBeInTheDocument()
  })
})

describe('Beacon flags a non-claim document (résumé filed as Proof Of Loss)', () => {
  it('shows a red Recommend: Reject with the document-type-specific reason and no "check by eye" chip', async () => {
    const r = runWith([])
    r.run.result.relevance = { status: 'IRRELEVANT', reason: 'UNRELATED_TEXT', detail: 'Beacon read the text in this file, but the extracted text does not match a Proof Of Loss.' }
    ensureExtraction.mockResolvedValue(r)
    const onRecommendation = vi.fn()
    render(<TooltipProvider><DocumentAiScanPanel document={{ ...doc, doc_type: 'PROOF_OF_LOSS' }} onRecommendation={onRecommendation} /></TooltipProvider>)
    expect(await screen.findByText('Recommend: Reject')).toBeInTheDocument()
    expect(screen.getAllByText(/could not detect a claim declaration, loss statement/i).length).toBeGreaterThan(0)
    expect(screen.queryByText('Recommend: Review carefully')).not.toBeInTheDocument()
    expect(screen.queryByText(/Nothing readable/)).not.toBeInTheDocument()
    await waitFor(() => expect(onRecommendation).toHaveBeenLastCalledWith(expect.objectContaining({ level: 'REJECT', rejectionReason: expect.stringContaining('Proof Of Loss') })))
  })

  it('says "No claim fields found" (not "Nothing readable") for a readable file with no fields that is not flagged', async () => {
    ensureExtraction.mockResolvedValue(runWith([]))
    renderPanel({ ...doc, doc_type: 'PROOF_OF_LOSS' })
    expect(await screen.findByText('Recommend: Review carefully')).toBeInTheDocument()
    expect(screen.getByText(/No claim fields found/)).toBeInTheDocument()
    expect(screen.queryByText(/Nothing readable/)).not.toBeInTheDocument()
  })
})
