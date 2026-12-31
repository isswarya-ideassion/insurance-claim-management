import { describe, expect, it, vi } from 'vitest'
import { useEffect } from 'react'
import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'

let recommendation = null
vi.mock('@/components/automation/ImageForensicsAlert.js', () => ({ DocumentImageForensicsPanel: () => null }))
vi.mock('@/components/automation/DocumentAiScan.js', () => ({
  DocumentAiScanPanel: ({ onRecommendation }) => {
    useEffect(() => onRecommendation?.(recommendation), [onRecommendation])
    return null
  },
}))
vi.mock('@/context/AuthContext.js', () => ({ useAuth: () => ({ can: () => true }) }))

const { ReviewDocumentDialog } = await import('@/components/documents/DocumentDialogs.js')
const doc = { id: 'd1', doc_type: 'PROOF_OF_LOSS', file_name: 'Gokul_SDE_Resume.pdf', version: 1, mime_type: 'application/pdf' }
const decision = (name) => screen.getByRole('radio', { name })

describe('Review Document: decision preselected from the Beacon recommendation', () => {
  it('starts on Reject, with the claimant reason filled in, when Beacon recommends rejecting', async () => {
    recommendation = { level: 'REJECT', rejectionReason: 'Uploaded file does not match the required Proof Of Loss' }
    render(<ReviewDocumentDialog open onOpenChange={() => {}} document={doc} />)
    await waitFor(() => expect(decision('Reject')).toHaveAttribute('aria-checked', 'true'))
    expect(decision('Accept')).toHaveAttribute('aria-checked', 'false')
    expect(screen.getByDisplayValue(/does not match the required Proof Of Loss/)).toBeInTheDocument()
  })

  it('keeps Accept when Beacon recommends accepting or reviewing', async () => {
    recommendation = { level: 'REVIEW', rejectionReason: null }
    render(<ReviewDocumentDialog open onOpenChange={() => {}} document={doc} />)
    expect(decision('Accept')).toHaveAttribute('aria-checked', 'true')
  })

  it('does not override a choice the reviewer already made', async () => {
    recommendation = null
    const { rerender } = render(<ReviewDocumentDialog open onOpenChange={() => {}} document={doc} />)
    await userEvent.setup().click(decision('Accept'))
    recommendation = { level: 'REJECT', rejectionReason: 'x' }
    rerender(<ReviewDocumentDialog open onOpenChange={() => {}} document={{ ...doc }} />)
    expect(decision('Accept')).toHaveAttribute('aria-checked', 'true')
  })
})
