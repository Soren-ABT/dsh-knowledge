import { snapSliceEnd, snapSliceStart } from '../knowledge/text-safety.js'
import { quantityConstraint } from './quantity-evidence.js'
import { stripQuestionSuffixes } from '../knowledge/keyword-evidence.js'

/** How many prior user messages the short-follow-up query planner may consult. */
export const AUTO_RETRIEVE_CONTEXT_TURNS = 2

interface AutoRetrieveQueryPlan {
  readonly primary: string
  readonly enhanced?: string
  readonly subject?: string
  readonly remembered: string
  readonly refersBack: boolean
  readonly identifiers: StrictIdentifier[]
}

export interface StrictIdentifier {
  readonly value: string
  readonly kind: 'numeric' | 'compound' | 'code'
}

const CONTINUATION = /^(?:(?:what|how) about\b|then\b|next\b|continue\b|接着|然后|继续)|呢[？?。！!]*$/iu
// Han and kana often touch a code without whitespace. Keep letters in
// alphabetic words and all adjacent digits inside the same identifier.
const IDENTIFIER_WORD_CHAR = /(?!(?:\p{Script=Han}|\p{Script=Hiragana}|\p{Script=Katakana}))[\p{L}\p{M}\p{N}_]/u

const cjkCharacter = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}ー]/u
const cjkRuns = new RegExp(cjkCharacter.source + '+', 'gu')
const compoundTokens = /[A-Za-z0-9][A-Za-z0-9._:/-]*[A-Za-z0-9]/g
const querySegments = new RegExp('(?:[a-z0-9]|' + cjkCharacter.source + ')+', 'giu')

/** Current-turn-first query planning. A second history-enhanced variant is
 * created only for short/deictic turns; KnowledgeService performs RRF over the
 * primary and enhanced lexical rankings. */
export function planAutoRetrieveQueries(
  text: string,
  contextText: string | readonly string[] | undefined,
): AutoRetrieveQueryPlan {
  const { cleaned, identifiers, remembered, refersBack, continuation } = describeTurn(text)
  // A pronoun-only follow-up may be entirely removed by stopword cleaning
  // (for example "it?"). Keep a bounded alphanumeric/CJK form as the current
  // primary so history can augment it without replacing the user's message.
  const primary = cleaned.length > 0
    ? cleaned
    : boundQueryChars((text.match(querySegments) ?? []).join(' '), 200)
  const plan = { primary, identifiers, remembered, refersBack }
  if ((!refersBack && !continuation) || contextText === undefined) return plan

  let history: string[]
  if (typeof contextText === 'string') {
    let raw = contextText.trim()
    const current = text.trim()
    if (current.length > 0 && raw.endsWith(current)) raw = raw.slice(0, -current.length).trim()
    history = raw.length > 0 ? [raw] : []
  } else {
    history = [...contextText].slice(-AUTO_RETRIEVE_CONTEXT_TURNS)
  }

  // The latest real subject wins. An earlier topic or record number must
  // not qualify evidence for a question about the one just discussed.
  for (const raw of history.reverse()) {
    const previous = describeTurn(raw)
    const subject = previous.remembered
    if (!subject) continue
    // A named next stage can use earlier context for ranking but must
    // never borrow a previous record code or qualify on its terms alone.
    if (subject === primary || (!refersBack && previous.identifiers.length)) break
    const addition = boundQueryChars(subject, 200 - primary.length - 1)
    // A timing word can become the only indexed term when searching for
    // a short subject or record code. Search that subject separately.
    const enhanced = refersBack && (previous.identifiers.length || [...subject].length < 3)
      ? subject : primary + ' ' + addition
    return { ...plan, subject, enhanced, identifiers: previous.identifiers }
  }
  return plan
}

// Distinguish "OK, thanks" and "HI there" from "OK leave" and "zone HI".
function withoutGreeting(text: string) {
  return text.replace(/^\s*(?:HI|OK)\b(?:\s*[,!，！]\s*(?=[a-z]|[A-Z][a-z])|\s+(?=(?:there|thanks?|please|can|could|would)\b))/u, '')
}

const reference = /^(?:it|its|this|that|these|those|they|them|their)$/
const auxiliary = /^(?:can|could|should|would|will|may|might|must|do|does|did|has|have|had)$/
const qualifiers = new Set((
  'one ones will may might must still again exactly already now today tomorrow yet '
  + 'time date day long soon much many often far early late earliest latest soonest first '
  + 'due overdue expected scheduled supposed allowed going able'
).split(' '))

// A short reference can include an arbitrary predicate ("can it reopen?",
// "can I reschedule it?"). An additional noun or a determiner followed by
// a topic ("what about that shuttle?") supplies a subject of its own.
function englishReference(words: string[]) {
  const terms = words.filter(word => !reference.test(word) && !RETRIEVE_STOPWORDS.has(word) && !qualifiers.has(word))
  if (!terms.length) return true
  if (terms.length > 1) return false
  const index = words.indexOf(terms[0])
  const before = words[index - 1]
  if (/^(?:i|we|you)$/.test(before) && reference.test(words[index + 1])) return true
  if (!words.slice(0, index).some(word => reference.test(word))) return false
  if (/^(?:it|its|they|their|be|been)$/.test(before) || auxiliary.test(before)) return true
  if (/^(?:this|that|these|those)$/.test(before)) return auxiliary.test(words[index - 2])
  return before === 'to' && /^(?:expected|scheduled|supposed|allowed|going|able)$/.test(words[index - 2])
}

function asksAboutPrevious(text: string) {
  const tokens = stripQuestionSuffixes(withoutGreeting(text)).toLowerCase().match(/[\p{L}\p{M}\p{N}]+/gu) ?? []
  if (tokens.some(word => reference.test(word))) return englishReference(tokens)
  const words = tokens.join(' ')
  return /^(?:and |then )?(?:when|where|why|who|how(?: long| soon| much| many| often| far)?|(?:what|which) (?:time|date|day)|what next|continue)(?: exactly| please)?$/i.test(words)
    || /^(?:那|然后|请问)?(?:它们?|这个|那个)?(?:什么时候|何时|多久|多长时间|几点|哪里|在哪里|为什么|怎么做|怎么处理|多少钱|继续|第[一二三四五六七八九十百千万\d]+步)(?:到期|到达|到|完成|开始|结束|发货)?(?:呢|吗)?$/u.test(words)
    || /^(?:那|然后|请问)?(?:它们?|这个|那个)(?:还|又|都)?(?:有|是)?(?:什么|哪些|多少)?(?:要求|限制|条件|价格|费用|状态|进度|时间|安排|步骤)?(?:呢|吗)?$/u.test(words)
    || /^(?:(?:これ|それ|あれ)は?)?(?:いつ|どこ)(?:ですか)?$/u.test(words)
    || /^(?:이건|그건|저건)?\s*(?:언제|어디)(?:인가요|예요|에요)?$/u.test(words)
}

function describeTurn(text: string) {
  // Remove impersonal framing before extracting codes ("OK" in "is it OK
  // to ...") or remembering a generic word such as "possible" as a subject.
  const request = text.replace(/^\s*(?:(?:is|was) it|(?:would|could|will) it be) (?:ok(?:ay)?|possible|true|safe|necessary|allowed) (?:to|that) /i, '')
  const cleaned = cleanRetrieveQuery(request, true)
  const identifiers = extractStrictIdentifiers(request)
  // Apply the length gate to the full message, before removing any filler.
  const short = text.trim().length <= 40 && !identifiers.length
  const refersBack = short && asksAboutPrevious(request)
  const continuation = short && !refersBack && CONTINUATION.test(request.trim())
  const remembered = !refersBack && (identifiers.length || topicKeywords(retrieveKeywords(cleaned)).length) ? cleaned : ''
  return { cleaned, identifiers, remembered, refersBack, continuation }
}

/** Longest explicit base name wins. CJK names use natural substring matching;
 * latin/id-like names require token boundaries so `docs` does not capture
 * `docs-private`. */
export function findNamedBase(bases: readonly { id: string; name: string }[], text: string) {
  const normalized = text.normalize('NFC')
  const haystack = normalized.toLowerCase().normalize('NFC')
  let best: { id: string; name: string; index: number } | undefined
  for (const base of bases) {
    const name = base.name.trim().toLowerCase().normalize('NFC')
    if (!name || (best && (best.name.length > name.length ||
      (best.name.length === name.length && best.name.localeCompare(name) <= 0)))) continue
    const index = /^[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}ー]+$/u.test(name)
      ? haystack.indexOf(name) : identifierIndex(haystack, name, 'compound')
    if (index >= 0) best = { id: base.id, name, index }
  }
  if (!best) return undefined
  // Remove only the matched occurrence before tokenizing. A second ID
  // mentioned outside the scope phrase remains mandatory in the evidence.
  // Preserve uppercase codes outside the base name.
  const input = normalized.length === haystack.length ? normalized : haystack
  const rest = input.slice(0, best.index) + ' ' + input.slice(best.index + best.name.length)
  // A bare number joined directly to prose (订单号12345678) can be the
  // requested record itself. Keep its exact-match requirement in that case.
  const adjacent = (haystack[best.index - 1] ?? '') + (haystack[best.index + best.name.length] ?? '')
  const attachedNumber = /^\d+$/.test(best.name) && /\p{L}/u.test(adjacent)
  const separateQuery = topicKeywords(retrieveKeywords(rest)).length || extractStrictIdentifiers(rest).length
  return { id: best.id, request: separateQuery && !attachedNumber ? rest : text }
}

// Uppercase codes can coincide with a greeting, pronoun or preposition.
// Keep ambiguous ones in mixed-case questions and next to CJK text.
function shortCode(word: string, mixedCase: boolean) {
  return /^[A-Z]{2}$/.test(word) && word !== 'ID' && (mixedCase || !RETRIEVE_STOPWORDS.has(word.toLowerCase()))
}

/** Pure numbers must be 6–32 digits. Model/version/error-code tokens
 * must be 3–64 ASCII token characters and contain a digit. */
function extractStrictIdentifiers(text: string): StrictIdentifier[] {
  text = withoutGreeting(text)
  const found: StrictIdentifier[] = []
  const mixedCase = /[a-z]/.test(text) || cjkCharacter.test(text)
  const collect = (pattern: RegExp, kind: StrictIdentifier['kind']) => {
    for (const { 0: value, index } of text.matchAll(pattern)) {
      if (kind === 'code' && !shortCode(value, mixedCase)) continue
      if (kind === 'compound' && (value.length < 3 || value.length > 64 || !/\d/.test(value)
        || /^\d+$/.test(value) || /^(?:(?:https?|ftp):\/\/|www\.)/i.test(value))) continue
      if (identifierBoundary(text, index - 1, kind, -1)
        && identifierBoundary(text, index + value.length, kind, 1)) found.push({ value, kind })
    }
  }
  collect(/\d{6,32}/g, 'numeric')
  // Match the whole token before checking length so a long ID cannot
  // introduce a shorter prefix as a required match.
  collect(compoundTokens, 'compound')
  collect(/[A-Z]{2}/g, 'code')
  const seen = new Set<string>()
  return found.filter(identifier => {
    const key = `${identifier.kind}:${identifier.value.toLowerCase()}`
    if (seen.has(key)) return false
    seen.add(key)
    return true
  })
}

export function containsStrictIdentifier(text: string, identifier: StrictIdentifier): boolean {
  if (identifier.kind === 'code') return identifierIndex(text, identifier.value, identifier.kind) >= 0
  return identifierIndex(text.toLowerCase(), identifier.value.toLowerCase(), identifier.kind) >= 0
}

function identifierIndex(haystack: string, needle: string, kind: StrictIdentifier['kind']): number {
  if (!needle) return -1
  let index = haystack.indexOf(needle)
  while (index >= 0) {
    if (identifierBoundary(haystack, index - 1, kind, -1)
      && identifierBoundary(haystack, index + needle.length, kind, 1)) return index
    index = haystack.indexOf(needle, index + 1)
  }
  return -1
}

function characterAt(text: string, index: number): string {
  const point = text.codePointAt(snapSliceEnd(text, index))
  return point === undefined ? '' : String.fromCodePoint(point)
}

function identifierBoundary(text: string, index: number, kind: StrictIdentifier['kind'], direction: -1 | 1): boolean {
  const char = characterAt(text, index)
  if (IDENTIFIER_WORD_CHAR.test(char)) return false
  if (kind === 'numeric' || !/[.:/-]/.test(char)) return true
  return !IDENTIFIER_WORD_CHAR.test(characterAt(text, index + direction))
}

/** Common conversational filler that carries no retrieval signal (English words,
 *  Chinese interjections/fronters — whole-token matches only, no segmentation). */
const RETRIEVE_STOPWORDS = new Set([
  'a', 'an', 'the', 'to', 'of', 'in', 'on', 'at', 'for', 'and', 'or', 'is', 'are', 'was', 'were',
  'be', 'been', 'it', 'this', 'that', 'with', 'from', 'by', 'as', 'about', 'what', 'how', 'why',
  'when', 'where', 'which', 'who', 'can', 'could', 'should', 'would', 'please', 'help', 'tell',
  'know', 'want', 'look', 'find', 'search', 'explain', 'describe', 'me', 'you', 'my', 'your',
  'our', 'their', 'i', 'we', 'they', 'he', 'she', 'do', 'does', 'did', 'have', 'has', 'had', 'if',
  'then', 'also', 'just', 'like', 'say', 'said', 'see', 'get', 'make',
  'hello', 'hi', 'hey', 'ok', 'okay', 'there', 'thanks', 'thank', 'uh', 'um',
  '请问', '帮我', '一下', '知道', '我想', '我问', '看看', '查查', '这个', '那个', '我们', '你们', '他们',
])

/** Tokenize into latin words (≥2 chars, stopword-filtered) plus CJK bigrams —
 *  Chinese has no word boundaries, so bigrams keep the query's signal without
 *  a segmenter. */
function retrieveKeywords(text: string): string[] {
  const out: string[] = []
  for (const segment of text.match(querySegments) ?? []) {
    if (segment.length === 0) continue
    if (/^[a-z0-9]+$/i.test(segment)) {
      const lower = segment.toLowerCase()
      if (lower.length >= 2 && !RETRIEVE_STOPWORDS.has(lower)) out.push(lower)
      continue
    }
    const runs = segment.match(cjkRuns) ?? []
    for (const run of runs) {
      const chars = Array.from(run)
      for (let i = 1; i < chars.length; i++) out.push(chars[i - 1]! + chars[i]!)
    }
  }
  return [...new Set(out)]
}

/** Generic CJK bigrams with no topic signal (question tails, filler) — the
 *  topic-aware throttle must ignore these, or '制度是什么' vs '流程是什么'
 *  would share '什么' and read as the same topic. Also covers spoken filler
 *  (好的/收到/哈哈…) so a pure-acknowledgement message carries no retrieval
 *  signal and never triggers a search. */
const RETRIEVE_GENERIC_BIGRAMS = new Set([
  '什么', '是什', '怎么', '么样', '如何', '为什', '哪个', '哪些', '哪里', '怎样',
  '这样', '那样', '这个', '那个', '一下', '请问', '帮我', '知道', '应该', '可以', '需要',
  '好的', '收到', '谢谢', '哈哈', '嗯嗯', '呵呵', '嘻嘻', '嘿嘿', '哦哦', '啊啊', '嗯呢',
  '好吧', '是的', '没错', '对啊', '对呀', '是吗', '明白', '了解', '行吧', '算了', '没事',
  '你好', '您好', '再见', '拜拜', '早安', '晚安', '加油', '辛苦', '感谢', '客气', '不错', '挺好',
])

/** Topic signal of a query: keywords minus generic bigrams. */
function topicKeywords(keywords: string[]): string[] {
  return keywords.filter(keyword => !RETRIEVE_GENERIC_BIGRAMS.has(keyword))
}

/** True when a CJK run is a single unit repeated (哈哈哈哈, 好的好的好的,
 *  哈哈哈…): pure spoken filler. Its cross-boundary bigrams (好的/的好) would
 *  otherwise form a bogus topic signal and could retrieve a chunk that merely
 *  contains the filler word. */
function isRepetitiveRun(run: string): boolean {
  if (run.length < 4) return false
  const chars = [...run]
  if (chars.every(ch => ch === chars[0])) return true
  const pair = run.slice(0, 2)
  if (run.length % 2 === 0 && run === pair.repeat(run.length / 2)) return true
  const triple = run.slice(0, 3)
  if (run.length % 3 === 0 && run === triple.repeat(run.length / 3)) return true
  return false
}

/** Build the BM25 query: drop English stopwords but keep CJK runs WHOLE — the
 *  FTS lane matches CJK via trigram windows (OR'd), so splitting Chinese into
 *  space-separated bigrams would turn them into AND'd LIKE filters and make
 *  the query implausibly strict. */
export function cleanRetrieveQuery(text: string, preserveCodes = false): string {
  text = withoutGreeting(text)
  const parts: string[] = []
  const mixedCase = /[a-z]/.test(text) || cjkCharacter.test(text)
  const identifiers = extractStrictIdentifiers(text)
  // Do not turn PX-347 into a standalone PX requirement when the cleaned
  // query is remembered and used again on the next turn.
  const compounds = new Set(identifiers.filter(id => id.kind === 'compound').map(id => id.value.toLowerCase()))
  const query = stripQuestionSuffixes(text)
    .replace(compoundTokens, token => compounds.has(token.toLowerCase()) ? ' ' : token)
    .replace(/(?<=\p{Script=Han}{2})呢(?=$|[？?。，！!])/gu, '')
  for (const segment of query.match(querySegments) ?? []) {
    if (segment.length === 0) continue
    if (/^[a-z0-9]+$/i.test(segment)) {
      const lower = segment.toLowerCase()
      if (shortCode(segment, mixedCase) && (preserveCodes || RETRIEVE_STOPWORDS.has(lower))) parts.push(segment)
      else if (lower.length >= 2 && !RETRIEVE_STOPWORDS.has(lower)) parts.push(lower)
    } else if (!RETRIEVE_GENERIC_BIGRAMS.has(segment) && !isRepetitiveRun(segment)) {
      parts.push(segment)
    }
  }
  for (const identifier of identifiers) {
    if (!parts.some(part => part.toLowerCase() === identifier.value.toLowerCase())) parts.push(identifier.value)
  }
  return boundQueryChars(parts.join(' '), 200)
}

/** Preserve the intent-bearing beginning and usually-specific tail of an
 * oversized query instead of letting previous/history text erase the current
 * question. */
function boundQueryChars(text: string, maxChars: number): string {
  const normalized = text.trim()
  if (normalized.length <= maxChars) return normalized
  if (maxChars <= 2) return normalized.slice(0, snapSliceEnd(normalized, maxChars))
  const head = Math.min(120, Math.ceil((maxChars - 1) * 0.6))
  const tail = maxChars - head - 1
  const headEnd = snapSliceEnd(normalized, head)
  const tailStart = snapSliceStart(normalized, normalized.length - tail)
  return `${normalized.slice(0, headEnd)} ${normalized.slice(tailStart)}`
}

/** True when at least one query keyword appears in the hit text. */
export function matchesPassage(query: string, evidence: string, hit: { documentTitle: string; heading?: string },
  identifiers: readonly StrictIdentifier[]): boolean {
  if (!evidence || !identifiers.every(id => containsStrictIdentifier(evidence, id))) return false
  // Numbers in source labels cannot prove a requested amount or duration.
  const supportsQuantity = quantityConstraint(query)
  if (supportsQuantity && !supportsQuantity(evidence)) return false
  // Titles and headings can establish the subject of prose, never an ID.
  return sharesKeywords(query, evidence) || (!identifiers.length && sharesKeywords(query, [hit.documentTitle, hit.heading].join(' ')))
}

function sharesKeywords(query: string, hitText: string): boolean {
  const keywords = topicKeywords(retrieveKeywords(query))
  if (keywords.length === 0) return true
  const lowerHit = hitText.toLowerCase()
  return keywords.some(keyword => lowerHit.includes(keyword))
}

export function queryFocusRange(text: string, query: string): { start: number; end: number } | undefined {
  const haystack = text.toLowerCase()
  const exact = query.trim().toLowerCase()
  // Prefer a complete word over a longer substring (e.g. "project" in
  // "projector"). A misplaced window can cut off a condition mid-sentence.
  // Preserve substring fallback for stems and scripts without word spaces.
  let partial: { start: number; end: number } | undefined
  const focus = (term: string) => {
    if (!term) return
    for (let start = haystack.indexOf(term); start >= 0; start = haystack.indexOf(term, start + 1)) {
      const end = start + term.length
      const left = /^[a-z0-9_]/.test(term) && /[a-z0-9_]/.test(haystack[start - 1] ?? '')
      const right = /[a-z0-9_]$/.test(term) && /[a-z0-9_]/.test(haystack[end] ?? '')
      if (!left && !right) return { start, end }
      partial ??= { start, end }
    }
  }
  const full = focus(exact)
  if (full) return full
  const terms = [
    ...extractStrictIdentifiers(query).map(identifier => identifier.value),
    ...topicKeywords(retrieveKeywords(query)),
    ...(query.match(/[\p{L}\p{N}_./:-]{2,}/gu) ?? []),
  ].sort((a, b) => b.length - a.length)
  for (const term of new Set(terms)) {
    const found = focus(term.toLowerCase())
    if (found) return found
  }
  return partial
}

export function retrievalIntent(text: string, queryPlan: AutoRetrieveQueryPlan) {
  const { identifiers, refersBack, subject, primary } = queryPlan
  if (refersBack && !subject) return undefined
  const inherited = refersBack ? subject : undefined
  const relevanceQuery = inherited ?? primary
  const topicSignal = topicKeywords(retrieveKeywords(relevanceQuery))
  const hasCjkSignal = topicSignal.some(keyword => cjkCharacter.test(keyword))
  const hasWordSignal = topicSignal.some(keyword => /^[a-z]{3,}$/i.test(keyword))
  // A filler-only turn can fall back to the original query during planning.
  const runs = relevanceQuery.match(cjkRuns) ?? []
  if (!hasWordSignal && !identifiers.length && (!hasCjkSignal || runs.every(isRepetitiveRun))) return undefined
  // "then 审批" names the next stage. Require the stage in the passage
  // while keeping the same-topic budget for an explicit continuation.
  if (subject && !refersBack && /^(?:then\b|接着|然后|继续)/i.test(text.trim())) {
    topicSignal.push(...topicKeywords(retrieveKeywords(subject)))
  }
  // Two orders can share every descriptive word but need separate budgets.
  const topic = identifiers.length ? identifiers.map(id => id.kind + ':' + id.value.toLowerCase()) : topicSignal
  return { topicSignal: topic, identifiers, relevanceQuery, inherited }
}
