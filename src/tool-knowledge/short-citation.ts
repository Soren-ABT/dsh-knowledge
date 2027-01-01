/** A chunk UUID is already a generation-specific, unique anchor. Decimal
 * digits pack in threes in many tokenizers, including DeepSeek V4. Keep
 * every bit, including leading zeroes. No prefix index or expiring cache. */
const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/u

export function shortCitation(chunkId: string): string | undefined {
  if (!uuid.test(chunkId)) return
  return '@' + BigInt('0x' + chunkId.replaceAll('-', '')).toString().padStart(39, '0')
}

// Tokenizers which split every digit separately can spend forty tokens
// on one anchor. Keep all UUID bytes, including leading zero bytes.
export function compactCitation(chunkId: string): string | undefined {
  if (!uuid.test(chunkId)) return
  return '@~' + Buffer.from(chunkId.replaceAll('-', ''), 'hex').toString('base64url')
}

export function citationChunkId(reference: string): string | undefined {
  if (/^@~[A-Za-z0-9_-]{22}$/u.test(reference)) {
    const bytes = Buffer.from(reference.slice(2), 'base64url')
    if (bytes.toString('base64url') !== reference.slice(2)) return
    const hex = bytes.toString('hex')
    return [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20)].join('-')
  }
  if (!/^@\d{39}$/u.test(reference)) return
  const hex = BigInt(reference.slice(1)).toString(16).padStart(32, '0')
  if (hex.length !== 32) throw new Error('Invalid citation. Run knowledge_search again.')
  return [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20)].join('-')
}
