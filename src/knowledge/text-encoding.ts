import { isUtf8 } from 'node:buffer'

function byteOrderMark(bytes: Uint8Array): string | undefined {
  if (bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) return 'utf-8'
  if (bytes[0] === 0xff && bytes[1] === 0xfe) return 'utf-16le'
  if (bytes[0] === 0xfe && bytes[1] === 0xff) return 'utf-16be'
  return undefined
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
