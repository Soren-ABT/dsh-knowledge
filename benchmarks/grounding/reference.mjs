export const norm = s => s.normalize('NFC').toLowerCase().replace(/\s+/g, ' ').trim()

// A suffix of a longer label or digit sequence is not a second occurrence.
// Keep overlapping matches so "one one" in "one one one" stays ambiguous.
function unique(source, marker) {
  let found = false
  for (let i = source.indexOf(marker); i >= 0; i = source.indexOf(marker, i + 1)) {
    if (/^[\p{L}\p{M}\p{N}]/u.test(marker) && /[\p{L}\p{M}\p{N}]$/u.test(source.slice(0, i))) continue
    if (/[\p{L}\p{M}\p{N}]$/u.test(marker) && /^[\p{L}\p{M}\p{N}]/u.test(source.slice(i + marker.length))) continue
    if (found) return false
    found = true
  }
  return found
}

// Enlarge a repeated phrase until only one literal occurrence remains.
// Return original whitespace so a PDF table keeps its column boundaries.
export function citationSpan(chunk, locator) {
  const words = [...chunk.matchAll(/\S+/gu)]
  const target = norm(locator)
  if (!target) return
  const count = target.split(' ').length
  const source = norm(chunk)
  for (let i = 0; i + count <= words.length; i++) {
    const slice = width => {
      const first = words[Math.max(0, i - width)]
      const last = words[Math.min(words.length - 1, i + count - 1 + width)]
      return chunk.slice(first.index, last.index + last[0].length)
    }
    const part = norm(slice(0))
    const at = part.indexOf(target)
    if (at < 0 || /[\p{L}\p{N}]/u.test(part.slice(0, at) + part.slice(at + target.length))) continue
    for (let width = 0; width <= 6; width++) {
      const value = slice(width)
      const marker = norm(value)
      if (unique(source, marker)) return value
    }
    return
  }
}
