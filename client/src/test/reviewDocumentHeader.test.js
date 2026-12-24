import { describe, expect, it, vi } from 'vitest'
import { render, screen } from '@testing-library/react'

vi.mock('@/components/automation/ImageForensicsAlert.js', () => ({ DocumentImageForensicsPanel: () => null }))
vi.mock('@/components/automation/DocumentAiScan.js', () => ({ DocumentAiScanPanel: () => null }))
vi.mock('@/context/AuthContext.js', () => ({ useAuth: () => ({ can: () => true }) }))

const { ReviewDocumentDialog } = await import('@/components/documents/DocumentDialogs.js')

describe('Review Document modal header', () => {
  it('puts the document type first', () => {
    render(<ReviewDocumentDialog open onOpenChange={() => {}} document={{ id: 'd1', doc_type: 'REPAIR_ESTIMATE', file_name: 'image _3_.png', version: 1, mime_type: 'image/png' }} />)
    expect(screen.getByText('Repair Estimate · image _3_.png · version 1')).toBeInTheDocument()
  })
})
