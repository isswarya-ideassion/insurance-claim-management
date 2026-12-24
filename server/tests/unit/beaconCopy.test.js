import { describe, expect, it } from 'vitest'
import { RELEVANCE_REASONS, beaconDocumentCopy, relevanceReasonOf } from '../../../shared/beaconCopy.js'
import { assessRelevance } from '../../src/services/intelligence/documentRelevance.js'
import { DOCUMENT_TYPES } from '../../../shared/constants.js'

const { UNREADABLE, UNRELATED_TEXT, SCREEN_CAPTURE } = RELEVANCE_REASONS

describe('Beacon document notice wording', () => {
  it('names what a Repair Estimate should show, not medical or policy details', () => {
    const c = beaconDocumentCopy({ docType: 'REPAIR_ESTIMATE', reason: UNRELATED_TEXT })
    expect(c.title).toBe('No repair estimate details found')
    expect(c.message).toBe('Beacon AI could not detect itemized repair costs, garage/vendor details, or estimate totals expected for a Repair Estimate.')
    expect(c.message).not.toMatch(/medical/i)
  })

  it('names what a Proof of Loss should show', () => {
    const c = beaconDocumentCopy({ docType: 'PROOF_OF_LOSS', reason: UNRELATED_TEXT })
    expect(c.title).toBe('No Proof of Loss details found')
    expect(c.message).toContain('a claim declaration, loss statement, or policy/claim reference expected for a Proof Of Loss')
  })

  it('separates an unreadable file from readable but unrelated text', () => {
    const unreadable = beaconDocumentCopy({ docType: 'INVOICE', reason: UNREADABLE })
    const unrelated = beaconDocumentCopy({ docType: 'INVOICE', reason: UNRELATED_TEXT })
    expect(unreadable.detail).toMatch(/could not be read clearly.*blurry, blank/i)
    expect(unrelated.detail).toBe('Beacon read the text in this file, but the extracted text does not match an Invoice.')
    expect(unreadable.rejectionReason).toBe('Uploaded file does not match the required Invoice — the file could not be read clearly (it may be blurry, blank, a poor scan, or contain no text)')
    expect(unrelated.rejectionReason).toBe('Uploaded file does not match the required Invoice — the extracted text does not match an Invoice')
  })

  it('gives photos a photo-specific message, never one about missing text', () => {
    const c = beaconDocumentCopy({ docType: 'PHOTOS', reason: SCREEN_CAPTURE })
    expect(c.title).toBe('Image does not appear to show claim-related damage')
    expect(c.rejectionReason).toBe('Uploaded file does not match the required Photos — it is a screen capture, not a photograph of the loss')
    expect(`${c.message} ${c.detail}`).not.toMatch(/legible|bill|report or form text|could not be read/i)
    // Even with a text reason, a photo gets the photo wording.
    expect(beaconDocumentCopy({ docType: 'PHOTOS', reason: UNREADABLE }).title).toBe(c.title)
  })

  it('has specific wording for every supported type and a type-named fallback otherwise', () => {
    for (const type of DOCUMENT_TYPES) {
      const c = beaconDocumentCopy({ docType: type, reason: UNRELATED_TEXT })
      expect(c.title.length).toBeGreaterThan(5)
      expect(c.rejectionReason.length).toBeLessThanOrEqual(1000)
      expect(c.rejectionReason).toMatch(/^Uploaded file does not match the required /)
    }
    expect(beaconDocumentCopy({ docType: 'TRAVEL_TICKET', reason: UNREADABLE }).title).toBe('No Travel Ticket details found')
    expect(beaconDocumentCopy({ docType: 'TRAVEL_TICKET', reason: UNREADABLE }).message).toBe('Beacon AI could not detect the details expected for a Travel Ticket.')
  })

  it('reads the reason of results stored before reasons were recorded', () => {
    expect(relevanceReasonOf({ detail: 'Beacon read the text in this file, and none of it relates to an insurance claim.' })).toBe(UNRELATED_TEXT)
    expect(relevanceReasonOf({ detail: 'No legible bill, report or form text was found in this file.' })).toBe(UNREADABLE)
    expect(relevanceReasonOf({ detail: 'Filed as a photo, but this is a screen capture, not a photograph of the loss.' })).toBe(SCREEN_CAPTURE)
    expect(relevanceReasonOf({ reason: UNRELATED_TEXT, detail: 'anything' })).toBe(UNRELATED_TEXT)
  })
})

describe('Beacon relevance verdicts by document type', () => {
  const read = (text) => ({ text, hasTextLayer: true, reason: null })

  it('stores type-specific wording and the reason on an unrelated file', () => {
    const v = assessRelevance({ read: read('Open Higgsfield AI setup guide. Install the app and sign in.'), docType: 'PROOF_OF_LOSS' })
    expect(v).toMatchObject({ status: 'IRRELEVANT', reason: UNRELATED_TEXT, title: 'No Proof of Loss details found' })
    expect(v.detail).toBe('Beacon read the text in this file, but the extracted text does not match a Proof Of Loss.')
  })

  it('marks a file with no legible text as unreadable', () => {
    const v = assessRelevance({ read: { text: '', hasTextLayer: false, reason: 'OCR_LOW_CONFIDENCE' }, docType: 'REPAIR_ESTIMATE' })
    expect(v).toMatchObject({ status: 'IRRELEVANT', reason: UNREADABLE, title: 'No repair estimate details found' })
  })

  it('never flags Photos for missing text', () => {
    const v = assessRelevance({ read: { text: '', hasTextLayer: false, reason: 'OCR_LOW_CONFIDENCE' }, docType: 'PHOTOS' })
    expect(v.status).toBe('UNKNOWN')
  })
})
