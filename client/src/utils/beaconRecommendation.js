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

/**
 * @returns {{ level: 'ACCEPT'|'REVIEW'|'REJECT', title: string, reason: string, checks: string[] } | null}
 */
export function beaconRecommendation({ document, run }) {
  if (!run) return null
  const result = run.result || {}
  const isPhoto = document?.doc_type === 'PHOTOS'
  const fields = result.fields || []
  const byKey = Object.fromEntries(fields.map((f) => [f.key, f]))
  const alerts = (result.imageFraudAlerts || []).filter((a) => !a.documentId || a.documentId === document?.id)

  // Reject: unreadable, unrelated, or high risk.
  if (run.status === 'FAILED') {
    return { level: REC.REJECT, title: 'Recommend: Reject', reason: 'Beacon could not read this document.', checks: [] }
  }
  if (result.relevance?.status === 'IRRELEVANT' || result.relevance?.relevance === 'IRRELEVANT') {
    return { level: REC.REJECT, title: 'Recommend: Reject', reason: 'This file does not look like the document type it was filed as.', checks: [] }
  }
  const high = alerts.find((a) => a.riskLevel === 'HIGH')
  if (high) {
    return { level: REC.REJECT, title: 'Recommend: Reject', reason: 'Beacon image forensics found high-risk indicators on this file.', checks: [] }
  }

  const checks = []
  if (alerts.length) checks.push('Beacon image forensics raised an indicator on this file. Check it by eye.')

  if (isPhoto) {
    // A photo has no text fields to match; the forensics scan is the check.
    if (checks.length) return { level: REC.REVIEW, title: 'Recommend: Review carefully', reason: 'Photo needs a closer look.', checks }
    return { level: REC.ACCEPT, title: 'Recommend: Accept', reason: 'Photo looks valid.', checks: [] }
  }

  const read = fields.filter(hasValue)
  if (read.length === 0) {
    return { level: REC.REVIEW, title: 'Recommend: Review carefully', reason: 'Beacon could not read any claim fields.', checks: [...checks, 'Read the document by eye; no values were extracted.'] }
  }

  const matched = []

  const policy = byKey.policy_number
  if (hasValue(policy)) {
    if (policy.matchesCurrent) matched.push(`Policy ${policy.value}`)
    else checks.push(`Policy number ${policy.value} does not match the policy record${policy.currentValue ? ` (${policy.currentValue})` : ''}.`)
  } else {
    checks.push('Policy number was not found on the document.')
  }

  const amount = byKey.estimated_loss
  if (hasValue(amount)) {
    const claimed = Number(amount.currentValue)
    const stated = Number(amount.value)
    if (!amount.valid) checks.push(`Amount "${amount.value}" is not a valid amount.`)
    else if (!Number.isFinite(claimed) || claimed <= 0) matched.push(`amount ${formatMoney(stated)}`)
    else if (Math.abs(stated - claimed) / claimed <= AMOUNT_TOLERANCE) matched.push(`amount ${formatMoney(stated)}`)
    else checks.push(`Amount ${formatMoney(stated)} differs from the claimed ${formatMoney(claimed)} by more than 10%.`)
  } else {
    checks.push('Loss amount was not found on the document.')
  }

  const date = byKey.loss_date
  if (hasValue(date)) {
    if (!date.valid) checks.push(`Loss date: ${date.issue || 'not a valid date'}.`)
    else if (date.currentValue && !date.matchesCurrent) checks.push('Loss date differs from the date on the claim.')
    else matched.push('date')
  } else {
    checks.push('Loss date was not found on the document.')
  }

  for (const f of read) {
    if (f.valid === false && !['policy_number', 'estimated_loss', 'loss_date'].includes(f.key)) checks.push(`${f.label}: ${f.issue || 'looks wrong'}.`)
  }
  const low = read.filter((f) => typeof f.confidence === 'number' && f.confidence < LOW_CONFIDENCE)
  if (low.length) checks.push(`Low confidence (under ${pct(LOW_CONFIDENCE)}): ${low.map((f) => f.label).join(', ')}.`)
  if ((result.notes || []).some((n) => /read by Beacon.s own rules instead/i.test(n))) checks.push('Read by Beacon’s fallback rules rather than the language model.')

  if (checks.length) return { level: REC.REVIEW, title: 'Recommend: Review carefully', reason: 'Double-check:', checks }

  const parts = matched.length > 1 ? `${matched.slice(0, -1).join(', ')}, and ${matched.at(-1)}` : matched[0]
  return { level: REC.ACCEPT, title: 'Recommend: Accept', reason: `${parts} match the claim.`, checks: [] }
}
