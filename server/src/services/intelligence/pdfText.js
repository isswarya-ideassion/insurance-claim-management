import { inflateSync, unzipSync } from 'node:zlib'

/**
 * Reads the text layer out of a PDF, with no external dependency.
 *
 * This is the half of the document-reviewer problem that is solvable without a
 * vision model. A large share of Indian claim paperwork arrives already
 * digital — hospital bills from an HIS, GST tax invoices, e-FIR copies, policy
 * schedules, garage estimates — and those carry a real text layer.
 *
 * What this cannot do is read a photograph. A phone picture of a handwritten
 * garage estimate has no text layer, and nothing here will invent one; that
 * case still needs OCR or a vision model. `hasTextLayer` exists so the caller
 * can tell the two apart honestly instead of silently returning "".
 */

/** PDF string escapes inside ( ... ) literals. */
const ESCAPES = { n: '\n', r: '\r', t: '\t', b: '\b', f: '\f', '(': '(', ')': ')', '\\': '\\' }

function decodeLiteral(raw) {
  let out = ''
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i]
    if (ch !== '\\') {
      out += ch
      continue
    }
    const next = raw[i + 1]
    if (next === undefined) break
    if (ESCAPES[next] !== undefined) {
      out += ESCAPES[next]
      i += 1
      continue
    }
    // Octal character code: \ddd
    const octal = /^[0-7]{1,3}/.exec(raw.slice(i + 1))
    if (octal) {
      out += String.fromCharCode(parseInt(octal[0], 8))
      i += octal[0].length
      continue
    }
    i += 1
  }
  return out
}

/** ASCII85 (PDF flavour): optional "<~", "z" for four zero bytes, ends at "~>". */
function decodeAscii85(bytes) {
  let text = bytes.toString('latin1')
  const endMark = text.indexOf('~>')
  if (endMark !== -1) text = text.slice(0, endMark)
  text = text.replace(/^\s*<~/, '').replace(/\s+/g, '')
  const out = []
  let group = []
  const flush = (count) => {
    let value = 0
    for (let k = 0; k < 5; k += 1) value = value * 85 + ((group[k] ?? 84))
    const word = [(value >>> 24) & 255, (value >>> 16) & 255, (value >>> 8) & 255, value & 255]
    out.push(...word.slice(0, count))
    group = []
  }
  for (const ch of text) {
    if (ch === 'z' && group.length === 0) {
      out.push(0, 0, 0, 0)
      continue
    }
    const code = ch.charCodeAt(0) - 33
    if (code < 0 || code > 84) throw new Error('Invalid ASCII85 data')
    group.push(code)
    if (group.length === 5) flush(4)
  }
  if (group.length > 1) flush(group.length - 1)
  return Buffer.from(out)
}

/** ASCIIHex: pairs of hex digits, whitespace ignored, ends at ">" (an odd last digit is padded with 0). */
function decodeAsciiHex(bytes) {
  let hex = bytes.toString('latin1')
  const endMark = hex.indexOf('>')
  if (endMark !== -1) hex = hex.slice(0, endMark)
  hex = hex.replace(/[^0-9a-fA-F]/g, '')
  if (hex.length % 2) hex += '0'
  return Buffer.from(hex, 'hex')
}

function inflate(bytes) {
  try {
    return inflateSync(bytes)
  } catch {
    return unzipSync(bytes)
  }
}

/** Filters that can carry text, by full name and the inline-image abbreviations. */
const DECODERS = {
  FlateDecode: inflate,
  Fl: inflate,
  ASCII85Decode: decodeAscii85,
  A85: decodeAscii85,
  ASCIIHexDecode: decodeAsciiHex,
  AHx: decodeAsciiHex,
}

/**
 * The filter chain named in the stream dictionary, in the order to apply it.
 * Only the dictionary immediately before the stream counts, so the last
 * /Filter entry in the text before "stream" is the one that applies.
 */
function filtersOf(header) {
  const entries = [...header.matchAll(/\/Filter\s*(?:\[([^\]]*)\]|\/([A-Za-z0-9]+))/g)]
  const last = entries.at(-1)
  if (!last) return []
  return last[1] !== undefined ? [...last[1].matchAll(/\/([A-Za-z0-9]+)/g)].map((m) => m[1]) : [last[2]]
}

/** Pulls every content stream out of the file, decoding each one's filter chain. */
function contentStreams(buffer) {
  const streams = []
  const latin1 = buffer.toString('latin1')
  const re = /stream\r?\n?/g
  let match
  while ((match = re.exec(latin1)) !== null) {
    const start = match.index + match[0].length
    const end = latin1.indexOf('endstream', start)
    if (end === -1) continue
    re.lastIndex = end
    const header = latin1.slice(Math.max(0, match.index - 400), match.index)
    const filters = filtersOf(header)
    // Image-only encodings (DCT, JPX, CCITT, JBIG2...) never hold page text:
    // skip them rather than scan their bytes for text operators.
    if (filters.some((f) => !DECODERS[f])) continue
    try {
      let data = buffer.subarray(start, end)
      for (const f of filters) data = DECODERS[f](data)
      streams.push(data.toString('latin1'))
    } catch {
      // A stream we cannot decode is skipped rather than failing the file.
    }
  }
  return streams
}

/**
 * Extracts text in reading order from the Tj and TJ operators.
 * The positioning operators (Td, TD, ET and the next-line operator) introduce
 * line breaks, which is what keeps a label next to its value
 * ("Policy No: HP-1234") instead of collapsing the page into one run.
 */
function textFromStream(stream) {
  let out = ''
  const re = /\((?:[^()\\]|\\.)*\)\s*Tj|\[(?:[^\][\\]|\\.)*\]\s*TJ|T\*|Td|TD|ET/g
  let match
  while ((match = re.exec(stream)) !== null) {
    const token = match[0]
    if (token === 'T*' || token === 'Td' || token === 'TD' || token === 'ET') {
      if (out && !out.endsWith('\n')) out += '\n'
      continue
    }
    if (token.endsWith('Tj')) {
      const literal = /\(((?:[^()\\]|\\.)*)\)/.exec(token)
      if (literal) out += decodeLiteral(literal[1])
      continue
    }
    // TJ takes an array of strings and kerning numbers; keep only the strings.
    for (const piece of token.matchAll(/\(((?:[^()\\]|\\.)*)\)/g)) out += decodeLiteral(piece[1])
  }
  return out
}

/** @returns {{text: string, hasTextLayer: boolean, pages: number}} */
export function extractPdfText(buffer) {
  if (!Buffer.isBuffer(buffer) || !buffer.subarray(0, 5).toString('latin1').startsWith('%PDF')) {
    return { text: '', hasTextLayer: false, pages: 0 }
  }
  const streams = contentStreams(buffer)
  const parts = streams.map(textFromStream).filter((t) => t.trim())
  const text = parts.join('\n').replace(/[ \t]+/g, ' ').replace(/\n{3,}/g, '\n\n').trim()
  const pages = (buffer.toString('latin1').match(/\/Type\s*\/Page[^s]/g) || []).length
  return {
    text,
    // A handful of stray glyphs is not a text layer; it is a scan with a logo.
    hasTextLayer: text.replace(/\s/g, '').length >= 32,
    pages: pages || parts.length,
  }
}
