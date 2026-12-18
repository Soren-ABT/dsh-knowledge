import { splitsNumber } from '../../shared/quantity-boundaries.mjs'

export const norm = s => s.normalize('NFC').toLowerCase().replace(/\s+/g, ' ').trim()

// A suffix of a longer label or digit sequence is not a second occurrence.
// Keep overlapping matches so "one one" in "one one one" stays ambiguous.
function* occurrences(source, marker) {
  if (!marker) return
  for (let i = source.indexOf(marker); i >= 0; i = source.indexOf(marker, i + 1)) {
    const end = i + marker.length
    if (/^[\p{L}\p{M}\p{N}_]/u.test(marker) && /[\p{L}\p{M}\p{N}_]$/u.test(source.slice(0, i))) continue
    if (/[\p{L}\p{M}\p{N}_]$/u.test(marker) && /^[\p{L}\p{M}\p{N}_]/u.test(source.slice(end))) continue
    if (/^\p{N}/u.test(marker) && splitsNumber(source, i)) continue
    if (/\p{N}$/u.test(marker) && splitsNumber(source, end)) continue
    yield i
  }
}

// Retrieval only needs one match. A viewer also needs an unambiguous span.
export function hasLocator(text, locator) {
  return !occurrences(norm(text), norm(locator)).next().done
}

function unique(source, marker) {
  const matches = occurrences(source, marker)
  return !matches.next().done && matches.next().done
}

// Enlarge a repeated phrase until only one literal occurrence remains.
// Return original whitespace so a PDF table keeps its column boundaries.
export function citationSpan(chunk, locator) {
  const words = [...chunk.matchAll(/\S+/gu)]
  const target = norm(locator)
  if (!hasLocator(chunk, locator)) return
  const count = target.split(' ').length
  const source = norm(chunk)
  for (let i = 0; i + count <= words.length; i++) {
    const slice = width => {
      const first = words[Math.max(0, i - width)]
      const last = words[Math.min(words.length - 1, i + count - 1 + width)]
      return chunk.slice(first.index, last.index + last[0].length)
    }
    const part = norm(slice(0))
    const at = occurrences(part, target).next().value
    if (at === undefined) continue
    // A PDF can join clauses with an em dash and no spaces. Exclude the
    // preceding clause's last token, which can be half a date or amount.
    const clause = at > 0 && part[at - 1] === '—' && /^\p{L}/u.test(target)
    if ((!clause && /[\p{L}\p{N}]/u.test(part.slice(0, at))) ||
        /[\p{L}\p{N}]/u.test(part.slice(at + target.length))) continue
    for (let width = 0; width <= 6; width++) {
      let value = slice(width)
      if (!width && clause) {
        // Offset in normalized text can differ from the original UTF-16
        // offset. Find the separator immediately before the target clause.
        const boundary = [...words[i][0].matchAll(/—/gu)].find(m => norm(value.slice(m.index + 1)).startsWith(target))
        if (!boundary) continue
        value = value.slice(boundary.index + 1)
      }
      const marker = norm(value)
      if (unique(source, marker)) return value
    }
    return
  }
}
