import { identifierFragments, rankingIdentifiers } from './identifier.js'

/** Bound SQL complexity independently of the agent's context character budget.
 * Uniform sampling retains both ends, including identifiers at the very end. */
export const MAX_MATCH_TERMS = 64

export function sampleTerms(input: string[], limit: number): string[] {
  if (input.length <= limit) return input
  if (limit <= 1) return input.slice(-1).slice(0, limit)
  return Array.from({ length: limit }, (_, i) => input[Math.round(i * (input.length - 1) / (limit - 1))])
}

const unsegmented = /[\p{Script_Extensions=Han}\p{Script_Extensions=Hiragana}\p{Script_Extensions=Katakana}]/u
const filler = new Set(('a an the to of in on at for and or is are was were be been it this that with from by as about '
  + 'what how why when where which who can could should would please help tell me you my your our their '
  + 'i we they he she do does did have has had if then also just like say said see get make many long after before must').split(' '))

/** Keep standalone literals and acronyms. In a sentence a short English
 * function word must not force a LIKE substring match on an unrelated row. */
export function queryWords(tokens: string[]): string[] {
  const content = tokens.filter(t => !filler.has(t.toLowerCase()) || t === t.toUpperCase())
  return content.length ? content : tokens
}

// Avoid retrieving on question syntax alone. Preserve a standalone keyword.
const pairNoise = new Set(('什么 么时 时候 么样 怎么 如何 哪个 哪些 哪里 为什 多久 多长 长时 时间 几天 多少 最晚 需要 '
  + '请问 这个 那个 可以 能不 不能 行不 不行 要不 不要 一下 一般 以后 之后 之前 帮我 我想 是不 不是 的是 是什 是多 有没有 没有 一个')
  .split(' ').filter(term => term.length === 2))

export function rankedQueryWords(tokens: string[]): string[] {
  const words = queryWords(tokens)
  const content = words.filter(word => !pairNoise.has(word))
  return content.length ? content : words
}

export function isShortCode(token: string): boolean {
  return /^(?:[a-z][0-9]|[0-9][a-z])$/i.test(token)
}

export function compileLexicalQuery(query: string) {
  const words = new Set<string>()
  // Preserve punctuation across FTS trigram boundaries, e.g. a prefix and
  // digits that occur separately in thousands of other product rows.
  const identifiers = rankingIdentifiers(query)
  for (const { value } of identifiers) words.add(value)
  const grams = new Set<string>()
  const short = new Set<string>()
  const pairs = new Set<string>()
  const tokens = queryWords(query.match(/[\p{L}\p{N}_]+/gu) ?? [])
  for (const token of tokens) {
    const chars = [...token]
    // In a sentence, short function words must not become mandatory LIKE
    // filters. A distractor containing "up" can otherwise exclude a much
    // stronger match for "how did we end up choosing the material?".
    // Keep standalone literals, uppercase acronyms and two-character codes.
    const fillerInSentence = tokens.length > 3 && /^(?:I|up|am|us|so|oh|eh|ah)$/.test(token)
    if (chars.length <= 2 && !fillerInSentence) short.add(token)
    let cursor = 0
    let searchableRun = false
    while (cursor < chars.length) {
      const cjk = unsegmented.test(chars[cursor])
      let end = cursor + 1
      while (end < chars.length && unsegmented.test(chars[end]) === cjk) end++
      const run = chars.slice(cursor, end)
      if (run.length >= 3) searchableRun = true
      if (cjk) {
        for (let i = 1; i < run.length; i++) {
          const pair = run[i - 1] + run[i]
          if (!pairNoise.has(pair) && !(run.length > 2 && /[的了吗呢吧着过]$/u.test(pair))) pairs.add(pair)
          if (i > 1) grams.add(run[i - 2] + pair)
        }
      } else if (run.length === 2 && /[a-z]/i.test(run.join('')) && /\d/.test(run.join(''))) {
        short.add(run.join(''))
      } else if (run.length >= 3) {
        words.add(run.join(''))
      }
      cursor = end
    }
    // Mixed words such as AI模型, 5G网 or 用AI can have no trigram
    // inside either script. Keep the literal across the boundary.
    if (!searchableRun && chars.length >= 3) words.add(token)
  }
  // Reserve space for mixed-script queries even when one script alone
  // exceeds the budget. Compile once per search, including the LIKE route.
  const latin = sampleTerms([...words], MAX_MATCH_TERMS - Math.min(grams.size, 16))
  const match = [...latin, ...sampleTerms([...grams], MAX_MATCH_TERMS - latin.length)]
  // The v1 and v2 fragments of two API paths must not become mandatory
  // simultaneous LIKE conditions. Retain standalone priorities such as P2.
  const fragments = identifierFragments(identifiers)
  const literals = identifiers.length
    ? [...short].filter(term => isShortCode(term) && !fragments.has(term.toLowerCase()))
    : [...short]
  return { match, short: sampleTerms(literals, MAX_MATCH_TERMS), pairs: sampleTerms([...pairs], 16) }
}
