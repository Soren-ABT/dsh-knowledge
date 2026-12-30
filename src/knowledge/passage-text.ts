import { createHash } from 'node:crypto'

export interface PassageText { text: string; approximate?: true }
const digest = (text: string) => createHash('sha256').update(text).digest('hex')

/** Linear-time suffix/prefix matching. A match suggests an overlap, but
 * only the stored source digest can establish the original coordinates. */
function overlap(left: string, right: string): number {
  const n = Math.min(left.length, right.length, 65536)
  if (!n) return 0
  const prefix = new Int32Array(n)
  for (let i = 1, matched = 0; i < n; i++) {
    while (matched && right[i] !== right[matched]) matched = prefix[matched - 1]!
    if (right[i] === right[matched]) matched++
    prefix[i] = matched
  }
  let matched = 0
  for (let i = left.length - n; i < left.length; i++) {
    while (matched && (matched === n || right[matched] !== left[i])) matched = prefix[matched - 1]!
    if (right[matched] === left[i]) matched++
  }
  return matched
}

export function passageText(chunks: ReadonlyArray<{ index: number; text: string }>, hash?: string): PassageText {
  const parts = chunks.slice().sort((a, b) => a.index - b.index).map(row => row.text)
  const projection = parts.join('\n\n')
  if (hash) {
    if (digest(projection) === hash) return { text: projection }
    const cuts = parts.map((part, i) => i === 0 ? 0 : overlap(parts[i - 1]!, part))
    for (const gap of ['\n\n', '\n', ' ', '']) {
      const candidate = parts.map((part, i) => i === 0 ? part : cuts[i] ? part.slice(cuts[i]) : gap + part).join('')
      if (digest(candidate) === hash) return { text: candidate }
    }
  }
  return { text: projection, approximate: true }
}
