import { EXTRACTABLE_CLAIM_FIELDS } from '../../../../shared/constants.js'
import { classify, crossValidate, trainNaiveBayes } from './naiveBayes.js'
import { extractIndianFields, maskAadhaar } from './indianFields.js'
import { createHash } from 'node:crypto'
import { extractPdfImages, extractPdfText } from './pdfText.js'
import { decodeImage } from './vision/imageCodec.js'
import { assessQuality, prepareDocument } from './vision/preprocess.js'
import { recognize } from './vision/ocr.js'
import { ocrImageFile } from './vision/ocrEngine.js'

/**
 * Document intelligence for the Document Reviewer queue.
 *
 * Produces two things for a document, both as PROPOSALS a reviewer confirms:
 *   1. a suggested doc_type, from a classifier trained on our own labels;
 *   2. extracted fields, from the statutory formats Indian paperwork uses.
 *
 * Nothing here writes to a claim. EXTRACTABLE_CLAIM_FIELDS is explicit that
 * every value needs human confirmation before it is saved, and that contract
 * is unchanged — this only removes the typing, not the checking.
 */

export const CLASSIFIER_NAME = 'document-classifier'

/** Below this a suggestion is shown as a hint, not a pre-filled answer. */
export const CONFIDENT_ENOUGH = 0.65
/** Fewer labelled documents than this and cross-validation is meaningless. */
export const MIN_TRAINING_DOCS = 30
/** Below this mean glyph-match margin, built-in OCR output is not treated as text. */
export const OCR_MIN_CONFIDENCE = 0.4

const EXTRACTABLE_KEYS = new Set(EXTRACTABLE_CLAIM_FIELDS.map((f) => f.key))

/** What to tell a person when a file cannot be read automatically, by `reason`. */
export function unreadableMessage(reason, quality) {
  const MESSAGES = {
    IMAGE_UNREADABLE: `This photograph cannot be read: ${(quality?.issues ?? []).join(', ').toLowerCase() || 'quality too poor'}. Ask for a clearer picture.`,
    OCR_LOW_CONFIDENCE: 'No clear printed text could be read from this image. It may be blurry, blank, handwritten, or a photograph rather than a document. Review it by eye.',
    IMAGE_DECODE_FAILED: 'This image could not be decoded. Ask for it as a PNG or JPEG.',
    SCANNED_NEEDS_OCR: 'This PDF is a scan and its pages could not be read clearly. Review it by eye.',
    PDF_PARSE_FAILED: 'This PDF is damaged or in a form Beacon cannot open. Review it by eye, or ask for it again.',
  }
  return MESSAGES[reason] ?? 'This document could not be read automatically. Review it by eye.'
}

/**
 * The built-in reader is exact on text in its own template font (the seeded
 * demo bills) and near 0.3 on anything else. At or above this it is trusted
 * over a weak Tesseract reading.
 */
const BUILTIN_TRUSTED = 0.6

/** Below this Tesseract confidence (0..1), OCR output is not treated as text. */
export const TESSERACT_MIN_CONFIDENCE = 0.55
/** Fewer letters and digits than this is a logo or a stamp, not a document. */
const MIN_TEXT_CHARS = 16
/** Scanned PDF pages OCR'd per file: bounds the time one upload can take. */
const MAX_SCANNED_PAGES = 4

const alnum = (s) => (String(s).match(/[\p{L}\p{N}]/gu) || []).length

/** The built-in template reader: kept as the fallback when tesseract.js cannot run. */
function builtinOcr(image, quality) {
  const prepared = prepareDocument(image.gray, image.width, image.height)
  const ocr = recognize(prepared.binary, prepared.width, prepared.height)
  return {
    text: maskAadhaar(ocr.text),
    // Below this, the glyphs do not resemble the trained templates closely
    // enough to treat the output as text.
    hasTextLayer: ocr.meanConfidence >= OCR_MIN_CONFIDENCE && ocr.text.length >= 16,
    source: 'OCR',
    engine: 'builtin',
    ocrConfidence: ocr.meanConfidence,
    quality,
    reason: ocr.meanConfidence < OCR_MIN_CONFIDENCE ? 'OCR_LOW_CONFIDENCE' : null,
  }
}

/**
 * OCR for one image file. Tesseract (neural, WebAssembly) reads it; the
 * built-in template reader takes over only when Tesseract cannot run here, or
 * when OCR_ENGINE=builtin. A photograph too blurry or dark to read is reported
 * with its quality issues instead of producing confident nonsense.
 */
async function readImageText(buffer) {
  // Decoded only when needed: to report why a picture cannot be read, or for the built-in reader.
  let decoded
  const image = () => {
    if (decoded === undefined) {
      try {
        const img = decodeImage(buffer)
        decoded = { img, quality: assessQuality(img.gray, img.width, img.height) }
      } catch {
        decoded = null
      }
    }
    return decoded
  }
  const unreadableReason = () => (image() && !image().quality.readable ? 'IMAGE_UNREADABLE' : 'OCR_LOW_CONFIDENCE')

  if (process.env.OCR_ENGINE !== 'builtin') {
    try {
      const ocr = await ocrImageFile(buffer, {
        beforeRetry: () => {
          const d = image()
          if (!d || !d.quality.readable) return null
          const own = builtinOcr(d.img, d.quality)
          return own.hasTextLayer && own.ocrConfidence >= BUILTIN_TRUSTED ? { builtin: own } : null
        },
      })
      if (ocr.builtin) return ocr.builtin
      const text = maskAadhaar(ocr.text.replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim())
      const readable = ocr.confidence >= TESSERACT_MIN_CONFIDENCE && alnum(text) >= MIN_TEXT_CHARS
      return {
        text,
        hasTextLayer: readable,
        source: 'OCR',
        engine: 'tesseract',
        ocrConfidence: Math.round(ocr.confidence * 1000) / 1000,
        rotation: ocr.rotation,
        quality: readable ? null : image()?.quality ?? null,
        reason: readable ? null : unreadableReason(),
      }
    } catch (err) {
      if (err.code !== 'OCR_UNAVAILABLE') {
        if (!image()) return { text: '', hasTextLayer: false, source: 'OCR', reason: 'IMAGE_DECODE_FAILED', error: err.message }
        return { text: '', hasTextLayer: false, source: 'OCR', quality: image().quality, reason: unreadableReason(), error: err.message }
      }
      // Engine unavailable: fall through to the built-in reader.
    }
  }
  if (!image()) return { text: '', hasTextLayer: false, source: 'OCR', reason: 'IMAGE_DECODE_FAILED' }
  const { img, quality } = image()
  if (!quality.readable) return { text: '', hasTextLayer: false, source: 'OCR', engine: 'builtin', reason: 'IMAGE_UNREADABLE', quality }
  return builtinOcr(img, quality)
}

async function readPdfText(buffer) {
  let parsed
  try {
    parsed = extractPdfText(buffer)
  } catch (err) {
    // A truncated or malformed PDF is reported as unreadable, never thrown:
    // the upload stands and a person reviews it by eye.
    return { text: '', hasTextLayer: false, pages: 0, source: 'PDF_TEXT', reason: 'PDF_PARSE_FAILED', error: err.message }
  }
  const { text, hasTextLayer, pages } = parsed
  if (hasTextLayer) {
    // Masked before it is returned or stored: an Aadhaar in a document must
    // not spread into logs, proposals or the UI.
    return { text: maskAadhaar(text), hasTextLayer, pages, source: 'PDF_TEXT', reason: null }
  }

  // No text layer: a scan. OCR the page images it carries.
  let images = []
  try {
    images = extractPdfImages(buffer, { limit: MAX_SCANNED_PAGES })
  } catch {
    images = []
  }
  const read = []
  for (const img of images) read.push(await readImageText(img.data))
  const good = read.filter((r) => r.hasTextLayer)
  if (good.length) {
    const ocrText = good.map((r) => r.text).join('\n\n')
    return {
      text: ocrText,
      hasTextLayer: true,
      pages,
      source: 'PDF_OCR',
      engine: good[0].engine,
      ocrConfidence: Math.round((good.reduce((s, r) => s + (r.ocrConfidence ?? 0), 0) / good.length) * 1000) / 1000,
      reason: null,
    }
  }
  return { text: maskAadhaar(text), hasTextLayer: false, pages, source: 'PDF_TEXT', reason: 'SCANNED_NEEDS_OCR' }
}

/** Recent readings by file hash: one upload is read by forensics, relevance and extraction. */
const READ_CACHE = new Map()
const READ_CACHE_SIZE = 48

/**
 * Reads the text out of a file's bytes: the text layer of a PDF (or OCR of
 * its page images when it is a scan), or OCR for an image. Never throws.
 *
 * @returns {Promise<{ text: string, hasTextLayer: boolean, source: string, reason: string|null,
 *   pages?: number, engine?: string, ocrConfidence?: number, quality?: object }>}
 */
export async function readFileText(buffer, mimeType) {
  if (!Buffer.isBuffer(buffer)) buffer = Buffer.from(buffer ?? [])
  const key = `${mimeType}:${createHash('sha256').update(buffer).digest('hex')}`
  let pending = READ_CACHE.get(key)
  if (pending) {
    // Refresh its place in the LRU order.
    READ_CACHE.delete(key)
    READ_CACHE.set(key, pending)
  } else {
    pending = (mimeType === 'application/pdf' ? readPdfText(buffer) : readImageText(buffer)).catch((err) => ({
      text: '',
      hasTextLayer: false,
      source: mimeType === 'application/pdf' ? 'PDF_TEXT' : 'OCR',
      reason: mimeType === 'application/pdf' ? 'PDF_PARSE_FAILED' : 'IMAGE_DECODE_FAILED',
      error: err.message,
    }))
    READ_CACHE.set(key, pending)
    if (READ_CACHE.size > READ_CACHE_SIZE) READ_CACHE.delete(READ_CACHE.keys().next().value)
  }
  const result = await pending
  return { ...result }
}

/** Empties the reading cache (tests). */
export function clearReadCache() {
  READ_CACHE.clear()
}

/** Reads a stored document and returns its text layer. */
export async function documentText(db, documentId) {
  const [row] = await db.query(
    `select d.id, d.doc_type, d.mime_type, d.file_name, f.content
       from public.documents d
       join public.document_files f on f.storage_key = d.storage_key
      where d.id = $1`,
    [documentId],
  )
  if (!row) return null
  return { id: row.id, docType: row.doc_type, fileName: row.file_name, ...(await readFileText(Buffer.from(row.content), row.mime_type)) }
}

async function labelledCorpus(db) {
  const rows = await db.query(
    `select d.id, d.doc_type, d.mime_type, f.content
       from public.documents d
       join public.document_files f on f.storage_key = d.storage_key
      where d.doc_type is not null and d.mime_type = 'application/pdf'`,
  )
  const samples = []
  let withoutText = 0
  for (const r of rows) {
    const { text, hasTextLayer } = extractPdfText(Buffer.from(r.content))
    if (!hasTextLayer) {
      withoutText += 1
      continue
    }
    samples.push({ label: r.doc_type, text: maskAadhaar(text) })
  }
  return { samples, withoutText, total: rows.length }
}

/**
 * Trains the classifier and stores it in ml_models beside the anomaly model.
 * The measured cross-validation accuracy is stored with it, so the UI can
 * tell a reviewer how much the suggestion is worth.
 */
export async function trainDocumentClassifier(db, { actorId = null } = {}) {
  const { samples, withoutText, total } = await labelledCorpus(db)
  if (samples.length < MIN_TRAINING_DOCS) {
    const err = new Error(
      `Need at least ${MIN_TRAINING_DOCS} labelled PDFs with a text layer to train; found ${samples.length} ` +
        `(${withoutText} of ${total} had no text layer and need OCR).`,
    )
    err.code = 'INSUFFICIENT_TRAINING_DATA'
    err.samples = samples.length
    err.withoutText = withoutText
    throw err
  }

  const model = trainNaiveBayes(samples)
  const evaluation = crossValidate(samples)

  return db.tx(async (t) => {
    const [{ next }] = await t.query(
      'select coalesce(max(version), 0) + 1 as next from public.ml_models where name = $1',
      [CLASSIFIER_NAME],
    )
    await t.query('update public.ml_models set active = false where name = $1 and active', [CLASSIFIER_NAME])
    const [saved] = await t.query(
      `insert into public.ml_models (name, version, algorithm, payload, feature_names, trained_on, metrics, trained_by, active)
       values ($1, $2, 'naive-bayes', $3, $4, $5, $6, $7, true)
       returning id, version, trained_on, metrics`,
      [
        CLASSIFIER_NAME,
        next,
        JSON.stringify(model),
        model.classes,
        samples.length,
        JSON.stringify({ ...evaluation, classes: model.classes.length, vocabulary: model.vocabSize, withoutTextLayer: withoutText }),
        actorId,
      ],
    )
    return saved
  })
}

async function loadClassifier(db) {
  const [row] = await db.query(
    'select id, version, payload, metrics from public.ml_models where name = $1 and active',
    [CLASSIFIER_NAME],
  )
  if (!row) return null
  return {
    id: row.id,
    version: row.version,
    metrics: row.metrics,
    model: typeof row.payload === 'string' ? JSON.parse(row.payload) : row.payload,
  }
}

/**
 * Everything the reviewer screen needs for one document.
 * Returns `null` for a document that does not exist; otherwise always returns
 * a result, with `needsOcr` set when there is no text to work from.
 */
export async function analyseDocument(db, documentId) {
  const doc = await documentText(db, documentId)
  if (!doc) return null

  if (!doc.hasTextLayer) {
    return {
      documentId: doc.id,
      fileName: doc.fileName,
      needsOcr: true,
      reason: doc.reason,
      message: unreadableMessage(doc.reason, doc.quality),
      quality: doc.quality ?? null,
      suggestedType: null,
      identifiers: [],
      proposals: [],
    }
  }

  const classifier = await loadClassifier(db)
  const prediction = classifier ? classify(classifier.model, doc.text) : { label: null, confidence: 0, scores: [] }
  const { identifiers, fields, aadhaarPresent } = extractIndianFields(doc.text)

  // Shaped to mirror EXTRACTABLE_CLAIM_FIELDS so the reviewer screen can show
  // proposals beside the claim values they would replace.
  const proposals = []
  for (const [key, raw] of Object.entries(fields)) {
    if (!EXTRACTABLE_KEYS.has(key)) continue
    const value = typeof raw === 'object' ? raw.value : raw
    proposals.push({
      key,
      label: EXTRACTABLE_CLAIM_FIELDS.find((f) => f.key === key)?.label ?? key,
      value,
      evidence: typeof raw === 'object' ? raw.evidence : null,
      confident: typeof raw === 'object' ? raw.confident : true,
      // Unchanged contract: nothing is written without a person saying so.
      needsConfirmation: true,
    })
  }

  return {
    documentId: doc.id,
    fileName: doc.fileName,
    needsOcr: false,
    pages: doc.pages,
    currentType: doc.docType,
    suggestedType: prediction.label,
    typeConfidence: prediction.confidence,
    // Below the threshold the suggestion is a hint, never a pre-selection.
    typeIsSuggestionOnly: prediction.confidence < CONFIDENT_ENOUGH,
    classifierVersion: classifier?.version ?? null,
    classifierAccuracy: classifier?.metrics?.accuracy ?? null,
    alternatives: prediction.scores.slice(0, 3),
    identifiers,
    aadhaarPresent,
    proposals,
    unmatchedFields: Object.keys(fields).filter((k) => !EXTRACTABLE_KEYS.has(k)).map((k) => ({ key: k, value: fields[k] })),
  }
}
