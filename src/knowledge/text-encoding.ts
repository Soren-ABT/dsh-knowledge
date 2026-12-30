import { parseHtml } from './html-dom.js'
import { isUtf8 } from 'node:buffer'

function byteOrderMark(bytes: Uint8Array): string | undefined {
  if (bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) return 'utf-8'
  if (bytes[0] === 0xff && bytes[1] === 0xfe) return 'utf-16le'
  if (bytes[0] === 0xfe && bytes[1] === 0xff) return 'utf-16be'
}

const charsetPattern = /;\s*charset\s*=\s*(?:"([^"]*)"|([^;\s]*))/i
function declaredCharset(mime?: string): string | undefined {
  const field = mime?.match(charsetPattern)
  return (field?.[1] ?? field?.[2])?.trim() || undefined
}

/** Preserve a literal U+FFFD in valid UTF-8. GB18030 includes GBK and is
 * used for unlabelled Chinese exports when strict UTF-8 decoding fails. */
export function decodeText(bytes: Uint8Array, mime?: string): string {
  const bom = byteOrderMark(bytes)
  if (bom) return new TextDecoder(bom).decode(bytes)
  const declared = declaredCharset(mime)
  for (const encoding of new Set([declared, 'utf-8', 'gb18030'])) {
    if (!encoding) continue
    try { return new TextDecoder(encoding, { fatal: true }).decode(bytes) } catch { /* try the next encoding */ }
  }
  return new TextDecoder().decode(bytes)
}

/** XML parts declare their own encoding. Inspect bounded leading bytes
 * before decoding so UTF-16 names, relationships and body text agree. */
export function decodeMarkup(bytes: Buffer, html = false, mime?: string): string {
  const signature = bytes.length >= 4 ? bytes.readUInt32BE(0) : -1
  const le32 = signature === 0xfffe0000 || signature === 0x3c000000
  if (le32 || signature === 0x0000feff || signature === 0x0000003c) {
    if (bytes.length % 4) throw new Error('Truncated UTF-32 markup')
    const strings: string[] = [], points: number[] = []
    for (let i = signature === 0xfffe0000 || signature === 0x0000feff ? 4 : 0; i < bytes.length; i += 4) {
      const point = le32 ? bytes.readUInt32LE(i) : bytes.readUInt32BE(i)
      if (point > 0x10ffff || (point >= 0xd800 && point <= 0xdfff)) throw new Error('Invalid UTF-32 markup')
      points.push(point)
      if (points.length === 2048) { strings.push(String.fromCodePoint(...points)); points.length = 0 }
    }
    return strings.join('') + String.fromCodePoint(...points)
  }
  let encoding = byteOrderMark(bytes)
  if (!encoding && bytes.length >= 4) {
    if (bytes[0] === 0 && bytes[1] === 60 && bytes[2] === 0) encoding = 'utf-16be'
    if (bytes[0] === 60 && bytes[1] === 0 && bytes[3] === 0) encoding = 'utf-16le'
  }
  encoding ??= declaredCharset(mime)
  if (!encoding) {
    const prefix = bytes.toString('latin1', 0, 1024)
    encoding = /^<\?xml\s+[^?]*?\bencoding\s*=\s*['"]([a-z0-9._-]+)['"]/i.exec(prefix)?.[1]
    if (!encoding && html) {
      for (const meta of Array.from(parseHtml(prefix).querySelectorAll('meta'))) {
        const charset = meta.getAttribute('charset')?.trim()
        const legacy = meta.getAttribute('http-equiv')?.trim().toLowerCase() === 'content-type'
        encoding = charset || (legacy ? declaredCharset(meta.getAttribute('content') ?? '') : undefined)
        if (encoding) break
      }
    }
  }
  if (html) {
    if (encoding) {
      try { return new TextDecoder(encoding, { fatal: false }).decode(bytes) } catch { /* unknown charset label */ }
    }
    return decodeText(bytes)
  }
  return new TextDecoder(encoding ?? 'utf-8', { fatal: true }).decode(bytes)
}

/** A download contains the original bytes. Without a BOM, a valid declared
 * charset or valid UTF-8, leave its encoding unspecified. Validate legacy
 * declarations in bounded blocks to avoid another whole-document allocation. */
export function originalContentType(mime: string, bytes: Uint8Array): string {
  if (!/^text\//i.test(mime)) return mime
  const base = mime.replace(new RegExp(charsetPattern.source, 'gi'), '').trim()
  let encoding = byteOrderMark(bytes)
  const declared = declaredCharset(mime)
  if (!encoding && declared) {
    try {
      const decoder = new TextDecoder(declared, { fatal: true })
      if (decoder.encoding === 'utf-8') {
        if (isUtf8(bytes)) encoding = 'utf-8'
      } else {
        for (let at = 0; at < bytes.length; at += 65_536) decoder.decode(bytes.subarray(at, at + 65_536), { stream: true })
        decoder.decode()
        encoding = decoder.encoding
      }
    } catch { /* unsuitable declaration */ }
  }
  if (!encoding && isUtf8(bytes)) encoding = 'utf-8'
  return encoding ? base + '; charset=' + encoding : base
}

/** Validate the complete original in fixed-size blocks before sending headers. */
export function originalContentSniffer(mime: string) {
  const base = mime.replace(new RegExp(charsetPattern.source, 'gi'), '').trim()
  const inspect = /^text\//i.test(mime)
  const probes: TextDecoder[] = []
  if (inspect) for (const name of new Set([declaredCharset(mime), 'utf-8'])) {
    if (name) try { probes.push(new TextDecoder(name, { fatal: true })) } catch { /* unsupported */ }
  }
  const prefix: number[] = []
  return {
    update(bytes: Uint8Array) {
      if (!inspect) return
      for (let i = 0; prefix.length < 3 && i < bytes.length; i++) prefix.push(bytes[i]!)
      for (let i = probes.length - 1; i >= 0; i--) {
        try { probes[i]!.decode(bytes, { stream: true }) } catch { probes.splice(i, 1) }
      }
    },
    finish() {
      if (!inspect) return mime
      let encoding = byteOrderMark(Uint8Array.from(prefix))
      for (const decoder of probes) {
        if (encoding) break
        try { decoder.decode(); encoding = decoder.encoding } catch { /* incomplete final character */ }
      }
      return encoding ? base + '; charset=' + encoding : base
    },
  }
}
