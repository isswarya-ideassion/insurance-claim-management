import { deflateSync, inflateSync, unzipSync } from 'node:zlib'

/**
 * Reads the text layer out of a PDF, with no external dependency.
 *
 * A large share of claim paperwork arrives already digital — hospital bills
 * from an HIS, GST invoices, e-FIR copies, garage estimates printed from a
 * browser or Word — and those carry a real text layer. Reading it properly
 * means doing what a PDF viewer does:
 *
 *   1. parse the objects (plain or packed in object streams);
 *   2. walk the page tree, with inherited resources;
 *   3. run each page's content stream, tracking the font, text matrix and
 *      transformation matrix, so every glyph gets a position on the page;
 *   4. turn glyph codes into Unicode through the font's ToUnicode CMap (or its
 *      encoding), because modern generators — Chrome/Skia, Word, most billing
 *      systems — write glyph ids as hex strings that mean nothing on their own;
 *   5. rebuild lines from the glyph positions, so "Policy No:" stays next to
 *      its value even when every glyph is placed by its own operator.
 *
 * What this cannot do is read pixels. A scan has no text layer; for those,
 * `extractPdfImages` hands the embedded page images to OCR. `hasTextLayer`
 * exists so callers can tell the two apart instead of silently getting "".
 */

// ---------------------------------------------------------------------------
// Lexer and object parser
// ---------------------------------------------------------------------------

const isWhite = (c) => c === 0 || c === 9 || c === 10 || c === 12 || c === 13 || c === 32
const isDelim = (c) => c === 40 || c === 41 || c === 60 || c === 62 || c === 91 || c === 93 || c === 123 || c === 125 || c === 47 || c === 37
const NUMBER = /^[+-]?(?:\d+\.?\d*|\.\d+)$/

/** A PDF string's bytes, kept as a latin1 string (one char per byte). */
class PdfString {
  constructor(bytes) {
    this.bytes = bytes
  }
}
const ref = (num) => ({ ref: num })

const ESCAPES = { n: '\n', r: '\r', t: '\t', b: '\b', f: '\f', '(': '(', ')': ')', '\\': '\\' }

class Lexer {
  constructor(src, pos = 0) {
    this.src = src
    this.pos = pos
  }

  skipWhite() {
    const s = this.src
    for (;;) {
      while (this.pos < s.length && isWhite(s.charCodeAt(this.pos))) this.pos += 1
      if (s.charCodeAt(this.pos) !== 37) return // %
      while (this.pos < s.length && s[this.pos] !== '\n' && s[this.pos] !== '\r') this.pos += 1
    }
  }

  /** Next token, or null at the end. */
  next() {
    this.skipWhite()
    const s = this.src
    if (this.pos >= s.length) return null
    const c = s[this.pos]
    if (c === '(') return { t: 'str', v: this.literal() }
    if (c === '<') {
      if (s[this.pos + 1] === '<') {
        this.pos += 2
        return { t: '<<' }
      }
      const end = s.indexOf('>', this.pos)
      const hex = s.slice(this.pos + 1, end === -1 ? s.length : end).replace(/[^0-9a-fA-F]/g, '')
      this.pos = end === -1 ? s.length : end + 1
      return { t: 'str', v: new PdfString(Buffer.from(hex.length % 2 ? `${hex}0` : hex, 'hex').toString('latin1')) }
    }
    if (c === '>') {
      this.pos += s[this.pos + 1] === '>' ? 2 : 1
      return { t: '>>' }
    }
    if (c === '[' || c === ']' || c === '{' || c === '}') {
      this.pos += 1
      return { t: c }
    }
    if (c === '/') {
      let end = this.pos + 1
      while (end < s.length && !isWhite(s.charCodeAt(end)) && !isDelim(s.charCodeAt(end))) end += 1
      const name = s.slice(this.pos + 1, end).replace(/#([0-9a-fA-F]{2})/g, (_, h) => String.fromCharCode(parseInt(h, 16)))
      this.pos = end
      return { t: 'name', v: name }
    }
    if (c === ')') {
      this.pos += 1
      return this.next()
    }
    let end = this.pos
    while (end < s.length && !isWhite(s.charCodeAt(end)) && !isDelim(s.charCodeAt(end))) end += 1
    if (end === this.pos) end += 1
    const word = s.slice(this.pos, end)
    this.pos = end
    if (NUMBER.test(word)) return { t: 'num', v: Number(word) }
    return { t: 'kw', v: word }
  }

  /** A ( ... ) literal: balanced parentheses, backslash escapes. */
  literal() {
    const s = this.src
    let depth = 0
    let out = ''
    let i = this.pos
    for (; i < s.length; i += 1) {
      const ch = s[i]
      if (ch === '\\') {
        const nx = s[i + 1]
        if (nx === undefined) break
        if (ESCAPES[nx] !== undefined) {
          out += ESCAPES[nx]
          i += 1
        } else if (nx === '\r' || nx === '\n') {
          // Line continuation.
          i += nx === '\r' && s[i + 2] === '\n' ? 2 : 1
        } else {
          const octal = /^[0-7]{1,3}/.exec(s.slice(i + 1, i + 4))
          if (octal) {
            out += String.fromCharCode(parseInt(octal[0], 8) & 255)
            i += octal[0].length
          } else {
            out += nx
            i += 1
          }
        }
        continue
      }
      if (ch === '(') {
        depth += 1
        if (depth === 1) continue
      } else if (ch === ')') {
        depth -= 1
        if (depth === 0) break
      }
      out += ch
    }
    this.pos = i + 1
    return new PdfString(out)
  }
}

/** Parses one object value from the lexer: numbers, names, strings, arrays, dicts, refs. */
function parseValue(lex, tok = lex.next()) {
  if (!tok) return null
  switch (tok.t) {
    case 'num': {
      // "12 0 R" is a reference; anything else is a plain number.
      const save = lex.pos
      const a = lex.next()
      if (a?.t === 'num' && Number.isInteger(tok.v)) {
        const b = lex.next()
        if (b?.t === 'kw' && b.v === 'R') return ref(tok.v)
      }
      lex.pos = save
      return tok.v
    }
    case 'name':
      return { name: tok.v }
    case 'str':
      return tok.v
    case '[': {
      const arr = []
      for (let t = lex.next(); t && t.t !== ']'; t = lex.next()) arr.push(parseValue(lex, t))
      return arr
    }
    case '<<': {
      const dict = Object.create(null)
      for (let t = lex.next(); t && t.t !== '>>'; t = lex.next()) {
        if (t.t !== 'name') continue
        dict[t.v] = parseValue(lex)
      }
      return dict
    }
    case 'kw':
      if (tok.v === 'true') return true
      if (tok.v === 'false') return false
      return null
    default:
      return null
  }
}

const nameOf = (v) => (v && typeof v === 'object' && 'name' in v ? v.name : null)
const isDict = (v) => v && typeof v === 'object' && !Array.isArray(v) && !(v instanceof PdfString) && !('ref' in v) && !('name' in v)

// ---------------------------------------------------------------------------
// Stream filters
// ---------------------------------------------------------------------------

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
    for (let k = 0; k < 5; k += 1) value = value * 85 + (group[k] ?? 84)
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
    try {
      return unzipSync(bytes)
    } catch {
      // Many writers leave a truncated or checksum-less tail; take what decodes.
      return inflateSync(bytes, { finishFlush: 2 /* Z_SYNC_FLUSH */ })
    }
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

/** Image-only encodings: never text, handed to OCR as they are. */
const IMAGE_FILTERS = new Set(['DCTDecode', 'DCT', 'JPXDecode', 'CCITTFaxDecode', 'CCF', 'JBIG2Decode', 'RunLengthDecode', 'RL', 'LZWDecode', 'LZW'])

const filterList = (dict) => {
  const f = dict?.Filter
  if (!f) return []
  return (Array.isArray(f) ? f : [f]).map(nameOf).filter(Boolean)
}

// ---------------------------------------------------------------------------
// Document: objects, streams, pages
// ---------------------------------------------------------------------------

const MAX_OBJECTS = 200_000

class PdfDocument {
  constructor(buffer) {
    this.buffer = buffer
    this.src = buffer.toString('latin1')
    /** num -> { value, streamStart?, streamEnd? } */
    this.objects = new Map()
    this.streamCache = new Map()
    this.scanObjects()
    this.unpackObjectStreams()
  }

  scanObjects() {
    const src = this.src
    const re = /(\d+)\s+(\d+)\s+obj\b/g
    let m
    let count = 0
    while ((m = re.exec(src)) !== null && count < MAX_OBJECTS) {
      count += 1
      const num = Number(m[1])
      const lex = new Lexer(src, m.index + m[0].length)
      let value
      try {
        value = parseValue(lex)
      } catch {
        continue
      }
      const entry = { value }
      const after = new Lexer(src, lex.pos)
      after.skipWhite()
      if (src.startsWith('stream', after.pos)) {
        let start = after.pos + 6
        if (src[start] === '\r') start += 1
        if (src[start] === '\n') start += 1
        let end = -1
        const length = this.directLength(value?.Length)
        if (Number.isInteger(length) && length >= 0 && start + length <= src.length) {
          const tail = new Lexer(src, start + length)
          tail.skipWhite()
          if (src.startsWith('endstream', tail.pos)) end = start + length
        }
        if (end === -1) {
          const found = src.indexOf('endstream', start)
          end = found === -1 ? src.length : found
          // Trim the end-of-line that precedes "endstream".
          if (src[end - 1] === '\n') end -= 1
          if (src[end - 1] === '\r') end -= 1
        }
        entry.streamStart = start
        entry.streamEnd = end
        re.lastIndex = end
      } else {
        re.lastIndex = lex.pos
      }
      // Later definitions (incremental updates) replace earlier ones.
      this.objects.set(num, entry)
    }
  }

  /** /Length as a number, following a reference with a direct look-up. */
  directLength(v) {
    if (typeof v === 'number') return v
    if (v && typeof v === 'object' && 'ref' in v) {
      const m = new RegExp(`(?:^|\\s)${v.ref}\\s+\\d+\\s+obj\\s*(\\d+)`).exec(this.src)
      return m ? Number(m[1]) : null
    }
    return null
  }

  /** Objects packed into /ObjStm streams (PDF 1.5+, common from Word and Acrobat). */
  unpackObjectStreams() {
    for (const [, entry] of [...this.objects]) {
      if (nameOf(entry.value?.Type) !== 'ObjStm' || entry.streamStart === undefined) continue
      try {
        const data = this.decodeEntry(entry).toString('latin1')
        const n = Number(entry.value.N) || 0
        const first = Number(entry.value.First) || 0
        const header = data.slice(0, first).trim().split(/\s+/).map(Number)
        for (let i = 0; i < n; i += 1) {
          const num = header[i * 2]
          const offset = header[i * 2 + 1]
          if (!Number.isInteger(num) || this.objects.has(num)) continue
          const lex = new Lexer(data, first + offset)
          this.objects.set(num, { value: parseValue(lex) })
        }
      } catch {
        // An unreadable object stream leaves its objects missing, nothing more.
      }
    }
  }

  resolve(v, depth = 0) {
    while (v && typeof v === 'object' && 'ref' in v && depth < 32) {
      v = this.objects.get(v.ref)?.value ?? null
      depth += 1
    }
    return v
  }

  entryOf(v) {
    return v && typeof v === 'object' && 'ref' in v ? this.objects.get(v.ref) : null
  }

  decodeEntry(entry, { allowImage = false } = {}) {
    let data = this.buffer.subarray(entry.streamStart, entry.streamEnd)
    for (const f of filterList(entry.value)) {
      if (DECODERS[f]) data = DECODERS[f](data)
      else if (allowImage && IMAGE_FILTERS.has(f)) break
      else throw new Error(`Unsupported filter ${f}`)
    }
    return data
  }

  /** The decoded bytes of a stream object (by reference), or null. Cached. */
  streamOf(v) {
    const entry = this.entryOf(v)
    if (!entry || entry.streamStart === undefined) return null
    if (this.streamCache.has(entry)) return this.streamCache.get(entry)
    let data = null
    try {
      data = this.decodeEntry(entry)
    } catch {
      data = null
    }
    this.streamCache.set(entry, data)
    return data
  }

  /** Pages in reading order, each with its inherited resources and rotation. */
  pages() {
    const out = []
    const seen = new Set()
    const walk = (node, inherited, depth) => {
      const dict = this.resolve(node)
      if (!isDict(dict) || depth > 64) return
      const key = node?.ref ?? dict
      if (seen.has(key)) return
      seen.add(key)
      const resources = dict.Resources !== undefined ? dict.Resources : inherited.resources
      const rotate = dict.Rotate !== undefined ? Number(this.resolve(dict.Rotate)) || 0 : inherited.rotate
      const kids = this.resolve(dict.Kids)
      if (Array.isArray(kids)) {
        for (const kid of kids) walk(kid, { resources, rotate }, depth + 1)
      } else if (nameOf(dict.Type) === 'Page' || dict.Contents !== undefined) {
        out.push({ dict, resources: this.resolve(resources), rotate })
      }
    }
    const catalog = [...this.objects.values()].map((e) => e.value).find((v) => isDict(v) && nameOf(v.Type) === 'Catalog')
    if (catalog?.Pages) walk(catalog.Pages, { resources: null, rotate: 0 }, 0)
    if (!out.length) {
      // No usable page tree: take every page object in file order.
      for (const [num, e] of this.objects) {
        if (isDict(e.value) && nameOf(e.value.Type) === 'Page') walk(ref(num), { resources: null, rotate: 0 }, 0)
      }
    }
    return out
  }

  /** A page's content streams, concatenated. */
  contentsOf(page) {
    const contents = page.dict.Contents
    const list = Array.isArray(this.resolve(contents)) ? this.resolve(contents) : [contents]
    return list
      .map((c) => this.streamOf(c))
      .filter(Boolean)
      .map((b) => b.toString('latin1'))
      .join('\n')
  }
}

// ---------------------------------------------------------------------------
// Fonts: code -> Unicode, and glyph widths
// ---------------------------------------------------------------------------

/** WinAnsi differs from Latin-1 only in 0x80-0x9F. */
const WIN_ANSI_HIGH = {
  0x80: '€', 0x82: '‚', 0x83: 'ƒ', 0x84: '„', 0x85: '…', 0x86: '†', 0x87: '‡', 0x88: 'ˆ', 0x89: '‰', 0x8a: 'Š',
  0x8b: '‹', 0x8c: 'Œ', 0x8e: 'Ž', 0x91: '‘', 0x92: '’', 0x93: '“', 0x94: '”', 0x95: '•', 0x96: '–', 0x97: '—',
  0x98: '˜', 0x99: '™', 0x9a: 'š', 0x9b: '›', 0x9c: 'œ', 0x9e: 'ž', 0x9f: 'Ÿ',
}
const winAnsi = (code) => WIN_ANSI_HIGH[code] ?? (code >= 32 && code !== 127 ? String.fromCharCode(code) : code === 9 || code === 10 ? ' ' : '')

/** The glyph names that appear in /Differences arrays, beyond single letters. */
const GLYPH_NAMES = {
  space: ' ', exclam: '!', quotedbl: '"', numbersign: '#', dollar: '$', percent: '%', ampersand: '&', quotesingle: "'",
  quoteright: '’', quoteleft: '‘', parenleft: '(', parenright: ')', asterisk: '*', plus: '+', comma: ',', hyphen: '-',
  minus: '-', period: '.', slash: '/', zero: '0', one: '1', two: '2', three: '3', four: '4', five: '5', six: '6',
  seven: '7', eight: '8', nine: '9', colon: ':', semicolon: ';', less: '<', equal: '=', greater: '>', question: '?',
  at: '@', bracketleft: '[', backslash: '\\', bracketright: ']', asciicircum: '^', underscore: '_', grave: '`',
  braceleft: '{', bar: '|', braceright: '}', asciitilde: '~', bullet: '•', endash: '–', emdash: '—', quotedblleft: '“',
  quotedblright: '”', ellipsis: '…', fi: 'fi', fl: 'fl', ff: 'ff', ffi: 'ffi', ffl: 'ffl', rupee: '₹', rupeeindian: '₹',
  Euro: '€', sterling: '£', yen: '¥', copyright: '©', registered: '®', trademark: '™', degree: '°', section: '§',
  paragraph: '¶', periodcentered: '·', multiply: '×', divide: '÷', nbspace: ' ', uni00A0: ' ',
}
function glyphToUnicode(name) {
  if (!name) return null
  if (GLYPH_NAMES[name] !== undefined) return GLYPH_NAMES[name]
  if (/^[A-Za-z]$/.test(name)) return name
  let m = /^uni([0-9A-Fa-f]{4,})$/.exec(name)
  if (m) return String.fromCodePoint(...m[1].match(/.{4}/g).map((h) => parseInt(h, 16)))
  m = /^u([0-9A-Fa-f]{4,6})$/.exec(name)
  if (m) return String.fromCodePoint(parseInt(m[1], 16))
  m = /^([A-Za-z]+)\.(?:sc|alt|\w+)$/.exec(name)
  if (m) return glyphToUnicode(m[1])
  return null
}

/** UTF-16BE bytes (as latin1) -> string. */
function utf16be(bytes) {
  const units = []
  for (let i = 0; i + 1 < bytes.length; i += 2) units.push((bytes.charCodeAt(i) << 8) | bytes.charCodeAt(i + 1))
  if (bytes.length % 2) units.push(bytes.charCodeAt(bytes.length - 1))
  return String.fromCharCode(...units)
}

const codeOf = (bytes) => {
  let c = 0
  for (let i = 0; i < bytes.length; i += 1) c = c * 256 + bytes.charCodeAt(i)
  return c
}

/** Parses a ToUnicode CMap: code space ranges, bfchar and bfrange entries. */
function parseCMap(text) {
  const map = new Map()
  const ranges = []
  const codeLengths = new Set()
  const lex = new Lexer(text)
  const tokens = []
  for (let t = lex.next(); t; t = lex.next()) tokens.push(t)
  for (let i = 0; i < tokens.length; i += 1) {
    const t = tokens[i]
    if (t.t !== 'kw') continue
    if (t.v === 'begincodespacerange') {
      for (i += 1; i < tokens.length && !(tokens[i].t === 'kw' && tokens[i].v === 'endcodespacerange'); i += 2) {
        if (tokens[i].t === 'str') codeLengths.add(tokens[i].v.bytes.length)
      }
    } else if (t.v === 'beginbfchar') {
      for (i += 1; i + 1 < tokens.length && !(tokens[i].t === 'kw' && tokens[i].v === 'endbfchar'); i += 2) {
        const src = tokens[i]
        const dst = tokens[i + 1]
        if (src.t !== 'str') continue
        codeLengths.add(src.v.bytes.length)
        const value = dst.t === 'str' ? utf16be(dst.v.bytes) : dst.t === 'name' ? glyphToUnicode(dst.v) : null
        if (value != null) map.set(codeOf(src.v.bytes), value)
      }
    } else if (t.v === 'beginbfrange') {
      for (i += 1; i < tokens.length && !(tokens[i].t === 'kw' && tokens[i].v === 'endbfrange'); ) {
        const lo = tokens[i]
        const hi = tokens[i + 1]
        const dst = tokens[i + 2]
        if (!lo || !hi || !dst || lo.t !== 'str' || hi.t !== 'str') {
          i += 1
          continue
        }
        codeLengths.add(lo.v.bytes.length)
        const a = codeOf(lo.v.bytes)
        const b = codeOf(hi.v.bytes)
        if (dst.t === '[') {
          let k = i + 3
          for (let c = a; c <= b && k < tokens.length && tokens[k].t !== ']'; c += 1, k += 1) {
            if (tokens[k].t === 'str') map.set(c, utf16be(tokens[k].v.bytes))
          }
          while (k < tokens.length && tokens[k].t !== ']') k += 1
          i = k + 1
          continue
        }
        if (dst.t === 'str') {
          const base = utf16be(dst.v.bytes)
          if (b - a <= 512) {
            // The last character increments through the range.
            const head = base.slice(0, -1)
            const last = base.charCodeAt(base.length - 1)
            for (let c = a; c <= b; c += 1) map.set(c, head + String.fromCharCode(last + (c - a)))
          } else {
            ranges.push({ a, b, base })
          }
        }
        i += 3
      }
    }
  }
  return { map, ranges, codeLengths: [...codeLengths].sort((x, y) => x - y) }
}

function lookupCMap(cmap, code) {
  const hit = cmap.map.get(code)
  if (hit !== undefined) return hit
  for (const r of cmap.ranges) {
    if (code >= r.a && code <= r.b) {
      const head = r.base.slice(0, -1)
      return head + String.fromCharCode(r.base.charCodeAt(r.base.length - 1) + (code - r.a))
    }
  }
  return undefined
}

/** Unknown widths (the standard 14 fonts ship none): a typical glyph is half an em. */
const DEFAULT_WIDTH = 0.5

class Font {
  constructor(doc, dict) {
    this.subtype = nameOf(dict?.Subtype)
    this.composite = this.subtype === 'Type0'
    this.widths = new Map()
    this.defaultWidth = DEFAULT_WIDTH
    this.encoding = new Map()
    this.cmap = null
    this.scale = 0.001

    const toUnicode = doc.streamOf(dict?.ToUnicode)
    if (toUnicode) {
      try {
        this.cmap = parseCMap(toUnicode.toString('latin1'))
      } catch {
        this.cmap = null
      }
    }

    if (this.composite) {
      const descendant = doc.resolve(doc.resolve(dict.DescendantFonts)?.[0])
      this.defaultWidth = (Number(doc.resolve(descendant?.DW)) || 1000) / 1000
      const w = doc.resolve(descendant?.W)
      if (Array.isArray(w)) {
        for (let i = 0; i < w.length; ) {
          const first = doc.resolve(w[i])
          const next = doc.resolve(w[i + 1])
          if (Array.isArray(next)) {
            next.forEach((width, k) => this.widths.set(first + k, (Number(doc.resolve(width)) || 0) / 1000))
            i += 2
          } else {
            const width = (Number(doc.resolve(w[i + 2])) || 0) / 1000
            for (let c = first; c <= next && c - first < 65536; c += 1) this.widths.set(c, width)
            i += 3
          }
        }
      }
      const enc = nameOf(doc.resolve(dict.Encoding))
      // Identity-H/V and the other predefined CJK CMaps are two bytes per code.
      this.codeLengths = this.cmap?.codeLengths?.length ? this.cmap.codeLengths : enc && /^(?:Identity|Uni)/.test(enc) ? [2] : [2]
      return
    }

    // Simple fonts: one byte per code.
    this.codeLengths = [1]
    if (this.subtype === 'Type3') {
      const matrix = doc.resolve(dict.FontMatrix)
      this.scale = Array.isArray(matrix) ? Math.abs(Number(matrix[0])) || 0.001 : 0.001
    }
    const first = Number(doc.resolve(dict.FirstChar)) || 0
    const widths = doc.resolve(dict.Widths)
    if (Array.isArray(widths)) widths.forEach((w, k) => this.widths.set(first + k, (Number(doc.resolve(w)) || 0) * this.scale))
    // A Type3 font's widths are in glyph space; with no width the em is unknown.
    if (this.subtype === 'Type3') this.defaultWidth = 0

    const encoding = doc.resolve(dict.Encoding)
    const differences = isDict(encoding) ? doc.resolve(encoding.Differences) : null
    if (Array.isArray(differences)) {
      let code = 0
      for (const item of differences) {
        const v = doc.resolve(item)
        if (typeof v === 'number') code = v
        else if (nameOf(v)) {
          const u = glyphToUnicode(nameOf(v))
          if (u != null) this.encoding.set(code, u)
          code += 1
        }
      }
    }
    // Symbol fonts and Type3 fonts without a map use private codes: no guess.
    const base = nameOf(dict.BaseFont) || ''
    this.trustLatin = this.subtype !== 'Type3' && !/Symbol|Dingbats/i.test(base)
  }

  /** Splits a shown string into glyphs: { code, text, width (em), isSpace }. */
  glyphs(bytes) {
    const out = []
    for (let i = 0; i < bytes.length; ) {
      let len = this.codeLengths[0] || 1
      if (this.codeLengths.length > 1 && this.cmap) {
        // Variable-length code space: take the shortest length that maps.
        len = this.codeLengths.find((l) => lookupCMap(this.cmap, codeOf(bytes.slice(i, i + l))) !== undefined) ?? len
      }
      const chunk = bytes.slice(i, i + len)
      i += len
      const code = codeOf(chunk)
      let text = this.cmap ? lookupCMap(this.cmap, code) : undefined
      if (text === undefined && !this.composite) text = this.encoding.get(code) ?? (this.trustLatin ? winAnsi(code) : '')
      if (text === undefined) text = ''
      const width = this.widths.get(code) ?? this.defaultWidth
      out.push({ code, text, width, isSpace: len === 1 && code === 32 })
    }
    return out
  }
}

/** A PDF text string (ActualText, metadata): UTF-16BE with a BOM, UTF-8 with a BOM, or PDFDocEncoding. */
function textString(v) {
  if (!(v instanceof PdfString)) return null
  const b = v.bytes
  if (b.startsWith('þÿ')) return utf16be(b.slice(2))
  if (b.startsWith('ï»¿')) return Buffer.from(b.slice(3), 'latin1').toString('utf8')
  return [...b].map((c) => winAnsi(c.charCodeAt(0))).join('')
}

/** A font for a content stream that names no resources: bytes read as WinAnsi. */
const PLAIN_FONT = {
  glyphs: (bytes) => [...bytes].map((ch) => {
    const code = ch.charCodeAt(0)
    return { code, text: winAnsi(code), width: DEFAULT_WIDTH, isSpace: code === 32 }
  }),
}

// ---------------------------------------------------------------------------
// Content stream interpreter
// ---------------------------------------------------------------------------

const IDENTITY = [1, 0, 0, 1, 0, 0]
const mult = (m, n) => [
  m[0] * n[0] + m[1] * n[2],
  m[0] * n[1] + m[1] * n[3],
  m[2] * n[0] + m[3] * n[2],
  m[2] * n[1] + m[3] * n[3],
  m[4] * n[0] + m[5] * n[2] + n[4],
  m[4] * n[1] + m[5] * n[3] + n[5],
]
const ROTATIONS = { 90: [0, -1, 1, 0, 0, 0], 180: [-1, 0, 0, -1, 0, 0], 270: [0, 1, -1, 0, 0, 0] }
const MAX_GLYPHS = 400_000

/**
 * Runs a page's content stream and returns every visible glyph with its
 * position: { x, y, w, size, text } in device space (y up).
 */
function runContent(doc, content, resources, rotate, glyphsOut, depth = 0) {
  const fontCache = doc.fontCache || (doc.fontCache = new Map())
  const fontFor = (res, name) => {
    const fonts = doc.resolve(doc.resolve(res)?.Font)
    const fref = fonts?.[name]
    if (!fref) return PLAIN_FONT
    const key = fref.ref ?? fref
    if (!fontCache.has(key)) {
      let font
      try {
        font = new Font(doc, doc.resolve(fref))
      } catch {
        font = PLAIN_FONT
      }
      fontCache.set(key, font)
    }
    return fontCache.get(key)
  }

  let gs = { ctm: ROTATIONS[((rotate % 360) + 360) % 360] ?? IDENTITY, font: PLAIN_FONT, size: 12, Tc: 0, Tw: 0, Th: 1, TL: 0, rise: 0 }
  const stack = []
  let Tm = IDENTITY
  let Tlm = IDENTITY
  let operands = []
  const lex = new Lexer(content)
  // Marked content. A span with /ActualText says what its glyphs read as:
  // Chrome uses it for tabular figures, whose glyphs have no Unicode mapping.
  const marked = []

  const show = (str) => {
    if (!(str instanceof PdfString)) return
    const span = marked.findLast((m) => m.actual != null)
    for (const g of gs.font.glyphs(str.bytes)) {
      if (span) {
        g.text = span.used ? '' : span.actual
        span.used = true
      }
      const m = mult(Tm, gs.ctm)
      const scaleX = Math.hypot(m[0], m[1])
      const scaleY = Math.hypot(m[2], m[3])
      const x = m[4] + gs.rise * m[2]
      const y = m[5] + gs.rise * m[3]
      const tx = (g.width * gs.size + gs.Tc + (g.isSpace ? gs.Tw : 0)) * gs.Th
      if (glyphsOut.length < MAX_GLYPHS) glyphsOut.push({ x, y, w: tx * scaleX, size: Math.abs(gs.size) * scaleY || 1, text: g.text })
      Tm = mult([1, 0, 0, 1, tx, 0], Tm)
    }
  }
  const nextLine = () => {
    // A T* with no leading set would overprint; use a normal line height instead.
    const lead = gs.TL || Math.abs(gs.size) * 1.2
    Tlm = mult([1, 0, 0, 1, 0, -lead], Tlm)
    Tm = Tlm
  }

  for (let tok = lex.next(); tok; tok = lex.next()) {
    if (tok.t !== 'kw') {
      operands.push(parseValue(lex, tok))
      if (operands.length > 64) operands = operands.slice(-16)
      continue
    }
    const op = tok.v
    const n = (i) => Number(operands[i]) || 0
    switch (op) {
      case 'q':
        stack.push({ ...gs })
        break
      case 'Q':
        if (stack.length) gs = stack.pop()
        break
      case 'cm':
        if (operands.length >= 6) gs.ctm = mult([n(0), n(1), n(2), n(3), n(4), n(5)], gs.ctm)
        break
      case 'BT':
        Tm = IDENTITY
        Tlm = IDENTITY
        break
      case 'Tf':
        gs.font = fontFor(resources, nameOf(operands[0]))
        gs.size = n(1)
        break
      case 'Tc':
        gs.Tc = n(0)
        break
      case 'Tw':
        gs.Tw = n(0)
        break
      case 'Tz':
        gs.Th = n(0) / 100
        break
      case 'TL':
        gs.TL = n(0)
        break
      case 'Ts':
        gs.rise = n(0)
        break
      case 'Td':
        Tlm = mult([1, 0, 0, 1, n(0), n(1)], Tlm)
        Tm = Tlm
        break
      case 'TD':
        gs.TL = -n(1)
        Tlm = mult([1, 0, 0, 1, n(0), n(1)], Tlm)
        Tm = Tlm
        break
      case 'Tm':
        if (operands.length >= 6) {
          Tlm = [n(0), n(1), n(2), n(3), n(4), n(5)]
          Tm = Tlm
        }
        break
      case 'T*':
        nextLine()
        break
      case 'Tj':
        show(operands[0])
        break
      case "'":
        nextLine()
        show(operands[0])
        break
      case '"':
        gs.Tw = n(0)
        gs.Tc = n(1)
        nextLine()
        show(operands[2])
        break
      case 'TJ': {
        const arr = Array.isArray(operands[0]) ? operands[0] : []
        for (const item of arr) {
          if (typeof item === 'number') Tm = mult([1, 0, 0, 1, (-item / 1000) * gs.size * gs.Th, 0], Tm)
          else show(item)
        }
        break
      }
      case 'Do': {
        // Form XObjects can hold text (headers, stamps, whole pages from some writers).
        if (depth > 8) break
        const xobjects = doc.resolve(doc.resolve(resources)?.XObject)
        const xref = xobjects?.[nameOf(operands[0])]
        const xdict = doc.resolve(xref)
        if (nameOf(xdict?.Subtype) !== 'Form') break
        const data = doc.streamOf(xref)
        if (!data) break
        const matrix = Array.isArray(xdict.Matrix) ? xdict.Matrix.map(Number) : IDENTITY
        const saved = gs
        const inner = []
        runContent(doc, data.toString('latin1'), xdict.Resources ? doc.resolve(xdict.Resources) : resources, 0, inner, depth + 1)
        // Place the form's glyphs through this page's current matrix.
        const place = mult(matrix, saved.ctm)
        for (const g of inner) {
          const x = g.x * place[0] + g.y * place[2] + place[4]
          const y = g.x * place[1] + g.y * place[3] + place[5]
          const s = Math.hypot(place[2], place[3]) || 1
          if (glyphsOut.length < MAX_GLYPHS) glyphsOut.push({ x, y, w: g.w * (Math.hypot(place[0], place[1]) || 1), size: g.size * s, text: g.text })
        }
        gs = saved
        break
      }
      case 'BMC':
        marked.push({ actual: null })
        break
      case 'BDC': {
        let props = operands[1]
        if (nameOf(props)) props = doc.resolve(doc.resolve(doc.resolve(resources)?.Properties)?.[nameOf(props)])
        marked.push({ actual: isDict(props) ? textString(doc.resolve(props.ActualText)) : null, used: false })
        break
      }
      case 'EMC':
        marked.pop()
        break
      case 'BI': {
        // Inline image: skip its binary data, which can contain anything.
        const id = content.indexOf('ID', lex.pos)
        if (id === -1) {
          lex.pos = content.length
          break
        }
        const ei = /\sEI(?=[\s]|$)/g
        ei.lastIndex = id + 3
        const m = ei.exec(content)
        lex.pos = m ? m.index + m[0].length : content.length
        break
      }
      default:
        break
    }
    operands = []
  }
}

// ---------------------------------------------------------------------------
// Layout: glyphs -> lines
// ---------------------------------------------------------------------------

/** Word gap and column gap, as fractions of the font size. */
const WORD_GAP = 0.13
const COLUMN_GAP = 1.6

function layout(glyphs) {
  const visible = glyphs.filter((g) => g.text && Number.isFinite(g.x) && Number.isFinite(g.y))
  if (!visible.length) return ''
  visible.sort((a, b) => b.y - a.y || a.x - b.x)
  const lines = []
  for (const g of visible) {
    const line = lines.at(-1)
    if (line && Math.abs(line.y - g.y) <= 0.45 * Math.max(line.size, g.size)) {
      line.glyphs.push(g)
    } else {
      lines.push({ y: g.y, size: g.size, glyphs: [g] })
    }
  }
  return lines
    .map((line) => {
      const items = line.glyphs.sort((a, b) => a.x - b.x)
      let out = ''
      let prev = null
      for (const g of items) {
        if (!g.text.trim()) {
          // Space glyphs only widen the gap; spacing is decided from positions.
          continue
        }
        if (prev) {
          // Drawn twice to fake bold: same glyph at (almost) the same place.
          if (g.text === prev.text && Math.abs(g.x - prev.x) < 0.2 * g.size) continue
          const gap = g.x - (prev.x + prev.w)
          const size = Math.max(g.size, prev.size)
          if (gap > COLUMN_GAP * size) out += '\t'
          else if (gap > WORD_GAP * size) out += ' '
        }
        out += g.text
        prev = g
      }
      return out
    })
    .filter((l) => l.trim())
    .join('\n')
}

// ---------------------------------------------------------------------------
// Fallback: content streams without a page tree
// ---------------------------------------------------------------------------

function orphanStreamText(doc) {
  const parts = []
  for (const [num, entry] of doc.objects) {
    if (entry.streamStart === undefined) continue
    const dict = entry.value
    if (isDict(dict) && (nameOf(dict.Subtype) === 'Image' || nameOf(dict.Type) === 'XRef' || nameOf(dict.Type) === 'ObjStm' || dict.Length1 !== undefined)) continue
    if (filterList(dict).some((f) => !DECODERS[f])) continue
    const data = doc.streamOf(ref(num))
    if (!data) continue
    const text = data.toString('latin1')
    if (!/T[Jj]/.test(text)) continue
    const glyphs = []
    runContent(doc, text, null, 0, glyphs)
    const t = layout(glyphs)
    if (t.trim()) parts.push(t)
  }
  return parts.join('\n')
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/** Characters that carry no text: controls (except line breaks and tabs) and replacement marks. */
const NOISE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f�-]/g

function normalize(text) {
  return text
    .replace(NOISE, '')
    .replace(/ /g, ' ')
    .replace(/[ ]+/g, ' ')
    .replace(/ ?\t[\t ]*/g, '  ')
    .replace(/[ ]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

/**
 * True when the text reads as text: enough letters and digits, and not
 * mostly symbols (a font with no Unicode map comes out as punctuation soup).
 */
function looksLikeText(text) {
  const dense = text.replace(/\s/g, '')
  if (dense.length < 32) return false
  const alnum = (dense.match(/[\p{L}\p{N}]/gu) || []).length
  return alnum / dense.length >= 0.5
}

/** @returns {{text: string, hasTextLayer: boolean, pages: number}} */
export function extractPdfText(buffer) {
  if (!Buffer.isBuffer(buffer) || !buffer.subarray(0, 1024).toString('latin1').includes('%PDF')) {
    return { text: '', hasTextLayer: false, pages: 0 }
  }
  const doc = new PdfDocument(buffer)
  const pages = doc.pages()
  const pageTexts = pages.map((page) => {
    const glyphs = []
    try {
      runContent(doc, doc.contentsOf(page), page.resources, page.rotate, glyphs)
    } catch {
      // A page that cannot be interpreted contributes nothing; the others still count.
    }
    return layout(glyphs)
  })
  let text = normalize(pageTexts.filter((t) => t.trim()).join('\n\n'))
  if (!looksLikeText(text)) {
    const orphan = normalize(orphanStreamText(doc))
    if (orphan.replace(/\s/g, '').length > text.replace(/\s/g, '').length) text = orphan
  }
  return {
    text,
    // A handful of stray glyphs is not a text layer; it is a scan with a logo.
    hasTextLayer: looksLikeText(text),
    pages: pages.length || (text ? 1 : 0),
  }
}

// ---------------------------------------------------------------------------
// Embedded page images, for OCR of scanned PDFs
// ---------------------------------------------------------------------------

/** Below this an image is a logo or a stamp, not a scanned page. */
const MIN_SCAN_SIDE = 300

const crcTable = (() => {
  const t = new Int32Array(256)
  for (let n = 0; n < 256; n += 1) {
    let c = n
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    t[n] = c
  }
  return t
})()
function crc32(buf) {
  let c = -1
  for (let i = 0; i < buf.length; i += 1) c = crcTable[(c ^ buf[i]) & 255] ^ (c >>> 8)
  return (c ^ -1) >>> 0
}
function pngChunk(type, data) {
  const len = Buffer.alloc(4)
  len.writeUInt32BE(data.length)
  const body = Buffer.concat([Buffer.from(type, 'latin1'), data])
  const crc = Buffer.alloc(4)
  crc.writeUInt32BE(crc32(body))
  return Buffer.concat([len, body, crc])
}

/** Wraps raw 8-bit (or 1-bit gray) samples as a PNG that OCR can open. */
function rawToPng(raw, width, height, channels, bits, predicted) {
  const rowBytes = Math.ceil((width * channels * bits) / 8)
  let rows
  if (predicted) {
    rows = raw // PNG predictors already prefix each row with its filter byte.
  } else {
    rows = Buffer.alloc((rowBytes + 1) * height)
    for (let y = 0; y < height; y += 1) raw.copy(rows, y * (rowBytes + 1) + 1, y * rowBytes, (y + 1) * rowBytes)
  }
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(width, 0)
  ihdr.writeUInt32BE(height, 4)
  ihdr[8] = bits
  ihdr[9] = channels === 3 ? 2 : 0
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), pngChunk('IHDR', ihdr), pngChunk('IDAT', deflateSync(rows)), pngChunk('IEND', Buffer.alloc(0))])
}

/**
 * The page-sized images in a PDF (a scan is one image per page), as files OCR
 * can read: JPEG bytes as they are, raw Flate samples wrapped as PNG. In page
 * order, at most `limit` of them.
 *
 * @returns {{ data: Buffer, mimeType: string, width: number, height: number }[]}
 */
export function extractPdfImages(buffer, { limit = 5 } = {}) {
  if (!Buffer.isBuffer(buffer) || !buffer.subarray(0, 1024).toString('latin1').includes('%PDF')) return []
  const doc = new PdfDocument(buffer)
  const out = []
  const seen = new Set()
  const take = (xref) => {
    const entry = doc.entryOf(xref)
    const dict = entry?.value
    if (!entry || entry.streamStart === undefined || seen.has(entry) || nameOf(dict?.Subtype) !== 'Image') return
    seen.add(entry)
    const width = Number(doc.resolve(dict.Width)) || 0
    const height = Number(doc.resolve(dict.Height)) || 0
    if (Math.max(width, height) < MIN_SCAN_SIDE || Math.min(width, height) < MIN_SCAN_SIDE / 3) return
    const filters = filterList(dict)
    try {
      if (filters.at(-1) === 'DCTDecode' || filters.at(-1) === 'DCT') {
        const data = doc.decodeEntry(entry, { allowImage: true })
        out.push({ data: Buffer.from(data), mimeType: 'image/jpeg', width, height })
        return
      }
      if (filters.length && filters.every((f) => DECODERS[f])) {
        const space = nameOf(doc.resolve(dict.ColorSpace))
        const channels = space === 'DeviceRGB' ? 3 : space === 'DeviceGray' ? 1 : 0
        const bits = Number(doc.resolve(dict.BitsPerComponent)) || 8
        if (!channels || (bits !== 8 && !(bits === 1 && channels === 1))) return
        const parms = doc.resolve(dict.DecodeParms)
        const predictor = Number(doc.resolve((Array.isArray(parms) ? parms.at(-1) : parms)?.Predictor)) || 1
        const raw = doc.decodeEntry(entry)
        // 1-bit PDF samples are 0 = black, which is what PNG gray means too.
        out.push({ data: rawToPng(raw, width, height, channels, bits, predictor >= 10), mimeType: 'image/png', width, height })
      }
    } catch {
      // An image we cannot unpack is skipped.
    }
  }
  for (const page of doc.pages()) {
    const xobjects = doc.resolve(doc.resolve(page.resources)?.XObject)
    if (isDict(xobjects)) for (const key of Object.keys(xobjects)) take(xobjects[key])
    if (out.length >= limit) break
  }
  if (!out.length) {
    for (const [num] of doc.objects) {
      take(ref(num))
      if (out.length >= limit) break
    }
  }
  return out.slice(0, limit)
}

/** Every positioned glyph on every page: for diagnostics and tests. */
export function pdfGlyphs(buffer) {
  const doc = new PdfDocument(buffer)
  return doc.pages().map((page) => {
    const glyphs = []
    runContent(doc, doc.contentsOf(page), page.resources, page.rotate, glyphs)
    return glyphs
  })
}
