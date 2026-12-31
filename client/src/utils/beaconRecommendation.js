import { formatMoney } from '@/utils/format.js'

/*
 * Beacon's accept / review / reject recommendation for one reviewed document,
 * worked out from the stored extraction run (no extra server call). It is an
 * indicator for the reviewer, never a decision.
 */

export const REC = { ACCEPT: 'ACCEPT', REVIEW: 'REVIEW', REJECT: 'REJECT' }

const AMOUNT_TOLERANCE = 0.1
const LOW_CONFIDENCE = 0.8

const hasValue = (f) => f && f.value !== null && f.value !== undefined && f.value !== ''
const pct = (n) => `${Math.round(n * 100)}%`

const dateFmtUtc = new Intl.DateTimeFormat('en-IN', { year: 'numeric', month: 'short', day: 'numeric', timeZone: 'UTC' })

/**
 * Display text for a date-only extracted field. Beacon stores a loss date that
 * has no time of day as UTC noon (or midnight), so formatting it in local time
 * shifts it (22 Dec 12:00 UTC is 5:30 pm in IST). Such values are formatted in
 * UTC without a time. Returns null for a value that carries a real time of day.
 */
export function formatDateOnly(value) {
  if (!value) return null
  const s = String(value)
  const plain = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s)
  if (plain) return dateFmtUtc.format(new Date(Date.UTC(+plain[1], +plain[2] - 1, +plain[3])))
  const d = new Date(s)
  if (Number.isNaN(d.getTime())) return null
  const dateOnly = d.getUTCMinutes() === 0 && d.getUTCSeconds() === 0 && (d.getUTCHours() === 12 || d.getUTCHours() === 0)
  return dateOnly ? dateFmtUtc.format(d) : null
}

/** Document-type-specific check template: heading, smart field labels, extra rows. */
const BILL_LABELS = { estimated_loss: 'Bill total', document_number: 'Bill / Invoice #', document_date: 'Bill date', vendor_name: 'Hospital / Provider', amount: 'Total' }
const TEMPLATES = {
  REPAIR_ESTIMATE: {
    name: 'Repair estimate',
    labels: { estimated_loss: 'Estimated repair total', document_number: 'Estimate #', document_date: 'Estimate date', vendor_name: 'Garage / Workshop', amount: 'Total' },
    extras: ['document_number', 'document_date', 'vendor_name'],
  },
  PROOF_OF_LOSS: {
    name: 'Proof of loss',
    labels: { estimated_loss: 'Claimed amount', loss_location: 'Loss location', insured_name: 'Insured declaration / name', amount: 'Amount' },
    extras: ['loss_location', 'insured_name'],
  },
  MEDICAL_REPORT: { name: 'Medical / hospital bill', labels: BILL_LABELS, extras: ['document_number', 'document_date', 'vendor_name'] },
  INVOICE: { name: 'Medical / hospital bill', labels: BILL_LABELS, extras: ['document_number', 'document_date', 'vendor_name'] },
}
const DEFAULT_LABELS = { vendor_name: 'Issued by', amount: 'Amount' }

/** Label for an extracted field, tailored to the document type. */
export const fieldLabel = (docType, f) => TEMPLATES[docType]?.labels[f.key] ?? DEFAULT_LABELS[f.key] ?? f.label

const chip = (tone, text) => ({ tone, text })

/**
 * @returns {{ level: 'ACCEPT'|'REVIEW'|'REJECT', title: string, heading: string|null, reason: string, chips: {tone:'ok'|'warn'|'bad', text:string}[] } | null}
 */
export function beaconRecommendation({ document, run }) {
  if (!run) return null
  const result = run.result || {}
  const docType = document?.doc_type
  const tpl = TEMPLATES[docType]
  const heading = tpl ? `${tpl.name} check` : null
  const isPhoto = docType === 'PHOTOS'
  const fields = result.fields || []
  const byKey = Object.fromEntries(fields.map((f) => [f.key, f]))
  const alerts = (result.imageFraudAlerts || []).filter((a) => !a.documentId || a.documentId === document?.id)
  const out = (level, title, reason, chips = []) => ({ level, title, heading, reason, chips })
  const label = (f) => fieldLabel(docType, f)

  // Reject: unreadable, unrelated, or high risk.
  if (run.status === 'FAILED') return out(REC.REJECT, 'Recommend: Reject', 'Beacon could not read this document.')
  if (result.relevance?.status === 'IRRELEVANT' || result.relevance?.relevance === 'IRRELEVANT') {
    return out(REC.REJECT, 'Recommend: Reject', 'This file does not look like the document type it was filed as.')
  }
  if (alerts.some((a) => a.riskLevel === 'HIGH')) return out(REC.REJECT, 'Recommend: Reject', 'Beacon image forensics found high-risk indicators on this file.')

  const chips = []
  if (alerts.length) chips.push(chip('warn', 'Forensics indicator: check by eye'))

  if (isPhoto) {
    // A photo has no text fields to match; the forensics scan is the check.
    if (chips.length) return out(REC.REVIEW, 'Recommend: Review carefully', 'Photo needs a closer look.', chips)
    return out(REC.ACCEPT, 'Recommend: Accept', 'Photo looks valid.')
  }

  const read = fields.filter(hasValue)
  if (read.length === 0) return out(REC.REVIEW, 'Recommend: Review carefully', 'Beacon found no claim fields in this document.', [...chips, chip('bad', tpl ? `No claim fields found: not a ${tpl.name}?` : 'No claim fields found')])

  let bad = 0
  const addBad = (text) => (bad++, chips.push(chip('bad', text)))

  const policy = byKey.policy_number
  if (hasValue(policy)) {
    if (policy.matchesCurrent) chips.push(chip('ok', `Policy ${policy.value}`))
    else addBad(`Policy ${policy.value} ≠ ${policy.currentValue || 'record'}`)
  } else addBad('Policy number missing')

  const amountLabel = tpl?.labels.amount ?? DEFAULT_LABELS.amount
  const amount = byKey.estimated_loss
  if (hasValue(amount)) {
    const claimed = Number(amount.currentValue)
    const stated = Number(amount.value)
    if (!amount.valid) addBad(`${amountLabel} invalid`)
    else if (!Number.isFinite(claimed) || claimed <= 0 || Math.abs(stated - claimed) / claimed <= AMOUNT_TOLERANCE) chips.push(chip('ok', `${amountLabel} ${formatMoney(stated)}`))
    else addBad(`${amountLabel} ${formatMoney(stated)} vs claimed ${formatMoney(claimed)}`)
  } else addBad(`${amountLabel} missing`)

  const date = byKey.loss_date
  if (hasValue(date)) {
    const shown = formatDateOnly(date.value)
    if (!date.valid) addBad(`Date invalid${date.issue ? `: ${date.issue}` : ''}`)
    else if (date.currentValue && !date.matchesCurrent) addBad(`Date${shown ? ` ${shown}` : ''} ≠ claim date`)
    else chips.push(chip('ok', `Date ${shown ?? 'matches'}`))
  } else addBad('Date missing')

  // Template rows beyond the three claim-matching checks: shown only when they need attention.
  for (const key of tpl?.extras ?? []) {
    const f = byKey[key]
    if (!hasValue(f)) chips.push(chip('warn', `${label({ key, label: key })} not found`))
    else if (f.valid === false) chips.push(chip('warn', `${label(f)}: ${f.issue || 'looks wrong'}`))
  }

  const confidences = read.map((f) => f.confidence).filter((c) => typeof c === 'number' && c < LOW_CONFIDENCE)
  const fallback = (result.notes || []).some((n) => /read by Beacon.s own rules instead/i.test(n))
  const confirm = confidences.length > 0 || fallback
  if (confidences.length) chips.push(chip('warn', `Verify readings (${pct(Math.min(...confidences))} confidence)`))
  else if (fallback) chips.push(chip('warn', 'Verify readings (fallback reader)'))

  if (bad > 0 || alerts.length) return out(REC.REVIEW, 'Recommend: Review carefully', bad ? 'Some details do not match the claim.' : 'Photo evidence needs a closer look.', chips)
  if (confirm) return out(REC.ACCEPT, 'Recommend: Accept (confirm readings)', 'Policy, amount and date match the claim; confirm the readings.', chips)
  return out(REC.ACCEPT, 'Recommend: Accept', 'Policy, amount and date match the claim.', chips)
}
