import { describe, expect, it, vi } from 'vitest'
import { render, screen, within } from '@testing-library/react'
import { humanize } from '@shared/constants.js'

vi.mock('@/services/documentsService.js', () => ({ documentsService: {}, saveBlob: vi.fn() }))
vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn() } }))
vi.mock('@/context/AuthContext.js', () => ({
  useAuth: () => ({ user: { id: 'u-1' }, can: () => false }),
}))
// The dialogs are closed in these tests; keep their heavier dependencies out.
vi.mock('@/components/documents/DocumentDialogs.js', () => ({
  DocumentPreviewDialog: () => null,
  ReviewDocumentDialog: () => null,
  UploadDocumentDialog: () => null,
}))

const { DocumentList, RequiredDocumentsChecklist } = await import('@/components/documents/DocumentList.js')

const docs = [
  { id: 'd1', doc_type: 'REPAIR_ESTIMATE', file_name: 'image_2_.png', version: 2, size_bytes: 2048, status: 'PENDING_REVIEW', received_at: new Date().toISOString(), uploaded_by_name: 'Ben Client' },
  { id: 'd2', doc_type: 'PROOF_OF_LOSS', file_name: 'HIGGSFIELD_SETUP_GUIDE.pdf', version: 1, size_bytes: 4096, status: 'ACCEPTED', received_at: new Date().toISOString() },
]

describe('DocumentList (internal view)', () => {
  it('titles each row with the selected document type and shows file details underneath', () => {
    render(<DocumentList documents={docs} claimId="c-1" />)
    const rows = screen.getAllByRole('listitem')
    const first = within(rows[0])
    const title = first.getByText('Repair Estimate')
    expect(title).toHaveClass('font-semibold')
    // The file name is secondary detail and comes after the type.
    const fileName = first.getByText('image_2_.png')
    expect(fileName).not.toHaveClass('font-semibold')
    expect(title.compareDocumentPosition(fileName) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    expect(first.getByText(/v2 · 2(\.0)? KB/)).toHaveTextContent('by Ben Client')
    expect(within(rows[1]).getByText('Proof Of Loss')).toHaveClass('font-semibold')
  })

  it('names the document type in the row actions', () => {
    render(<DocumentList documents={docs} claimId="c-1" />)
    expect(screen.getByRole('button', { name: 'Preview Repair Estimate (image_2_.png)' })).toBeInTheDocument()
  })

  it('uses the same label for a type in the checklist and on its row', () => {
    render(
      <>
        <RequiredDocumentsChecklist required={['REPAIR_ESTIMATE', 'PROOF_OF_LOSS', 'PHOTOS']} documents={docs} />
        <DocumentList documents={docs} claimId="c-1" />
      </>,
    )
    // The dropdown labels options with humanize(type); both views must match it.
    for (const type of ['REPAIR_ESTIMATE', 'PROOF_OF_LOSS']) expect(screen.getAllByText(humanize(type))).toHaveLength(2)
    expect(screen.getByText('Photos').nextSibling).toHaveTextContent('Missing')
  })
})
