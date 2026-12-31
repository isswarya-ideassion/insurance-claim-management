import { afterAll, describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { deflateSync } from 'node:zlib'
import { fileURLToPath } from 'node:url'
import path from 'node:path'
import { extractPdfImages, extractPdfText } from '../../src/services/intelligence/pdfText.js'
import { readFileText } from '../../src/services/intelligence/documentIntelligence.service.js'
import { extractAmount, extractIndianFields, parseIndianDate } from '../../src/services/intelligence/indianFields.js'
import { assessRelevance } from '../../src/services/intelligence/documentRelevance.js'
import { jpegOrientation, rotateGray, shutdownOcr } from '../../src/services/intelligence/vision/ocrEngine.js'
import { createAiProvider } from '../../src/services/ai.service.js'
import { AI_AGENTS } from '../../../shared/constants.js'

/*
 * Reading claim documents end to end: the PDF text layer, OCR of photos and
 * scans, and the fields Beacon reads from them ("What Beacon read").
 *
 * The fixtures in tests/fixtures/documents are fictional documents printed by
 * Chrome (a real Skia PDF, the same engine that produced the production
 * estimate) and scanned/photographed variants of them; see source/generate.py.
 */

const FIXTURES = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'fixtures', 'documents')
const fixture = (name) => readFileSync(path.join(FIXTURES, name))
const MIME = { pdf: 'application/pdf', jpg: 'image/jpeg', png: 'image/png', webp: 'image/webp' }
const read = (name) => readFileText(fixture(name), MIME[name.split('.').pop()])
const fieldsOf = async (name) => extractIndianFields((await read(name)).text).fields
const valueOf = (fields) => Object.fromEntries(Object.entries(fields).map(([k, v]) => [k, v.value]))

afterAll(() => shutdownOcr())

// ---------------------------------------------------------------------------
// PDFs with a text layer
// ---------------------------------------------------------------------------

describe('PDF text layer (Chrome / Skia print)', () => {
  it('reads a browser-printed repair estimate, including the tabular amounts', async () => {
    const r = await read('repair-estimate-motor-12000.pdf')
    expect(r).toMatchObject({ hasTextLayer: true, source: 'PDF_TEXT', reason: null })
    expect(r.text).toContain('TOTAL ESTIMATED REPAIR COST (INCLUSIVE OF ALL TAXES)')
    // Tabular figures are drawn as unmapped glyphs and named only by /ActualText.
    expect(r.text).toMatch(/TOTAL ESTIMATED REPAIR COST.*₹12,000\.00/)
    expect(r.text).toMatch(/4,500\.00/)
    // Label and value stay on one line, words spaced normally.
    expect(r.text).toContain('Estimate No: EST-2026-48299')
  })

  it('extracts every claim field from the ₹12,000 motor repair estimate', async () => {
    const f = await fieldsOf('repair-estimate-motor-12000.pdf')
    expect(valueOf(f)).toMatchObject({
      policy_number: 'HP-MOT-100231',
      insured_name: 'Alice Thornton',
      loss_date: '2026-12-22',
      estimated_loss: 12000,
      document_number: 'EST-2026-48299',
      document_date: '2026-12-23',
      vendor_name: 'Harbor Collision Works',
    })
    expect(f.estimated_loss.confident).toBe(true)
    expect(f.loss_description.value).toMatch(/^Inspection confirms a minor rear-right bumper corner dent/)
    expect(f.affected_asset.value).toContain('2023 Hatchback')
  })

  it('extracts the proof of loss without borrowing the estimate it refers to', async () => {
    const f = await fieldsOf('proof-of-loss-motor-12000.pdf')
    expect(valueOf(f)).toMatchObject({
      policy_number: 'HP-MOT-100231',
      insured_name: 'Alice Thornton',
      loss_date: '2026-12-22',
      loss_location: 'Residential Driveway, 14 Harbor View Lane, Portsmouth',
      estimated_loss: 12000,
    })
    // "Repair Estimate Reference EST-2026-48299" is another document's number, and
    // "Sum Insured ₹45,000.00" is not the claimed amount.
    expect(f.document_number).toBeUndefined()
    expect(f.loss_description.value).toMatch(/^On 22 Dec 2026 at about 11:10, while reversing/)
  })

  it('reads a hospital bill: Net Payable in lakh grouping beats a larger subtotal', async () => {
    const f = await fieldsOf('hospital-bill-120000.pdf')
    expect(valueOf(f)).toMatchObject({
      policy_number: 'HP-HLT-300117',
      insured_name: 'Ravi Menon',
      loss_date: '2026-12-10', // date of admission, written 10-12-2026
      estimated_loss: 120000,
      document_number: 'LCH/IP/2026/0042',
      document_date: '2026-12-15',
      vendor_name: 'LAKEVIEW CARE HOSPITAL PVT LTD',
    })
    expect(f.loss_description.value).toContain('Acute appendicitis')
  })

  it('reads a US-style invoice: dollars and month-first dates', async () => {
    const f = await fieldsOf('us-invoice-1840.pdf')
    expect(valueOf(f)).toMatchObject({
      policy_number: 'HP-MOT-100388',
      estimated_loss: 1840.5,
      document_number: 'INV-20431',
      document_date: '2026-12-23', // 12/23/2026
      loss_date: '2026-12-20', // 12/20/2026
      vendor_name: 'Bayside Auto Glass LLC',
    })
  })

  it('finds no claim fields in an unrelated résumé', async () => {
    const r = await read('resume-unrelated.pdf')
    expect(r.hasTextLayer).toBe(true)
    const f = extractIndianFields(r.text).fields
    expect(f.estimated_loss).toBeUndefined()
    expect(f.policy_number).toBeUndefined()
    expect(f.document_number).toBeUndefined()
  })
})

// ---------------------------------------------------------------------------
// PDF structures, built by hand
// ---------------------------------------------------------------------------

/** Assembles a PDF from object bodies (index 0 is object 1; null leaves a number unused). Streams are given as { dict, data }. */
function buildPdf(objects) {
  let body = '%PDF-1.5\n'
  objects.forEach((o, i) => {
    if (o === null) return
    if (typeof o === 'string') body += `${i + 1} 0 obj\n${o}\nendobj\n`
    else {
      const data = Buffer.isBuffer(o.data) ? o.data.toString('latin1') : o.data
      body += `${i + 1} 0 obj\n<< ${o.dict ?? ''} /Length ${data.length} >>\nstream\n${data}\nendstream\nendobj\n`
    }
  })
  body += 'trailer << /Root 1 0 R >>\n%%EOF\n'
  return Buffer.from(body, 'latin1')
}
const hex = (s, width = 1) => [...s].map((c) => c.charCodeAt(0).toString(16).padStart(2 * width, '0')).join('')
/** A ToUnicode CMap mapping each code (index + 1) to the given characters. */
function cmapFor(chars, width = 1) {
  const pad = 2 * width
  const entries = [...chars].map((c, i) => `<${(i + 1).toString(16).padStart(pad, '0')}> <${c.charCodeAt(0).toString(16).padStart(4, '0')}>`)
  return `/CIDInit /ProcSet findresource begin 12 dict begin begincmap\n1 begincodespacerange <${'0'.repeat(pad)}> <${'F'.repeat(pad)}> endcodespacerange\n${entries.length} beginbfchar\n${entries.join('\n')}\nendbfchar\nendcmap end end`
}
/** Codes for `text` under cmapFor(alphabet). */
const encode = (text, alphabet, width = 1) => [...text].map((c) => (alphabet.indexOf(c) + 1).toString(16).padStart(2 * width, '0')).join('')

describe('PDF structures', () => {
  const ALPHABET = 'Policy No:HP-MOT0123 Total₹,.'

  it('maps hex glyph ids through ToUnicode and spaces glyphs placed one by one (Chrome style)', () => {
    const line = 'Policy No: HP-MOT-100231'
    // One Tj per glyph, each moved by its own Td, as Skia writes it; spaces are gaps.
    let content = 'BT /F1 12 Tf 1 0 0 1 72 700 Tm\n'
    for (const ch of line) {
      if (ch !== ' ') content += `<${encode(ch, ALPHABET)}> Tj `
      content += '7 0 Td\n'
    }
    content += 'ET'
    const pdf = buildPdf([
      '<< /Type /Catalog /Pages 2 0 R >>',
      '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
      '<< /Type /Page /Parent 2 0 R /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>',
      '<< /Type /Font /Subtype /Type3 /FontMatrix [0.001 0 0 0.001 0 0] /FirstChar 0 /LastChar 64 /Widths [' + Array(65).fill(500).join(' ') + '] /ToUnicode 6 0 R >>',
      { dict: '/Filter /FlateDecode', data: deflateSync(Buffer.from(content, 'latin1')) },
      { data: cmapFor(ALPHABET) },
    ])
    const out = extractPdfText(pdf)
    expect(out.text).toBe('Policy No: HP-MOT-100231')
  })

  it('reads two-byte codes from a Type0 (Identity-H) font', () => {
    const text = 'Total ₹12,000.00 Policy HP-MOT-100231'
    const content = `BT /F1 11 Tf 72 700 Td <${encode(text.replace(/ /g, ''), ALPHABET, 2)}> Tj ET`
    const pdf = buildPdf([
      '<< /Type /Catalog /Pages 2 0 R >>',
      '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
      '<< /Type /Page /Parent 2 0 R /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>',
      '<< /Type /Font /Subtype /Type0 /BaseFont /ABCDEF+Arial /Encoding /Identity-H /DescendantFonts [7 0 R] /ToUnicode 6 0 R >>',
      { data: content },
      { data: cmapFor(ALPHABET, 2) },
      '<< /Type /Font /Subtype /CIDFontType2 /BaseFont /ABCDEF+Arial /DW 500 >>',
    ])
    expect(extractPdfText(pdf).text.replace(/\s/g, '')).toBe(text.replace(/\s/g, ''))
  })

  it('uses /ActualText for glyphs with no Unicode mapping', () => {
    // Codes 0x41-0x45 are not in the CMap: only the marked-content spans say what they read.
    const spans = [...'12,000'].map((d, i) => `/Span << /ActualText (${d}) >> BDC <${(0x41 + (i % 5)).toString(16)}> Tj 6 0 Td EMC`).join('\n')
    const content = `BT /F1 12 Tf 72 700 Td <${encode('Total', ALPHABET)}> Tj 40 0 Td ${spans} ET`
    const pdf = buildPdf([
      '<< /Type /Catalog /Pages 2 0 R >>',
      '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
      '<< /Type /Page /Parent 2 0 R /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>',
      '<< /Type /Font /Subtype /Type3 /FontMatrix [0.001 0 0 0.001 0 0] /FirstChar 0 /LastChar 80 /Widths [' + Array(81).fill(500).join(' ') + '] /ToUnicode 6 0 R >>',
      { data: content },
      { data: cmapFor(ALPHABET) },
    ])
    expect(extractPdfText(pdf).text).toContain('12,000')
  })

  it('reads fonts and pages packed into an object stream (PDF 1.5+, Word and Acrobat)', () => {
    const packed = ['<< /Type /Pages /Kids [3 0 R] /Count 1 >>', '<< /Type /Page /Parent 2 0 R /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>', '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>']
    let header = ''
    let bodies = ''
    packed.forEach((obj, i) => {
      header += `${[2, 3, 4][i]} ${bodies.length} `
      bodies += `${obj}\n`
    })
    const objStm = header + bodies
    // Objects 2-4 exist only inside the object stream (object 6); 2-4 are left as free slots.
    const pdf = buildPdf([
      '<< /Type /Catalog /Pages 2 0 R >>',
      null,
      null,
      null,
      { data: 'BT /F1 12 Tf 72 700 Td (Grand Total Rs. 18,450.00 for policy HP-PRP-200418) Tj ET' },
      { dict: `/Type /ObjStm /N 3 /First ${header.length} /Filter /FlateDecode`, data: deflateSync(Buffer.from(objStm, 'latin1')) },
    ])
    expect(pdf.toString('latin1')).not.toMatch(/^[234] 0 obj/m)
    expect(extractPdfText(pdf).text).toContain('Grand Total Rs. 18,450.00 for policy HP-PRP-200418')
  })

  it('keeps table columns apart so a label and its value are not merged', () => {
    const content = 'BT /F1 10 Tf 1 0 0 1 50 700 Tm (Policyholder / Insured) Tj 1 0 0 1 320 700 Tm (Insurance Policy Number) Tj ET\nBT /F1 10 Tf 1 0 0 1 50 686 Tm (Alice Thornton) Tj 1 0 0 1 320 686 Tm (HP-MOT-100231) Tj ET'
    const pdf = buildPdf([
      '<< /Type /Catalog /Pages 2 0 R >>',
      '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
      '<< /Type /Page /Parent 2 0 R /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>',
      '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
      { data: content },
    ])
    const text = extractPdfText(pdf).text
    expect(text.split('\n')).toEqual(['Policyholder / Insured  Insurance Policy Number', 'Alice Thornton  HP-MOT-100231'])
    expect(extractIndianFields(text).fields.insured_name).toMatchObject({ value: 'Alice Thornton', confident: false })
  })
})

// ---------------------------------------------------------------------------
// Scans and photographs (OCR)
// ---------------------------------------------------------------------------

describe('OCR: photographs and scans of documents', () => {
  it('reads a clear JPEG of the ₹12,000 repair estimate', async () => {
    const r = await read('repair-estimate-motor-12000.jpg')
    expect(r).toMatchObject({ hasTextLayer: true, source: 'OCR', engine: 'tesseract', reason: null })
    expect(r.ocrConfidence).toBeGreaterThan(0.75)
    const f = valueOf(extractIndianFields(r.text).fields)
    expect(f).toMatchObject({ policy_number: 'HP-MOT-100231', estimated_loss: 12000, document_number: 'EST-2026-48299', document_date: '2026-12-23', loss_date: '2026-12-22' })
    expect(f.insured_name).toBe('Alice Thornton')
  })

  it('reads a clear JPEG of the proof of loss', async () => {
    const f = valueOf(await fieldsOf('proof-of-loss-motor-12000.jpg'))
    expect(f).toMatchObject({
      policy_number: 'HP-MOT-100231',
      insured_name: 'Alice Thornton',
      loss_date: '2026-12-22',
      loss_location: 'Residential Driveway, 14 Harbor View Lane, Portsmouth',
      estimated_loss: 12000,
    })
  })

  it('reads a JPEG of a hospital bill in lakh grouping', async () => {
    const f = valueOf(await fieldsOf('hospital-bill-120000.jpg'))
    expect(f).toMatchObject({ policy_number: 'HP-HLT-300117', insured_name: 'Ravi Menon', estimated_loss: 120000, loss_date: '2026-12-10' })
  })

  it('turns a phone photo the right way up from its EXIF orientation', async () => {
    expect(jpegOrientation(fixture('repair-estimate-motor-12000-exif6.jpg'))).toBe(6)
    const r = await read('repair-estimate-motor-12000-exif6.jpg')
    expect(r).toMatchObject({ hasTextLayer: true, rotation: 90 })
    expect(valueOf(extractIndianFields(r.text).fields)).toMatchObject({ policy_number: 'HP-MOT-100231', estimated_loss: 12000 })
  })

  it('finds the right way up for a scan stored sideways with no orientation tag', async () => {
    expect(jpegOrientation(fixture('repair-estimate-motor-12000-rotated90.jpg'))).toBe(1)
    const r = await read('repair-estimate-motor-12000-rotated90.jpg')
    expect(r).toMatchObject({ hasTextLayer: true, rotation: 90 })
    // OCR reads ₹ as a "3" here ("312,000.00"); the itemised rows show the total is 12,000.
    expect(valueOf(extractIndianFields(r.text).fields)).toMatchObject({ policy_number: 'HP-MOT-100231', estimated_loss: 12000 })
  })

  it('reads WebP', async () => {
    const r = await read('repair-estimate-motor-12000.webp')
    expect(r.hasTextLayer).toBe(true)
    expect(valueOf(extractIndianFields(r.text).fields)).toMatchObject({ policy_number: 'HP-MOT-100231', estimated_loss: 12000 })
  })

  it('OCRs a scanned PDF that has no text layer', async () => {
    const pdf = fixture('repair-estimate-motor-12000-scan.pdf')
    expect(extractPdfText(pdf).hasTextLayer).toBe(false)
    const images = extractPdfImages(pdf)
    expect(images).toHaveLength(1)
    expect(images[0].mimeType).toBe('image/jpeg')
    const r = await read('repair-estimate-motor-12000-scan.pdf')
    expect(r).toMatchObject({ hasTextLayer: true, source: 'PDF_OCR', reason: null })
    expect(valueOf(extractIndianFields(r.text).fields)).toMatchObject({ policy_number: 'HP-MOT-100231', estimated_loss: 12000, document_number: 'EST-2026-48299' })
  })

  it('reports a blurred photo as unreadable instead of guessing', async () => {
    const r = await read('repair-estimate-motor-12000-blurred.jpg')
    expect(r.hasTextLayer).toBe(false)
    expect(['IMAGE_UNREADABLE', 'OCR_LOW_CONFIDENCE']).toContain(r.reason)
  })

  it('finds no text in a photograph of damage, and does not flag a photo for it', async () => {
    const r = await read('damage-photo.jpg')
    expect(r.hasTextLayer).toBe(false)
    expect(assessRelevance({ read: r, docType: 'PHOTOS' }).status).toBe('UNKNOWN')
  })

  it('reads each file once: a second read of the same bytes comes from the cache', async () => {
    const first = await read('hospital-bill-120000.jpg')
    const started = Date.now()
    const again = await read('hospital-bill-120000.jpg')
    expect(Date.now() - started).toBeLessThan(200)
    expect(again.text).toBe(first.text)
  })

  it('rotates rasters by quarter turns', () => {
    // 2x3 raster: rows [1,2],[3,4],[5,6]
    const g = Uint8Array.from([1, 2, 3, 4, 5, 6])
    expect(rotateGray(g, 2, 3, 90)).toEqual({ gray: Uint8Array.from([5, 3, 1, 6, 4, 2]), width: 3, height: 2 })
    expect(rotateGray(g, 2, 3, 180).gray).toEqual(Uint8Array.from([6, 5, 4, 3, 2, 1]))
    expect(rotateGray(rotateGray(g, 2, 3, 90).gray, 3, 2, 270).gray).toEqual(g)
  })
})

// ---------------------------------------------------------------------------
// Field rules on text
// ---------------------------------------------------------------------------

describe('amounts', () => {
  it.each([
    ['TOTAL ESTIMATED REPAIR COST (INCLUSIVE OF ALL TAXES) ₹12,000.00', 12000],
    ['Grand Total Rs. 12,000/-', 12000],
    ['Total Claimed Amount: INR 12,000', 12000],
    ['Net Payable ₹1,20,000.00', 120000],
    ['Estimate Total 12000.00', 12000],
    ['Invoice Total $1,840.50', 1840.5],
    ['Total Claimed Loss Amount %12,000.00', 12000], // ₹ as OCR misreads it
    ['claimed amount of ¥12,000.00 is accurate', 12000],
  ])('%s → %d', (line, expected) => {
    expect(extractAmount(`Some header\n${line}\nThank you`).value).toBe(expected)
  })

  it('ignores the sum insured, tax lines, rates and subtotals', () => {
    const text = 'Sum Insured ₹4,50,000.00\nBody shop labor (4.0 hrs @ ₹450.00/hr) 1,800.00\nSub Total 1,22,000.00\nCGST 9% 2,000.00\nNet Payable 1,20,000.00'
    expect(extractAmount(text)).toMatchObject({ value: 120000, confident: true })
  })

  it('takes the figure under a TOTAL label that OCR put on the next line', () => {
    expect(extractAmount('Description Amount\n1 Repair 9,000.00\nGRAND TOTAL\n9,500.00').value).toBe(9500)
  })

  it('undoes ₹ read as a leading digit when the itemised rows prove it', () => {
    const text = 'Line Description Amount (3)\n1 Dent removal 4,500.00\n2 Clips 2,800.00\n3 Paint 2,200.00\n4 Labor 1,800.00\n5 Detailing 700.00\nTOTAL ESTIMATED REPAIR COST 312,000.00'
    expect(extractAmount(text).value).toBe(12000)
    // A real total that happens to start with 3 is left alone.
    expect(extractAmount('1 Roof 1,50,000.00\n2 Walls 1,62,000.00\nGrand Total 3,12,000.00').value).toBe(312000)
  })
})

describe('dates', () => {
  it.each([
    ['23 Dec 2026', '2026-12-23'],
    ['23-12-2026', '2026-12-23'],
    ['23/12/2026', '2026-12-23'],
    ['2026-12-23', '2026-12-23'],
    ['12/23/2026', '2026-12-23'], // can only be month-first
    ['Dec 23, 2026', '2026-12-23'],
    ['23rd December, 2026', '2026-12-23'],
    ['23-Dec-26', '2026-12-23'],
    ['03/04/2026', '2026-04-03'], // day-first by Indian convention
  ])('%s → %s', (text, iso) => {
    expect(parseIndianDate(`Date: ${text}`)).toBe(iso)
  })

  it('rejects dates that do not exist', () => {
    expect(parseIndianDate('31/02/2026')).toBeNull()
    expect(parseIndianDate('45 Dec 2026')).toBeNull()
  })
})

describe('labels and layouts', () => {
  it('joins a policy number wrapped onto the next line', () => {
    expect(extractIndianFields('Policy No: HP-MOT-\n100231').fields.policy_number.value).toBe('HP-MOT-100231')
    // "HP-MOT-" followed by the word LOSS is not a policy number; the full one later is.
    expect(extractIndianFields('Policy No: HP-MOT-\nLOSS  100231\nPolicy Number & Term  HP-MOT-100231 (Active)').fields.policy_number.value).toBe('HP-MOT-100231')
  })

  it('reads policy numbers of every line of business, fixing OCR look-alikes', () => {
    expect(extractIndianFields('Policy HP-PRP-200418').fields.policy_number.value).toBe('HP-PRP-200418')
    expect(extractIndianFields('Policy HP-HLT-3OO117').fields.policy_number.value).toBe('HP-HLT-300117')
  })

  it('reads values under a header row even with OCR blank lines between', () => {
    const ocr = 'POLICYHOLDER / INSURED          INSURANCE POLICY NUMBER\n\nAlice Thornton          HP-MOT-100231 (Motor)\n\nINSURED ASSET / RISK          IDENTIFIER / LOCATION\n\n2023 Hatchback (Silver)          Plate HPT-4821'
    const f = extractIndianFields(ocr).fields
    expect(f.insured_name.value).toBe('Alice Thornton')
    expect(f.affected_asset.value).toBe('2023 Hatchback (Silver), Plate HPT-4821')
  })

  it('joins a document number wrapped into the next line’s column', () => {
    expect(extractIndianFields('Estimate No: EST-2026-\nREPAIR ESTIMATE  48210').fields.document_number.value).toBe('EST-2026-48210')
  })
})

// ---------------------------------------------------------------------------
// What Beacon read: the provider payload stored on the extraction run
// ---------------------------------------------------------------------------

describe('Beacon intake parser (the fields shown in "What Beacon read")', () => {
  const beacon = createAiProvider({ AI_PROVIDER: 'beacon' })
  const parse = async (name, docTypeLabel) =>
    (
      await beacon.generateJson({
        agent: AI_AGENTS.INTAKE_PARSER,
        input: { data: fixture(name).toString('base64'), mimeType: MIME[name.split('.').pop()], docTypeLabel, claimType: 'MOTOR' },
      })
    ).data

  it('fills the fields for a text-selectable PDF estimate', async () => {
    const out = await parse('repair-estimate-motor-12000.pdf', 'Repair Estimate')
    expect(out.fields.estimated_loss).toMatchObject({ value: '12000', confidence: 0.7 })
    expect(out.fields.policy_number.value).toBe('HP-MOT-100231')
    expect(out.fields.loss_date.value).toBe('2026-12-22')
    expect(out.fields.document_number.value).toBe('EST-2026-48299')
    expect(out.fields.document_date.value).toBe('2026-12-23')
    expect(out.fields.vendor_name.value).toBe('Harbor Collision Works')
    expect(out.notes.join(' ')).toContain("PDF's text layer")
  })

  it('fills the fields for a JPEG proof of loss, at OCR confidence', async () => {
    const out = await parse('proof-of-loss-motor-12000.jpg', 'Proof Of Loss')
    expect(out.fields.estimated_loss).toMatchObject({ value: '12000', confidence: 0.6 })
    expect(out.fields.insured_name.value).toBe('Alice Thornton')
    expect(out.fields.loss_location.value).toBe('Residential Driveway, 14 Harbor View Lane, Portsmouth')
    expect(out.notes.join(' ')).toContain('image using OCR')
  })

  it('says why when a file cannot be read, and invents nothing', async () => {
    const out = await parse('repair-estimate-motor-12000-blurred.jpg', 'Repair Estimate')
    expect(Object.values(out.fields).every((f) => f.value === null)).toBe(true)
    expect(out.notes.join(' ')).toMatch(/cannot be read|No clear printed text/)
  })
})

// ---------------------------------------------------------------------------
// A résumé filed as a claim document
// ---------------------------------------------------------------------------
describe('résumé filed under a claim document type', () => {
  const claim = { claim_number: 'HP-2026-0042', loss_date: '2026-12-26', estimated_loss: 12000 }
  const policy = { external_policy_no: 'HP-MOT-100231', insured_name: 'Alice Thornton' }

  it.each(['PROOF_OF_LOSS', 'REPAIR_ESTIMATE'])('flags the résumé fixture as irrelevant when filed as %s (Reject, not Review)', async (docType) => {
    const r = assessRelevance({ read: await read('resume-unrelated.pdf'), docType, claim, policy })
    // The fixture's footer says "HarborPoint Claims", which used to count as claim evidence.
    expect(r.status).toBe('IRRELEVANT')
    expect(r.reason).toBe('UNRELATED_TEXT')
    expect(r.title).toMatch(docType === 'PROOF_OF_LOSS' ? /Proof Of Loss/i : /repair estimate/i)
  })

  it('flags a résumé whose dates, amounts and words like "claims" look like weak claim evidence', () => {
    const text = [
      'Gokul S', 'Software Development Engineer', 'github.com/gokul  linkedin.com/in/gokul', '',
      'EXPERIENCE', 'SDE, Acme Pay (Jan 2023 - Present): cut claims backlog by 40%, total savings of Rs. 4,50,000.', 'Intern, Beta Labs (Jun 2022 - Dec 2022)', '',
      'EDUCATION', 'B.Tech Computer Science, 2018 - 2022', '', 'SKILLS', 'Node.js, React, PostgreSQL', '', 'PROJECTS', 'Claims dashboard',
    ].join('\n')
    const r = assessRelevance({ read: { text, hasTextLayer: true, reason: null }, docType: 'PROOF_OF_LOSS', claim, policy })
    expect(r.status).toBe('IRRELEVANT')
    expect(r.reason).toBe('UNRELATED_TEXT')
  })

  it('treats readable text with no claim evidence at all as irrelevant, but unreadable files as unreadable or unknown', () => {
    const prose = { text: 'The quick brown fox jumps over the lazy dog near the quiet river bank.', hasTextLayer: true, reason: null }
    expect(assessRelevance({ read: prose, docType: 'PROOF_OF_LOSS', claim, policy })).toMatchObject({ status: 'IRRELEVANT', reason: 'UNRELATED_TEXT' })
    expect(assessRelevance({ read: { text: 'x', hasTextLayer: false, reason: 'IMAGE_UNREADABLE' }, docType: 'PROOF_OF_LOSS', claim, policy })).toMatchObject({ status: 'IRRELEVANT', reason: 'UNREADABLE' })
    expect(assessRelevance({ read: { text: '', hasTextLayer: false, reason: 'SCANNED_NEEDS_OCR' }, docType: 'PROOF_OF_LOSS', claim, policy }).status).toBe('UNKNOWN')
  })

  it('still accepts a genuine proof of loss, and a résumé-looking file that carries the claim’s own policy number', async () => {
    expect(assessRelevance({ read: await read('proof-of-loss-motor-12000.pdf'), docType: 'PROOF_OF_LOSS', claim, policy }).status).toBe('RELEVANT')
    const text = 'EXPERIENCE\nEDUCATION\nSKILLS\nPolicy HP-MOT-100231 statement of loss'
    expect(assessRelevance({ read: { text, hasTextLayer: true, reason: null }, docType: 'PROOF_OF_LOSS', claim, policy }).status).toBe('RELEVANT')
  })
})
