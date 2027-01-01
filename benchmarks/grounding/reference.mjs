import { existsSync } from 'node:fs'
import { fileURLToPath, pathToFileURL } from 'node:url'

// Linear-time numeric boundary fallback used when `shared/quantity-boundaries.mjs`
// is not present in the checkout. All slices are bounded and regexes have no
// overlapping quantifiers, preventing catastrophic backtracking on arbitrary text.
const BARE_AMOUNT_RE = /^\(*\s*(?:[+±-]\s*)?(?:\p{Sc}\s*)?\p{N}(?:[.,]\p{N}|\p{N}|[ \t]+(?=\p{N}))*(?:\s*[%‰‱٪′″])?$/u

function isBoundedBareAmount(content) {
  if (content.length === 0 || content.length > 64) return false
  if (/[\r\n\u2028\u2029]/u.test(content)) return false
  return BARE_AMOUNT_RE.test(content.trim().replace(/[\p{Pd}−]/gu, '-').replace(/∓/gu, '±'))
}

export function fallbackSplitsNumber(source, at) {
  if (!at || at >= source.length) return false
  let left = at
  let right = at
  while (left > 0 && /[ \t\f\v\u00a0]/u.test(source[left - 1])) left--
  while (right < source.length && /[ \t\f\v\u00a0]/u.test(source[right])) right++
  const gap = source.slice(left, right)
  if (gap.includes('\t') || /[\r\n\u2028\u2029]/u.test(gap)) return false
  if (left === 0 || right >= source.length) return false

  const beforeRaw = source.slice(Math.max(0, left - 4), left)
  const afterRaw = source.slice(right, right + 32)
  const before = beforeRaw.normalize('NFKC').replace(/[\p{Pd}−]/gu, '-').replace(/∓/gu, '±')
  const after = afterRaw.normalize('NFKC').replace(/[\p{Pd}−]/gu, '-').replace(/∓/gu, '±')

  // Adjacent digits without whitespace (e.g. 132 split before 32, 123,400 split before 0)
  if (left === right && /\p{N}$/u.test(before) && /^\p{N}/u.test(after)) return true
  // Decimal, grouping, or ratio separators immediately adjacent to digits (e.g. 3.20, 123,400, 3:4)
  if (left === right && /[.,'’ʼ٬٫:∶]$/u.test(before) && /^\p{N}/u.test(after)) {
    const prev = source.slice(Math.max(0, left - 24), left - 1).trimEnd()
    if (!prev || /[\p{N}+±−\p{Pd}\p{Sc}]$/u.test(prev)) return true
  }
  if (left === right && /\p{N}$/u.test(before) && /^[.,'’ʼ٬٫:∶]\p{N}/u.test(after)) return true
  // Fraction slashes may include spaces around the slash (e.g. 1/2, 1 / 2)
  if (/[/⁄∕]$/u.test(before) && /^\p{N}/u.test(after)) {
    const prev = source.slice(Math.max(0, left - 24), left - 1).trimEnd()
    if (/\p{N}$/u.test(prev)) return true
  }
  if (/\p{N}$/u.test(before) && /^[/⁄∕]\s*\p{N}/u.test(after)) return true
  // Leading sign, currency symbol, or comparison operator before digits
  if (/[+±\p{Sc}!<>=~∼-]$/u.test(before) && /^(?:[+±-]|\p{Sc}|(?:[.,]\s*)?\p{N})/u.test(after)) return true
  // Trailing percent/permille or currency symbol attached to a number
  if (/\p{N}$/u.test(before) && /^[%‰‱٪]/u.test(after)) return true
  if (/\p{N}$/u.test(before) && /^\p{Sc}(?![ \t]*(?:[+±-][ \t]*)?(?:[.,][ \t]*)?\p{N})/u.test(after)) return true
  // Bookkeeping parentheses around a bare amount: (500)
  if (before.endsWith('(')) {
    const close = source.indexOf(')', right)
    if (close >= right && isBoundedBareAmount(source.slice(right, close))) return true
  }
  if (/[\p{N}%‰‱٪\p{Sc}]$/u.test(before) && after.startsWith(')')) {
    const open = source.lastIndexOf('(', left - 1)
    if (open >= 0 && isBoundedBareAmount(source.slice(open + 1, left))) return true
  }
  // Superscript/subscript powers and scientific notation
  if (/\p{N}$/u.test(before) && /^(?:[⁺⁻₊₋]\s*)?[⁰¹²³⁴⁵⁶⁷⁸⁹₀-₉]/u.test(afterRaw)) return true
  if (/\p{N}$/u.test(before) && /^(?:[Ee^]|\*\*)\s*(?:[+±-]\s*)?\p{N}/u.test(after)) return true
  // Mixed fractions (5 1/2) and space-grouped 3-digit numbers (100 000)
  if (/\p{N}$/u.test(before) && /^\p{N}+\s*[/⁄∕]\s*\p{N}/u.test(after)) return true
  if (/\p{N}$/u.test(before) && /^\p{N}{3}(?!\p{N})/u.test(after)) return true
  return false
}

async function loadSplitsNumber() {
  const sharedPath = fileURLToPath(new URL('../../shared/quantity-boundaries.mjs', import.meta.url))
  if (!existsSync(sharedPath)) return fallbackSplitsNumber
  try {
    const mod = await import(pathToFileURL(sharedPath).href)
    return typeof mod.splitsNumber === 'function' ? mod.splitsNumber : fallbackSplitsNumber
  } catch {
    return fallbackSplitsNumber
  }
}

const splitsNumber = await loadSplitsNumber()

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
