/**
 * Field extraction for Indian claim paperwork.
 *
 * Indian documents are unusually good candidates for deterministic extraction
 * because the identifiers are checksummed, fixed-width formats defined by
 * statute: PAN, GSTIN, IFSC, vehicle registration. A regex that respects the
 * structure beats a language model on these — it is exact, it cannot
 * hallucinate a plausible-looking PAN, and it costs nothing to run.
 *
 * Every value returned is a PROPOSAL carrying the text it came from, so a
 * Document Reviewer confirms against the source rather than trusting a number.
 */

/** Aadhaar is deliberately absent. Capturing it creates a UIDAI compliance
 *  burden this system is not built for, and no claim decision needs it. If a
 *  document contains one it is masked on sight, never extracted. */
export const AADHAAR_LIKE = /\b[2-9]\d{3}\s?\d{4}\s?\d{4}\b/g

const PATTERNS = {
  // Fifth character is the holder's surname initial; 4th encodes holder type.
  pan: { re: /\b([A-Z]{5}[0-9]{4}[A-Z])\b/g, label: 'PAN' },
  // 2-digit state code, PAN, entity number, 'Z', checksum.
  gstin: { re: /\b(\d{2}[A-Z]{5}\d{4}[A-Z][0-9A-Z]Z[0-9A-Z])\b/g, label: 'GSTIN' },
  // 4-letter bank code, mandatory 0, 6-char branch code.
  ifsc: { re: /\b([A-Z]{4}0[A-Z0-9]{6})\b/g, label: 'IFSC' },
  // Modern series: MH12AB1234. Spaces and hyphens are common in print.
  vehicle: { re: /\b([A-Z]{2}[\s-]?\d{1,2}[\s-]?[A-Z]{1,3}[\s-]?\d{4})\b/g, label: 'Vehicle registration' },
  cin: { re: /\b([LU]\d{5}[A-Z]{2}\d{4}[A-Z]{3}\d{6})\b/g, label: 'CIN' },
  pincode: { re: /\b([1-9]\d{5})\b/g, label: 'PIN code' },
}

// ---------------------------------------------------------------------------
// Text clean-up and line helpers
// ---------------------------------------------------------------------------

/**
 * PDF and OCR text made regular: one kind of hyphen, no no-break spaces, and
 * the bullet characters OCR substitutes for "•" (« ¢ ») treated as separators.
 */
export function normalizeDocText(raw) {
  return String(raw ?? '')
    .replace(/\r\n?/g, '\n')
    .replace(/[\u00a0\u2007\u202f]/g, ' ')
    .replace(/[\u2010\u2011\u2012\u2212]/g, '-')
}

/** Where a value ends on its line: a column gap, a tab, or a bullet/dash separator. */
const VALUE_END = /\s{2,}|\t|\s[«»•·|¢+]\s|\s[—–]\s/
const cutValue = (s) => {
  const m = VALUE_END.exec(s)
  return (m ? s.slice(0, m.index) : s).trim()
}
/** The columns of a line, split at column gaps (two or more spaces, or a tab). */
const columns = (line) => line.split(/\s{2,}|\t/).map((c) => c.trim()).filter(Boolean)
const clip = (s, n = 200) => String(s).trim().replace(/\s+/g, ' ').slice(0, n)
const hasDigit = (s) => /\d/.test(s)
const field = (value, evidence, confident = true) => ({ value, evidence: clip(evidence), confident })

/**
 * Finds `label` on a line and returns the text after it: on the same line, or
 * (when the label ends its line) on the next line. `accept` turns that text
 * into a value or null. Returns the first line where a value is accepted.
 */
function afterLabel(lines, label, accept, { nextLine = true } = {}) {
  const re = new RegExp(label.source, label.flags.includes('g') ? label.flags : `${label.flags}g`)
  for (let i = 0; i < lines.length; i += 1) {
    re.lastIndex = 0
    for (const m of lines[i].matchAll(re)) {
      const rest = lines[i].slice(m.index + m[0].length).replace(/^[\s:.\-#=]+/, '')
      if (rest) {
        const v = accept(rest, { line: lines[i], next: lines[i + 1] ?? '' })
        if (v != null) return field(v, lines[i])
      } else if (nextLine && lines[i + 1]) {
        const v = accept(lines[i + 1].trim(), { line: lines[i + 1], next: lines[i + 2] ?? '' })
        if (v != null) return field(v, `${lines[i].trim()} ${lines[i + 1].trim()}`)
      }
    }
  }
  return null
}

/**
 * The table-header layout: a row of labels, and the values on the row below
 * ("POLICYHOLDER / INSURED   POLICY NUMBER" over "Alice Thornton   HP-MOT-1").
 * Returns the cell under the header cell that matches `label`.
 */
function underHeader(lines, label, accept) {
  for (let i = 0; i + 1 < lines.length; i += 1) {
    const head = columns(lines[i])
    const k = head.findIndex((c) => label.test(c) && c.replace(label, '').replace(/[\s/&,]+/g, '').length <= 24)
    if (k === -1) continue
    const below = columns(lines[i + 1])
    const cell = below.length === head.length ? below[k] : k === 0 ? below[0] : null
    if (!cell) continue
    const v = accept(cell, { line: lines[i + 1], next: lines[i + 2] ?? '' })
    if (v != null) return field(v, `${lines[i].trim()} / ${lines[i + 1].trim()}`, false)
  }
  return null
}

// ---------------------------------------------------------------------------
// Amounts
// ---------------------------------------------------------------------------

const NUM = String.raw`\d{1,3}(?:,\d{2,3})+(?:\.\d{1,2})?|\d+(?:\.\d{1,2})?`
/**
 * Amounts as they actually appear on bills, in five forms:
 *   1. currency-marked           ₹12,000.00 / Rs. 12,000/- / INR 12000 / $1,840.50
 *   2. ₹ as OCR misreads it      ¥12,000.00 / %12,000.00 (only when glued to the digits)
 *   3. comma-grouped             1,20,000.00 (lakh) and 120,000.00 (thousand)
 *   4. bare two-decimal          18400.00
 *   5. rupee-suffixed            12000/- / 12000 INR
 * Requiring a currency mark, a comma or a two-decimal tail keeps GSTINs, bill
 * numbers, PIN codes, phone numbers and dates out of the candidate list.
 */
const AMOUNT = new RegExp(
  [
    String.raw`(?:₹|(?<![a-z])(?:rs\.?|inr|usd|us\$|r\$)|\$|£|€)\s*(${NUM})(?:\s*\/-)?`,
    String.raw`[¥%€](${NUM})`,
    String.raw`\b(\d{1,3}(?:,\d{2,3})+(?:\.\d{1,2})?)\b`,
    String.raw`\b(\d{3,9}\.\d{2})\b`,
    String.raw`\b(\d{3,9})\s*(?:\/-|inr\b|rupees\b)`,
  ].join('|'),
  'gi',
)

/** The line states the payable total. */
const STRONG_TOTAL =
  /grand\s+total|total\s+(?:estimated\s+)?(?:repair\s+)?(?:cost|amount|estimate|charges)|total\s+claim(?:ed)?(?:\s+loss)?\s+amount|total\s+(?:bill|invoice)(?:\s+amount)?|(?:bill|invoice|estimate)\s+(?:total|amount)|net\s+(?:amount\s+)?payable|(?:total\s+)?amount\s+payable|total\s+payable|total\s+due|balance\s+due|final\s+(?:amount|bill)|claim(?:ed)?\s+amount|amount\s+claimed|total\s+loss|loss\s+amount|estimated\s+loss|total\s+estimated|net\s+amount/i
/** These amounts are parts of a total, or not claim amounts at all. */
const NOT_A_TOTAL =
  /sub\s*-?\s*total|taxable|\btax\s+amount|\b[csi]?gst\s*(?:@|\d|amount|$)|\bvat\b|discount|advance|deposit|amount\s+paid|\bpaid\b|received|sum\s+insured|insured\s+(?:value|amount)|\bidv\b|policy\s+limit|deductible|excess|co-?pay|per\s+(?:hr|hour|day|unit)|\/\s*(?:hr|hour|day)\b|@|\brate\b|unit\s+price|\bqty\b/i

function lineWeight(line) {
  if (STRONG_TOTAL.test(line)) return /sub\s*-?\s*total|sum\s+insured|insured\s+(?:value|amount)/i.test(line) ? -3 : 6
  let w = 0
  if (/\btotal\b/i.test(line)) w += 3
  if (/estimate|repair\s+cost|claim/i.test(line)) w += 2
  if (NOT_A_TOTAL.test(line)) w -= 4
  return w
}

const toAmount = (s) => Number(String(s).replace(/,/g, ''))

/** Every amount on a line: its value, the digits as printed, and whether a real currency mark preceded it. */
function amountsIn(line) {
  const out = []
  AMOUNT.lastIndex = 0
  for (const m of line.matchAll(AMOUNT)) {
    const raw = m[1] ?? m[2] ?? m[3] ?? m[4] ?? m[5]
    const value = toAmount(raw)
    if (Number.isFinite(value) && value > 0 && value < 1e10) out.push({ value, raw, marked: m[1] !== undefined })
  }
  return out
}

/**
 * Picks the amount most likely to be the claimable total. A hospital bill
 * carries a dozen figures; the one that matters sits beside "Total" or "Net
 * Payable", not beside "CGST" or "Sum Insured".
 */
export function extractAmount(rawText) {
  const lines = normalizeDocText(rawText).split('\n').filter((l) => l.trim())
  const candidates = []
  let carry = null
  for (const line of lines) {
    const weight = lineWeight(line)
    const amounts = amountsIn(line)
    if (!amounts.length) {
      // "TOTAL" in one cell, the figure on the next line (common in OCR of tables).
      carry = weight >= 3 ? { weight: weight - 1, label: line.trim() } : null
      continue
    }
    const w = carry && weight <= 0 ? carry.weight : weight
    const evidence = carry && weight <= 0 ? `${carry.label} ${line.trim()}` : line.trim()
    for (const a of amounts) candidates.push({ ...a, weight: w, line: evidence })
    carry = null
  }
  if (!candidates.length) return null
  // Highest hinted weight wins; ties break on the larger amount, since a total
  // is never smaller than its components.
  candidates.sort((a, b) => b.weight - a.weight || b.value - a.value)
  const best = candidates[0]
  const value = correctRupeeMisread(best, candidates, lines)
  return { value, evidence: clip(best.line), confident: best.weight >= 3 }
}

/**
 * OCR models trained on English have no ₹ glyph and often read it as a digit
 * glued to the figure: "₹12,000.00" becomes "312,000.00". When the total has
 * no currency mark of its own, and dropping its first digit gives exactly the
 * sum of the itemised rows, or an amount the document states elsewhere, that
 * is the figure the document prints.
 */
function correctRupeeMisread(best, candidates, lines) {
  if (best.marked || best.weight < 3) return best.value
  const raw = best.raw.replace(/^\d/, '').replace(/^,/, '')
  if (!/^\d/.test(raw)) return best.value
  const alt = toAmount(raw)
  if (!(alt > 0) || alt === best.value) return best.value
  const near = (a, b) => Math.abs(a - b) <= Math.max(1, b * 0.005)
  // Rows of an itemised table: "3  Basecoat paint ... 2,200.00" — the last figure on the row.
  const rows = lines.filter((l) => /^\s*\d{1,3}[.)]?\s+\S/.test(l)).map((l) => amountsIn(l).at(-1)?.value).filter(Boolean)
  const rowSum = rows.reduce((s, v) => s + v, 0)
  if (rows.length >= 2) {
    if (near(rowSum, alt)) return alt
    // One row misread too (a lost decimal point): a total many times its own
    // rows is implausible, while the corrected one sits where taxes or a
    // discount would put it.
    if (best.value > 3 * rowSum && alt >= rowSum * 0.9 && alt <= rowSum * 1.5) return alt
  }
  const elsewhere = candidates.some((c) => c !== best && near(c.value, alt)) && !candidates.some((c) => c !== best && near(c.value, best.value))
  return elsewhere ? alt : best.value
}

// ---------------------------------------------------------------------------
// Dates
// ---------------------------------------------------------------------------

const MONTHS = { jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12 }
const monthOf = (name) => {
  const n = name.toLowerCase()
  if (n.length > 3 && !/^(?:january|february|march|april|june|july|august|sept?(?:ember)?|october|november|december)$/.test(n)) return null
  return MONTHS[n.slice(0, 3)] ?? null
}

function isoDate(y, m, d) {
  let year = Number(y)
  if (year < 100) year += 2000
  const month = Number(m)
  const day = Number(d)
  if (year < 1900 || year > 2100 || month < 1 || month > 12 || day < 1 || day > 31) return null
  const date = new Date(Date.UTC(year, month - 1, day))
  if (date.getUTCDate() !== day) return null // 31 April, 30 February...
  return date.toISOString().slice(0, 10)
}

const DATE_FORMS = [
  // 2026-12-23, 2026/12/23
  { re: /\b(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})\b/, read: (m) => isoDate(m[1], m[2], m[3]) },
  // 23-12-2026, 23/12/2026, 23.12.26; 12/23/2026 when the order can only be month first.
  {
    re: /\b(\d{1,2})[-/.](\d{1,2})[-/.](\d{4}|\d{2})\b/,
    read: (m) => {
      const a = Number(m[1])
      const b = Number(m[2])
      return b > 12 && a <= 12 ? isoDate(m[3], a, b) : isoDate(m[3], b, a)
    },
  },
  // 23 Dec 2026, 23rd December, 2026, 23-Dec-26, 2nd of August 2026
  {
    re: /\b(\d{1,2})(?:st|nd|rd|th)?[\s\-.,/]*(?:of\s+)?([A-Za-z]{3,9})\.?[\s\-.,/]*(\d{4}|\d{2})\b/,
    read: (m) => (monthOf(m[2]) ? isoDate(m[3], monthOf(m[2]), m[1]) : null),
  },
  // Dec 23, 2026, December 23 2026
  {
    re: /\b([A-Za-z]{3,9})\.?\s+(\d{1,2})(?:st|nd|rd|th)?,?\s+(\d{4})\b/,
    read: (m) => (monthOf(m[1]) ? isoDate(m[3], monthOf(m[1]), m[2]) : null),
  },
]

/**
 * The first date in `text`, as YYYY-MM-DD. Indian convention is DD/MM/YYYY:
 * 03/04/2026 is 3 April, not 4 March — the single most consequential
 * assumption here, since a misread loss date can move a claim in or out of
 * the policy period. A date can only be read month-first when it cannot be
 * day-first (12/23/2026).
 */
export function parseIndianDate(text) {
  const s = String(text ?? '')
  let best = null
  for (const form of DATE_FORMS) {
    const re = new RegExp(form.re.source, 'g')
    for (const m of s.matchAll(re)) {
      const value = form.read(m)
      if (value && (!best || m.index < best.index)) best = { index: m.index, value }
      if (value) break
    }
  }
  return best?.value ?? null
}

const dateValue = (rest) => parseIndianDate(rest)

/** A date written before its label ("23 Dec 2026" above or left of "Date Signed"). */
function dateBeforeLabel(lines, label) {
  for (let i = 0; i < lines.length; i += 1) {
    const m = label.exec(lines[i])
    if (!m) continue
    if (lines[i].slice(m.index + m[0].length).trim()) continue
    const before = parseIndianDate(lines[i].slice(0, m.index)) ?? (i > 0 ? parseIndianDate(lines[i - 1]) : null)
    if (before) return field(before, `${lines[i - 1]?.trim() ?? ''} ${lines[i].trim()}`)
  }
  return null
}

// ---------------------------------------------------------------------------
// Labels
// ---------------------------------------------------------------------------

const LOSS_DATE_LABEL =
  /date\s*(?:&|and)?\s*(?:time\s+)?of\s+(?:the\s+)?(?:loss|accident|incident|admission|event|occurrence|damage|injury|theft|hospitali[sz]ation)|(?:loss|accident|incident|admission|occurrence)\s+date|admitted\s+on|occurred\s+on/i
const DOC_DATE_LABEL =
  /(?:estimate|invoice|bill|receipt|quotation|statement|report|issue|document)\s+date|date\s+of\s+(?:issue|invoice|bill|estimate|report)|issued\s+on|\bdated\s*[:\-]|(?:^|\s)date\s*:/i
const DOC_DATE_BEFORE = /date\s+(?:signed|issued)$/i
const INCIDENT_WORDS = /incident|accident|loss|damage|occurred|happened|collision|collided|scrape|grazed|fire|flood|theft|stolen|burst|injur|admitted/i
const NOT_INCIDENT_DATE = /estimate\s+date|invoice|bill\s+date|dated|issued|valid|signed|statement\s+date|inspected|photograph|active|term|from\s+\d/i

// The number must start with a digit: "HP-MOT-" at a line end followed by the word "LOSS" is not one.
const POLICY_HP = /\b[Hh][Pp]\s*[-–]\s*([A-Za-z0-9]{3})\s*[-–]\s*(\d[0-9OIlS]{3,9})\b/
const POLICY_LABEL = /\b(?:policy|pol\.?)\s*(?:no\.?|number|num|#)(?:\s*(?:&|and)\s*term)?/i
const POLICY_HEADER = /\bpolicy\s*(?:no\.?|number|#)\b/i

// Its own number, not a reference to another document ("Repair Estimate Reference EST-..." on a proof of loss).
const DOC_NO_LABEL = /\b(?:estimate|invoice|bill|receipt|quotation|quote|job\s*card|statement|document|voucher)\s*(?:no\.?|number|num|#)/i
const INVOICE_NO_LABEL = /\b(?:invoice|bill|receipt)\s*(?:no\.?|number|#)/i
const CLAIM_NO_LABEL = /\bclaim\s*(?:no\.?|number|#)/i
const FIR_LABEL = /\b(?:f\.?i\.?r\.?|first\s+information\s+report)\s*(?:no\.?|number|#)?/i

const NAME_LABEL =
  /\b(?:policy\s*holder\s*\/\s*insured\s+name|name\s+of\s+(?:the\s+)?(?:insured|policy\s*holder|patient|claimant|proposer)|(?:insured|policy\s*holder|patient|claimant|customer|proposer|owner)(?:'s)?\s+name|signature\s+of\s+(?:the\s+)?insured|insured|policy\s*holder|patient|claimant)\b/i
const NAME_HEADER = /\b(?:policy\s*holder|insured|patient|claimant)\b/i
const NAME_STOP = /\b(?:name|policy|number|insured|insurance|vehicle|property|e-?mail|address|details|asset|identifier|declaration|signature|date|sum|amount|no|id|risk|location|term|plan|period|value|cover|company|limited|ltd|registered|phone|mobile|age|gender)\b/i
const NAME_VALUE = /^(?:(?:Mr|Mrs|Ms|Miss|Dr|Shri|Smt|Kum)\.?\s+)?[A-Z][A-Za-z'.-]*(?:\s+[A-Z][A-Za-z'.-]*){0,4}/

const LOCATION_LABEL =
  /\b(?:location\s+of\s+(?:the\s+)?(?:loss|accident|incident|occurrence|damage)|(?:loss|accident|incident)\s+location|place\s+of\s+(?:the\s+)?(?:loss|accident|incident|occurrence)|address\s+of\s+(?:the\s+)?(?:loss|risk|incident)|risk\s+(?:location|address)|loss\s+address)\b/i

const ASSET_LABEL =
  /\b(?:insured\s+(?:property|vehicle|asset|item)(?:\s*\/\s*(?:vehicle|property|asset|risk))?|vehicle\s+(?:details|description|make\s*(?:&|and|\/)\s*model)|make\s*(?:&|and|\/)\s*model|damaged\s+(?:property|item|vehicle)|property\s+(?:insured|damaged)|asset\s+description)\b/i

const DESCRIPTION_LABEL =
  /\b(?:statement\s+of\s+(?:the\s+)?(?:incident|loss|accident|claim)(?:\s*(?:&|and)\s*(?:loss|damage))?|description\s+of\s+(?:the\s+)?(?:loss|incident|accident|damage|event)|(?:incident|accident|loss)\s+(?:description|details|narrative)|damage\s+assessment|nature\s+of\s+(?:the\s+)?(?:loss|damage|illness|injury)|cause\s+of\s+(?:the\s+)?(?:loss|damage)|brief\s+(?:description|history)|circumstances\s+of\s+(?:the\s+)?(?:loss|accident)|history\s+of\s+present\s+illness|diagnosis|chief\s+complaints?)\b/i

const VENDOR_LABEL = /\b(?:garage|workshop|repairer|vendor|supplier|dealer|hospital|clinic|service\s+cent(?:er|re)|issued\s+by|billed\s+by|prepared\s+by)\s*(?:name)?\s*[:\-]\s*/i
const ENTITY =
  /\b(?:garage|motors|auto(?:mobiles?)?\s*(?:works|care|services?|centre|center)|(?:motor|collision|body|car|engineering|repair)\s+works|automobiles|workshop|collision\s+cent(?:er|re)|body\s*shop|service\s+(?:cent(?:er|re)|station)|car\s+care|hospitals?|clinic|medical\s+(?:cent(?:er|re)|college)|nursing\s+home|health\s*care|diagnostics?|pharmacy|laborator(?:y|ies)|enterprises|traders|pvt\.?\s*ltd\.?|private\s+limited|llp|inc\.?|llc)(?=\W|$)/i
const NOT_VENDOR = /insur|policy|claim|statement|proof\s+of\s+loss|declaration|signature|authori[sz]ed\s+estimator|sworn|beneficiary|patient|bank/i

// ---------------------------------------------------------------------------
// Field readers
// ---------------------------------------------------------------------------

/**
 * A reference number at the start of `rest`. One that ends in a hyphen was
 * wrapped ("EST-2026-" here, "48210" on the next line, often in another
 * column): the digits that continue it are joined back on.
 */
const identifierValue = (rest, { next = '' } = {}) => {
  const m = /^#?\s*([A-Z0-9][A-Z0-9/\-]{2,30})/i.exec(rest)
  if (!m || !hasDigit(m[1])) return null
  if (/-$/.test(m[1])) {
    const tail = [next.trim(), ...columns(next)].map((c) => /^(\d[A-Z0-9]{1,15})\b/i.exec(c)?.[1]).find(Boolean)
    if (tail) return `${m[1]}${tail}`
  }
  return m[1].replace(/-+$/, '')
}

function policyNumber(lines, text) {
  const hp = POLICY_HP.exec(text)
  if (hp) {
    // OCR swaps look-alike characters: letters in the line code, digits in the number.
    const code = hp[1].toUpperCase().replace(/0/g, 'O').replace(/1/g, 'I').replace(/5/g, 'S')
    const digits = hp[2].replace(/[Oo]/g, '0').replace(/[Il]/g, '1').replace(/S/g, '5')
    if (/^[A-Z]{3}$/.test(code)) {
      const line = lines.find((l) => l.includes(hp[2])) ?? hp[0]
      return field(`HP-${code}-${digits}`, line)
    }
  }
  const labelled = afterLabel(lines, POLICY_LABEL, (rest, ctx) => identifierValue(rest, ctx))
  if (labelled) return labelled
  return underHeader(lines, POLICY_HEADER, (cell) => identifierValue(cell))
}

function nameValue(rest) {
  const cell = cutValue(rest).replace(/[,(].*$/, '').trim()
  const m = NAME_VALUE.exec(cell)
  if (!m) return null
  const name = m[0].trim().replace(/[.,-]+$/, '')
  const words = name.split(/\s+/)
  if (words.length < 1 || name.length < 3 || name.length > 60 || NAME_STOP.test(name)) return null
  // One bare capitalised word is too weak to call a name unless it is all there is.
  if (words.length === 1 && cell.split(/\s+/).length > 1) return null
  return name
}

function insuredName(lines) {
  return afterLabel(lines, NAME_LABEL, (rest) => nameValue(rest)) ?? underHeader(lines, NAME_HEADER, (cell) => nameValue(cell))
}

function lossLocation(lines) {
  return afterLabel(lines, LOCATION_LABEL, (rest) => {
    const v = cutValue(rest).replace(/[.;]+$/, '')
    return v.length >= 3 && /[A-Za-z]/.test(v) ? v : null
  })
}

function assetValue(rest) {
  const v = rest
    .split(/\s{2,}|\t/)
    .map((c) => c.trim())
    .filter(Boolean)
    .join(', ')
    .replace(/\s[«»•·¢|+]\s/g, ', ')
    .replace(/[.;]+$/, '')
  return v.length >= 3 && /[A-Za-z]/.test(v) && !/^(?:\/|risk|identifier|location)\b/i.test(v) ? clip(v, 300) : null
}

function affectedAsset(lines) {
  const labelled = afterLabel(lines, ASSET_LABEL, (rest) => assetValue(rest))
  if (labelled) return labelled
  // "INSURED ASSET / RISK  IDENTIFIER / LOCATION" over the asset's own line.
  for (let i = 0; i + 1 < lines.length; i += 1) {
    if (/\binsured\s+(?:asset|property|vehicle)\b/i.test(lines[i]) && !/[a-z]{3}/.test(lines[i].replace(/\b(?:insured|asset|property|vehicle|risk|identifier|location)\b/gi, ''))) {
      const v = assetValue(lines[i + 1])
      if (v) return field(v, `${lines[i].trim()} / ${lines[i + 1].trim()}`, false)
    }
  }
  return null
}

const looksLikeHeading = (line) => {
  const t = line.trim()
  if (!t) return true
  if (!/[a-z]/.test(t) && /[A-Z]{3}/.test(t)) return true // ALL CAPS
  const words = t.split(/\s+/)
  return words.length <= 6 && !/[.:,;]$/.test(t) && words.every((w) => /^[A-Z&/(\-]/.test(w) || /^(?:of|and|the|in|on|for|to|&)$/.test(w))
}
const TABLE_HEADER = /^(?:line|item|s\.?\s*no|sr\.?|#|description|particulars|qty|sl\.?)\b/i
const TABLE_ROW = /^\d{1,3}\s+\S/

function lossDescription(lines) {
  const re = new RegExp(DESCRIPTION_LABEL.source, 'gi')
  for (let i = 0; i < lines.length; i += 1) {
    re.lastIndex = 0
    const m = re.exec(lines[i])
    if (!m) continue
    const label = m[0]
    const rest = lines[i].slice(m.index + label.length).replace(/^[\s:.\-]+/, '')
    const parts = []
    const sentence = !looksLikeHeading(rest) && (rest.length >= 20 || /[.!]$/.test(rest) || /^[a-z]/.test(rest))
    if (rest && sentence) parts.push(cutValue(rest).length >= 20 ? rest : rest.trim())
    // Short label value ("Diagnosis: Dengue fever"): keep the label for context.
    if (rest && !sentence && !looksLikeHeading(rest)) parts.push(`${label.replace(/\s+/g, ' ')}: ${cutValue(rest)}`)
    // A heading label ("Statement of Incident & Loss") or a sentence that runs on:
    // take the paragraph that follows, up to the next heading, table or blank line.
    const continues = !rest || looksLikeHeading(rest) || (sentence && !/[.!]$/.test(rest.trim()))
    for (let k = i + 1; continues && k < lines.length && k <= i + 8; k += 1) {
      const l = lines[k].trim()
      if (!l || TABLE_HEADER.test(l) || TABLE_ROW.test(l) || looksLikeHeading(l)) break
      parts.push(l)
      if (parts.join(' ').length > 700) break
    }
    let text = parts.join(' ').replace(/\s+/g, ' ').trim()
    if (text.length > 700) {
      const cut = text.slice(0, 700)
      text = cut.slice(0, Math.max(cut.lastIndexOf('. ') + 1, 200)).trim()
    }
    if (text.length >= 12) return field(text, `${lines[i].trim()} ${text}`.slice(0, 200))
  }
  return null
}

function vendorName(lines) {
  const labelled = afterLabel(lines, VENDOR_LABEL, (rest) => {
    const v = cutValue(rest).replace(/[.,;]+$/, '')
    return v.length >= 3 && /[A-Za-z]{2}/.test(v) && !NOT_VENDOR.test(v) ? v : null
  }, { nextLine: false })
  if (labelled) return labelled
  // A business name printed as a heading: "SHREE AUTO WORKS", "Apollo Speciality Hospital".
  const scan = (from, to, confident) => {
    for (let i = from; i < Math.min(to, lines.length); i += 1) {
      const line = lines[i]
      if (TABLE_ROW.test(line.trim())) continue
      for (let seg of line.split(/\s{2,}|\t|\s[«»•·|¢+]\s|\s[—–]\s/)) {
        seg = seg.split(/\b(?:date|estimate\s*(?:no|#)|policy|invoice\s*(?:no|#)|bill\s*(?:no|#)|gstin|phone|tel|e-?mail|mob(?:ile)?)\b/i)[0].trim()
        if (!seg || !ENTITY.test(seg) || NOT_VENDOR.test(seg)) continue
        const words = seg.split(/\s+/)
        if (words.length > 8 || words.length < 1 || /[.!?]$/.test(seg)) continue
        return field(seg.replace(/[,;:]+$/, ''), line, confident)
      }
    }
    return null
  }
  return scan(0, 12, true) ?? scan(12, lines.length, false)
}

function lossDate(lines) {
  const labelled = afterLabel(lines, LOSS_DATE_LABEL, dateValue)
  if (labelled) return labelled
  // Not labelled: a date in a sentence about the incident ("... a driveway scrape on 22 Dec 2026").
  for (const line of lines) {
    if (!INCIDENT_WORDS.test(line) || NOT_INCIDENT_DATE.test(line)) continue
    const d = parseIndianDate(line)
    if (d) return field(d, line, false)
  }
  return null
}

function documentDate(lines) {
  return afterLabel(lines, DOC_DATE_LABEL, dateValue) ?? dateBeforeLabel(lines, DOC_DATE_BEFORE)
}

function documentNumber(lines) {
  return afterLabel(lines, DOC_NO_LABEL, (rest, ctx) => identifierValue(rest, ctx))
}

/** Masks anything shaped like an Aadhaar before text is stored or shown. */
export function maskAadhaar(text) {
  return String(text).replace(AADHAAR_LIKE, (m) => `XXXX XXXX ${m.replace(/\s/g, '').slice(-4)}`)
}

/**
 * Reads claim fields from a document's text (PDF text layer or OCR).
 *
 * Every field is `{ value, evidence, confident }`: the value, the line it was
 * read from (so a reviewer can check it), and whether it came from an explicit
 * label (confident) or a layout heuristic (not confident). A field the
 * document does not state in a recognisable form is absent, never guessed.
 *
 * @returns {{identifiers: object[], fields: object, aadhaarPresent: boolean}}
 */
export function extractIndianFields(rawText) {
  const text = normalizeDocText(rawText)
  const aadhaarPresent = AADHAAR_LIKE.test(text)
  AADHAAR_LIKE.lastIndex = 0
  // OCR puts a blank line between most lines, so a blank line is not a
  // paragraph break; headings and table headers mark the boundaries instead.
  const lines = text.split('\n').filter((l) => l.trim())

  const identifiers = []
  const seen = new Set()
  for (const [key, { re, label }] of Object.entries(PATTERNS)) {
    for (const m of text.matchAll(re)) {
      const value = m[1].replace(/[\s-]/g, '')
      // A PAN is a substring of a GSTIN; report the richer identifier only.
      if (key === 'pan' && identifiers.some((i) => i.type === 'gstin' && i.value.includes(value))) continue
      const id = `${key}:${value}`
      if (seen.has(id)) continue
      seen.add(id)
      identifiers.push({ type: key, label, value })
    }
  }
  // Re-check PAN now that every GSTIN is known.
  const gstins = identifiers.filter((i) => i.type === 'gstin').map((i) => i.value)
  const filtered = identifiers.filter((i) => !(i.type === 'pan' && gstins.some((g) => g.includes(i.value))))

  const found = {
    policy_number: policyNumber(lines, text),
    insured_name: insuredName(lines),
    loss_date: lossDate(lines),
    loss_location: lossLocation(lines),
    loss_description: lossDescription(lines),
    affected_asset: affectedAsset(lines),
    estimated_loss: extractAmount(text),
    document_number: documentNumber(lines),
    document_date: documentDate(lines),
    vendor_name: vendorName(lines),
    invoice_number: afterLabel(lines, INVOICE_NO_LABEL, (rest, ctx) => identifierValue(rest, ctx)),
    claim_number: afterLabel(lines, CLAIM_NO_LABEL, (rest, ctx) => identifierValue(rest, ctx)),
    fir_number: afterLabel(lines, FIR_LABEL, (rest) => identifierValue(rest), { nextLine: false }),
  }
  const fields = Object.fromEntries(Object.entries(found).filter(([, v]) => v && v.value != null && v.value !== ''))
  return { identifiers: filtered, fields, aadhaarPresent }
}
