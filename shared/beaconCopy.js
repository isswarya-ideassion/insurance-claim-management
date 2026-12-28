import { humanize } from './constants.js'

/*
 * Wording for Beacon AI's "this file is not the document it was filed as"
 * notice, shared by the server (stored scan results, Auto-Pilot notes) and the
 * client (Review Document modal, one-click reject) so both always say the same
 * thing. The message names what a document of the submitted type should show
 * and why Beacon flagged this file, instead of one generic sentence for all.
 */

/** Why Beacon judged a file unrelated. */
export const RELEVANCE_REASONS = Object.freeze({
  /** Nothing legible: blurry, blank, a poor scan, or no printed text. */
  UNREADABLE: 'UNREADABLE',
  /** Text was read, and none of it fits the submitted document type. */
  UNRELATED_TEXT: 'UNRELATED_TEXT',
  /** Filed as a photo, but it is a screen capture, not a photograph of the loss. */
  SCREEN_CAPTURE: 'SCREEN_CAPTURE',
})
export const RELEVANCE_REASON_VALUES = Object.values(RELEVANCE_REASONS)

/** Per document type: the heading, and what such a document is expected to show. */
const TYPE_COPY = {
  CLAIM_FORM: { title: 'No claim form details found', expects: 'claimant and policy details, an incident description, or a signed declaration' },
  PROOF_OF_LOSS: { title: 'No Proof of Loss details found', expects: 'a claim declaration, loss statement, or policy/claim reference' },
  POLICE_REPORT: { title: 'No police report details found', expects: 'an FIR or complaint number, police station details, or an account of the incident' },
  REPAIR_ESTIMATE: { title: 'No repair estimate details found', expects: 'itemized repair costs, garage/vendor details, or estimate totals' },
  MEDICAL_REPORT: { title: 'No medical report details found', expects: 'patient details, a diagnosis or treatment summary, or a hospital/doctor reference' },
  INVOICE: { title: 'No invoice or bill details found', expects: 'a vendor or hospital name, a bill number, line items, or a bill total' },
  ID_PROOF: { title: 'No ID proof details found', expects: 'a name, an ID number, or an issuing authority' },
  DENIAL_LETTER: { title: 'No denial letter details found', expects: 'a claim reference, the decision, and the reasons for it' },
  OTHER: { title: 'No claim-related details found', expects: 'policy, claim, incident, or cost details related to this claim' },
}

const article = (word) => (/^[aeiou]/i.test(word) ? 'an' : 'a')

/** "Repair Estimate", or "document" when the type is unknown. */
export const docTypeLabel = (docType) => humanize(docType) || 'document'

/**
 * Which reason applies to a stored result. Results saved before reasons were
 * recorded carry only their detail sentence, so it is read from that.
 */
export function relevanceReasonOf({ reason, detail } = {}) {
  if (RELEVANCE_REASON_VALUES.includes(reason)) return reason
  const text = String(detail ?? '')
  if (/screen capture/i.test(text)) return RELEVANCE_REASONS.SCREEN_CAPTURE
  if (/read the text|extracted text/i.test(text)) return RELEVANCE_REASONS.UNRELATED_TEXT
  return RELEVANCE_REASONS.UNREADABLE
}

/**
 * The notice for one flagged file.
 *
 * @returns {{ title: string, message: string, detail: string, rejectionReason: string, comment: string }}
 *   title           heading of the notice
 *   message         what a document of this type should show (or, for photos, what is wrong)
 *   detail          the specific reason Beacon flagged this file
 *   rejectionReason saved when a reviewer rejects from the notice (shared with the claimant)
 *   comment         internal review comment saved with that rejection
 */
export function beaconDocumentCopy({ docType, reason } = {}) {
  const label = docTypeLabel(docType)
  const why = RELEVANCE_REASON_VALUES.includes(reason) ? reason : RELEVANCE_REASONS.UNREADABLE

  // Photos are visual evidence: never flagged for missing text, only for not being a photograph of the loss.
  if (docType === 'PHOTOS' || why === RELEVANCE_REASONS.SCREEN_CAPTURE) {
    const specific = 'it is a screen capture, not a photograph of the loss'
    return {
      title: 'Image does not appear to show claim-related damage',
      message: 'This file is a screen capture with no camera data, not a photograph of the damaged property or the loss scene.',
      detail: 'Photos are visual evidence, so Beacon does not look for text in them. This one was flagged because it was captured from a screen rather than taken with a camera.',
      rejectionReason: `Uploaded file does not match the required ${label} — ${specific}`,
      comment: `Rejected from the Beacon AI notice: filed as ${label}, but ${specific}.`,
    }
  }

  const known = TYPE_COPY[docType]
  const title = known?.title ?? `No ${label} details found`
  const message = known
    ? `Beacon AI could not detect ${known.expects} expected for ${article(label)} ${label}.`
    : `Beacon AI could not detect the details expected for ${article(label)} ${label}.`

  if (why === RELEVANCE_REASONS.UNRELATED_TEXT) {
    const specific = `the extracted text does not match ${article(label)} ${label}`
    return {
      title,
      message,
      detail: `Beacon read the text in this file, but ${specific}.`,
      rejectionReason: `Uploaded file does not match the required ${label} — ${specific}`,
      comment: `Rejected from the Beacon AI notice: ${specific}.`,
    }
  }
  const specific = 'the file could not be read clearly (it may be blurry, blank, a poor scan, or contain no text)'
  return {
    title,
    message,
    detail: 'The file could not be read clearly. It may be blurry, blank, a low-quality scan, or contain no text. If it is genuine, ask the claimant for a clearer copy.',
    rejectionReason: `Uploaded file does not match the required ${label} — ${specific}`,
    comment: `Rejected from the Beacon AI notice: ${specific}.`,
  }
}
