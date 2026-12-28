import { describe, expect, it, vi } from 'vitest'
import { render, screen } from '@testing-library/react'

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
    expect(await screen.findByText('HP-MOT-100231', { exact: false })).toBeInTheDocument()
    expect(screen.getByText(/12,000/)).toBeInTheDocument()
    expect(screen.getByText('EST-2026-48299', { exact: false })).toBeInTheDocument()
    expect(screen.getByText('Harbor Collision Works', { exact: false })).toBeInTheDocument()
    expect(screen.getByText('Issued by (garage / hospital / vendor)')).toBeInTheDocument()
    expect(screen.getByText(/23 Dec 2026|Dec 23, 2026|23\/12\/2026/)).toBeInTheDocument()
    // Empty fields are left out; the empty-state message is not shown.
    expect(screen.queryByText('Insured name')).not.toBeInTheDocument()
    expect(screen.queryByText('No claim fields could be read from this document.')).not.toBeInTheDocument()
  })

  it('says so when nothing could be read', async () => {
    ensureExtraction.mockResolvedValue(runWith([field('estimated_loss', 'Estimated loss', null)]))
    renderPanel(doc)
    expect(await screen.findByText('No claim fields could be read from this document.')).toBeInTheDocument()
  })
})
