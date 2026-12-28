import { createRequire } from 'node:module'
import path from 'node:path'
import { decodeImage, encodeGrayPng } from './imageCodec.js'
import { logger } from '../../../config/logger.js'

/**
 * Neural OCR for photographs and scans of printed documents: Tesseract's LSTM
 * engine, compiled to WebAssembly (tesseract.js), so it runs in plain Node and
 * in a serverless function with no native binaries.
 *
 * Deployment notes, because this is where OCR usually breaks in production:
 *   - The English model ships inside the deployment (@tesseract.js-data/eng)
 *     and is read from disk. Nothing is downloaded from a CDN at run time, so
 *     a function with no outbound network, or a cold start, still reads text.
 *   - cacheMethod 'none': Vercel's file system is read-only outside /tmp, and
 *     tesseract.js would otherwise try to write the model into the cwd.
 *   - tesseract.js starts its worker from a path computed at run time, which
 *     file tracing cannot see; vercel.json lists those files in includeFiles.
 *
 * One worker per process, reused across requests and shut down when idle.
 * Jobs are queued so concurrent requests never share the engine mid-job.
 */

const require = createRequire(import.meta.url)

/** A job that takes longer than this is abandoned and the worker restarted. */
export const OCR_TIMEOUT_MS = 60_000
/** A warm worker is kept this long after its last job. */
const IDLE_MS = 90_000

let workerPromise = null
let idleTimer = null
let queue = Promise.resolve()
let unavailable = null

/** Where the bundled English model lives; OCR_LANG_PATH overrides it. */
export function languageDataPath() {
  if (process.env.OCR_LANG_PATH) return process.env.OCR_LANG_PATH.replace(/\/$/, '')
  return path.join(path.dirname(require.resolve('@tesseract.js-data/eng/package.json')), '4.0.0_best_int')
}

async function startWorker() {
  const mod = await import('tesseract.js')
  const createWorker = mod.createWorker ?? mod.default?.createWorker
  const worker = await createWorker('eng', 1 /* LSTM only */, {
    langPath: languageDataPath(),
    cacheMethod: 'none',
    gzip: true,
    logger: () => {},
    // Job failures reject their own promise; this stops them also being thrown globally.
    errorHandler: () => {},
  })
  await worker.setParameters({
    // Keeps the gap between a label and its value ("Policy No   HP-MOT-1") as
    // more than one space, which is what tells columns apart.
    preserve_interword_spaces: '1',
    user_defined_dpi: '300',
  })
  return worker
}

function getWorker() {
  if (!workerPromise) {
    workerPromise = startWorker()
    workerPromise.catch(() => {
      workerPromise = null
    })
  }
  return workerPromise
}

async function stopWorker() {
  const pending = workerPromise
  workerPromise = null
  if (!pending) return
  try {
    await (await pending).terminate()
  } catch {
    // Already gone.
  }
}

function scheduleIdleStop() {
  clearTimeout(idleTimer)
  idleTimer = setTimeout(() => void stopWorker(), IDLE_MS)
  idleTimer.unref?.()
}

/** Stops the worker now (tests, graceful shutdown). */
export async function shutdownOcr() {
  clearTimeout(idleTimer)
  await stopWorker()
}

/** True unless tesseract.js could not be loaded in this process. */
export const ocrEngineAvailable = () => unavailable === null

async function recognizeOnce(image) {
  const worker = await getWorker()
  let timer
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(Object.assign(new Error('OCR timed out'), { code: 'OCR_TIMEOUT' })), OCR_TIMEOUT_MS)
  })
  try {
    const { data } = await Promise.race([worker.recognize(image), timeout])
    return { text: String(data.text ?? ''), confidence: Math.max(0, Math.min(1, (Number(data.confidence) || 0) / 100)) }
  } catch (err) {
    if (err.code === 'OCR_TIMEOUT') await stopWorker()
    throw err
  } finally {
    clearTimeout(timer)
  }
}

/**
 * Recognises the text in one image file (JPEG, PNG, WebP, BMP, PNM).
 * Queued: one job at a time per process.
 * @returns {Promise<{ text: string, confidence: number }>} confidence 0..1
 */
export function tesseractRecognize(image) {
  const job = queue.then(() => recognizeOnce(image))
  queue = job.catch(() => {})
  return job.finally(scheduleIdleStop)
}

// ---------------------------------------------------------------------------
// Orientation and variants
// ---------------------------------------------------------------------------

/**
 * The EXIF orientation of a JPEG (1 = upright, 3 = 180°, 6 = 90° clockwise,
 * 8 = 90° anticlockwise), or 1. Phones store portrait shots as landscape
 * pixels plus this tag; OCR reads pixels, so the tag must be applied first.
 */
export function jpegOrientation(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer[0] !== 0xff || buffer[1] !== 0xd8) return 1
  let i = 2
  while (i + 4 < buffer.length) {
    if (buffer[i] !== 0xff) return 1
    const marker = buffer[i + 1]
    const size = buffer.readUInt16BE(i + 2)
    if (marker === 0xe1 && buffer.toString('latin1', i + 4, i + 10) === 'Exif\0\0') {
      const tiff = i + 10
      const little = buffer.toString('latin1', tiff, tiff + 2) === 'II'
      const u16 = (o) => (little ? buffer.readUInt16LE(o) : buffer.readUInt16BE(o))
      const u32 = (o) => (little ? buffer.readUInt32LE(o) : buffer.readUInt32BE(o))
      const ifd = tiff + u32(tiff + 4)
      if (ifd + 2 > buffer.length) return 1
      const count = u16(ifd)
      for (let k = 0; k < count; k += 1) {
        const entry = ifd + 2 + k * 12
        if (entry + 12 > buffer.length) return 1
        if (u16(entry) === 0x0112) {
          const v = u16(entry + 8)
          return v >= 1 && v <= 8 ? v : 1
        }
      }
      return 1
    }
    if (marker === 0xda) return 1 // start of scan: no more metadata
    i += 2 + size
  }
  return 1
}

/** Rotates a grayscale raster by a multiple of 90° clockwise. */
export function rotateGray(gray, width, height, degrees) {
  const turns = ((Math.round(degrees / 90) % 4) + 4) % 4
  if (turns === 0) return { gray, width, height }
  const w = turns % 2 ? height : width
  const h = turns % 2 ? width : height
  const out = new Uint8Array(w * h)
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const v = gray[y * width + x]
      let nx
      let ny
      if (turns === 1) {
        nx = height - 1 - y
        ny = x
      } else if (turns === 2) {
        nx = width - 1 - x
        ny = height - 1 - y
      } else {
        nx = y
        ny = width - 1 - x
      }
      out[ny * w + nx] = v
    }
  }
  return { gray: out, width: w, height: h }
}

/** Doubles a small raster (bilinear): Tesseract wants letters at least ~20 px tall. */
export function upscaleGray(gray, width, height, factor = 2) {
  const w = Math.round(width * factor)
  const h = Math.round(height * factor)
  const out = new Uint8Array(w * h)
  for (let y = 0; y < h; y += 1) {
    const sy = Math.min(height - 1, y / factor)
    const y0 = Math.floor(sy)
    const y1 = Math.min(height - 1, y0 + 1)
    const fy = sy - y0
    for (let x = 0; x < w; x += 1) {
      const sx = Math.min(width - 1, x / factor)
      const x0 = Math.floor(sx)
      const x1 = Math.min(width - 1, x0 + 1)
      const fx = sx - x0
      const top = gray[y0 * width + x0] * (1 - fx) + gray[y0 * width + x1] * fx
      const bottom = gray[y1 * width + x0] * (1 - fx) + gray[y1 * width + x1] * fx
      out[y * w + x] = Math.round(top * (1 - fy) + bottom * fy)
    }
  }
  return { gray: out, width: w, height: h }
}

/** Mostly light pixels: a page of paper, not a photograph of a car or a room. */
export function looksLikePaper(gray) {
  if (!gray?.length) return false
  let light = 0
  const step = Math.max(1, Math.floor(gray.length / 200_000))
  let n = 0
  for (let i = 0; i < gray.length; i += step) {
    n += 1
    if (gray[i] > 170) light += 1
  }
  return light / n >= 0.45
}

const EXIF_ROTATION = { 3: 180, 6: 90, 8: 270 }
const alnumCount = (s) => (String(s).match(/[A-Za-z0-9]/g) || []).length
/** How good a reading is: confident, and actually containing text. */
const score = (r) => r.confidence * Math.min(1, alnumCount(r.text) / 60)

/** Good enough to stop trying other orientations or sizes. */
const GOOD = 0.7

/**
 * Reads the text in an image file, trying what a person would: the photo as
 * stored, then (for a page that reads badly) corrected for EXIF orientation,
 * turned on its side, upside down, or enlarged. Returns the best reading.
 *
 * `beforeRetry(best)` runs when the first reading is weak, before the slower
 * retries; returning a value ends the search with that value instead.
 *
 * Throws when the OCR engine itself cannot run, so the caller can fall back.
 *
 * @returns {Promise<{ text: string, confidence: number, rotation: number, attempts: number } | any>}
 */
export async function ocrImageFile(buffer, { beforeRetry } = {}) {
  if (unavailable) throw unavailable
  try {
    await getWorker()
  } catch (err) {
    // The engine itself cannot start (module or model missing): remember it,
    // so later images go straight to the fallback instead of retrying.
    unavailable = Object.assign(new Error(`OCR engine unavailable: ${err.message}`), { code: 'OCR_UNAVAILABLE' })
    logger.warn('ocr engine unavailable; using the built-in reader', { error: err.message })
    throw unavailable
  }
  // Our own decode (about a second for a phone photo) is only needed to rotate
  // or enlarge the picture, so it happens only when one of those is tried.
  let decoded
  const image = () => {
    if (decoded === undefined) {
      try {
        decoded = decodeImage(buffer)
      } catch {
        decoded = null // Not decodable by our codec (WebP, CMYK JPEG...): Tesseract may still read it.
      }
    }
    return decoded
  }

  const attempts = []
  const attempt = async (input, rotation) => {
    const r = await tesseractRecognize(input)
    const reading = { ...r, rotation }
    attempts.push(reading)
    return reading
  }
  const encode = (g) => encodeGrayPng(g.width, g.height, g.gray)

  const orientation = jpegOrientation(buffer)
  let best
  if (EXIF_ROTATION[orientation] && image()) {
    // The phone said which way up the picture is: read it that way first.
    const img = image()
    best = await attempt(encode(rotateGray(img.gray, img.width, img.height, EXIF_ROTATION[orientation])), EXIF_ROTATION[orientation])
  } else {
    best = await attempt(buffer, 0)
  }

  if (score(best) < GOOD && beforeRetry) {
    const instead = await beforeRetry(best)
    if (instead) return instead
  }

  if (score(best) < GOOD && image() && looksLikePaper(image().gray)) {
    // A page that reads badly may be sideways, upside down, or small.
    const img = image()
    const base = EXIF_ROTATION[orientation] ?? 0
    const tries = []
    if (Math.max(img.width, img.height) < 1400) tries.push({ rotation: base, scale: 2 })
    for (const extra of [90, 270, 180]) tries.push({ rotation: (base + extra) % 360, scale: 1 })
    for (const t of tries) {
      let g = rotateGray(img.gray, img.width, img.height, t.rotation)
      if (t.scale > 1) g = upscaleGray(g.gray, g.width, g.height, t.scale)
      const r = await attempt(encode(g), t.rotation)
      if (score(r) > score(best)) best = r
      if (score(best) >= GOOD) break
    }
  }
  return { text: best.text, confidence: best.confidence, rotation: best.rotation, attempts: attempts.length }
}
