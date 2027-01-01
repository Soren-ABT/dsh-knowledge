export interface StrictIdentifier {
  readonly value: string
  readonly kind: 'numeric' | 'compound'
}

export function isRecordKey(id: StrictIdentifier) {
  if (id.kind !== 'compound') return false
  return /^[a-z]{1,12}[-_/:.]?\d{2,12}[a-z]?(?:[-_][a-z\d]{1,12})?$/iu.test(id.value)
    || /^[a-z]{1,6}\d{1,6}[a-z]{1,6}\d{1,6}$/iu.test(id.value)
    || /^\d{2,10}[-_/][a-z]{2,12}$/iu.test(id.value)
}

// Chinese prose rarely has spaces on both sides of an ASCII model number.
// Reject token continuations such as a suffix, extension, path or larger key.
const IDENTIFIER_WORD_CHAR = /[a-z0-9_]/i

/** Strict identifiers are the only non-language signal allowed to trigger an
 * automatic search. Pure numbers must be 6–32 digits; model/version/error-code
 * tokens contain digits. Also preserve snake_case and dotted settings. */
export function extractStrictIdentifiers(text: string): StrictIdentifier[] {
  const found: StrictIdentifier[] = []
  // A short number on its own does not establish a lookup. A directly
  // attached field label followed by 的 ("节点17的状态") identifies a row.
  // Avoid treating a quantity, date or ordinal as a record identifier.
  for (const [value] of text.matchAll(/\p{Script=Han}\p{Script=Han}(?<![第是为在有了到达至于约超近共等])\d{1,5}(?=的)/gu)) {
    found.push({ value, kind: 'numeric' })
  }
  const numeric = /\d{6,32}/g
  for (const match of text.matchAll(numeric)) {
    const value = match[0]
    const index = match.index
    const before = index > 0 ? text[index - 1] : undefined
    const after = index + value.length < text.length ? text[index + value.length] : undefined
    if ((before === undefined || !IDENTIFIER_WORD_CHAR.test(before))
      && (after === undefined || !IDENTIFIER_WORD_CHAR.test(after))) {
      found.push({ value, kind: 'numeric' })
    }
  }
  // Tokenize the whole compound first, then enforce the length. A bounded
  // regex alone would incorrectly accept the first 64 characters of a longer
  // attacker-controlled token.
  for (const token of text.match(/[A-Za-z0-9][A-Za-z0-9._:/-]*[A-Za-z0-9]/g) ?? []) {
    if (token.length < 3 || token.length > 64 || /^\d+$/.test(token)) continue
    // Punctuated initialisms (e.g., i.e., U.S.A.) are not settings.
    if (/^[a-z](?:\.[a-z])+$/i.test(token)) continue
    // A decimal measurement is often a hypothetical input to a question.
    // Keep versions with a prefix or multiple dots as identifiers.
    if (/^\d+\.\d+$/.test(token)) continue
    if (!/\d/.test(token) && !/^[a-z][a-z0-9]*(?:[_.][a-z0-9]+)+$/i.test(token)) continue
    if (/^(?:https?|ftp):\/\//i.test(token) || /^www\./i.test(token)) continue
    found.push({ value: token, kind: 'compound' })
  }
  const seen = new Set<string>()
  return found.filter(identifier => {
    const key = `${identifier.kind}:${identifier.value.toLowerCase()}`
    if (seen.has(key)) return false
    seen.add(key)
    return true
  })
}

/** A two-character component inside a path isn't a separate mandatory code. */
export function identifierFragments(ids: readonly StrictIdentifier[]): Set<string> {
  return new Set(ids.flatMap(id => id.value.toLowerCase().split(/[^a-z0-9_]+/)))
}

/** Reserve strong lexical promotion for lookups. An alphanumeric term in
 * a full prose sentence (a scientific finding, for example) may have many
 * written forms. Keep the original word or trigram weighting in that case.
 * Backticks and setting names convey an explicit literal even in prose. */
export function rankingIdentifiers(query: string): StrictIdentifier[] {
  const ids = extractStrictIdentifiers(query)
  if (!ids.length || /\p{Script=Han}/u.test(query)) return ids
  const words = query.match(/[a-z0-9._:/-]+/gi) ?? []
  if (words.length <= 4) return ids
  return ids.filter(({ value }) => value.includes('_') || query.includes('`' + value + '`'))
}

export function containsStrictIdentifier(text: string, identifier: StrictIdentifier): boolean {
  return strictIdentifierOffset(text, identifier) !== -1
}

export function strictIdentifierOffset(text: string, identifier: StrictIdentifier): number {
  return identifierOffsets(text, identifier).next().value ?? -1
}

/** Scan once when looking for a more informative occurrence of the same key. */
export function* identifierOffsets(text: string, identifier: StrictIdentifier): Generator<number, undefined> {
  // Fold ASCII only. Unicode case conversion can change UTF-16 offsets.
  const haystack = text.replace(/[A-Z]+/g, token => token.toLowerCase())
  const needle = identifier.value.toLowerCase()
  let index = haystack.indexOf(needle)
  while (index >= 0) {
    const before = index > 0 ? haystack[index - 1] : undefined
    const afterIndex = index + needle.length
    const after = afterIndex < haystack.length ? haystack[afterIndex] : undefined
    if (identifierBoundary(haystack, index - 1, before, identifier.kind, 'before')
      && identifierBoundary(haystack, afterIndex, after, identifier.kind, 'after')) yield index
    index = haystack.indexOf(needle, index + 1)
  }
}

function identifierBoundary(
  text: string,
  index: number,
  char: string | undefined,
  kind: StrictIdentifier['kind'],
  side: 'before' | 'after',
): boolean {
  if (char === undefined) return true
  if (IDENTIFIER_WORD_CHAR.test(char)) return false
  if (kind === 'numeric' || !/[.:/-]/.test(char)) return true
  const outward = side === 'before' ? text[index - 1] : text[index + 1]
  return outward === undefined || !IDENTIFIER_WORD_CHAR.test(outward)
}
