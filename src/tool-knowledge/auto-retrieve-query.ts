import { extractStrictIdentifiers, identifierFragments, strictIdentifierOffset, type StrictIdentifier } from '../knowledge/identifier.js'
import { foldForOffsets, passageFocus } from '../knowledge/passage-focus.js'
export { containsStrictIdentifier, type StrictIdentifier } from '../knowledge/identifier.js'
import { snapSliceEnd, snapSliceStart } from '../knowledge/text-safety.js'
import { isShortCode } from '../knowledge/lexical-query.js'
import { quantityChecks, quantityConstraint } from './quantity-evidence.js'

/** How many prior user messages the short-follow-up query planner may consult. */
export const AUTO_RETRIEVE_CONTEXT_TURNS = 2

interface AutoRetrieveQueryPlan {
  readonly primary: string
  readonly enhanced?: string
}

const FOLLOW_UP_SIGNAL = /(?:那|这个|那个|它|上述|前面|后面|接着|然后|继续|呢)|第\s*[一二三四五六七八九十百千万\d]+\s*步|\b(?:that|this|it|those|these|above|previous|next|continue|then)\b/i
const IDENTIFIER_TOKEN_CHAR = /[\p{L}\p{N}_.:/-]/u

/** Current-turn-first query planning. A second history-enhanced variant is
 * created only for short/deictic turns; KnowledgeService performs RRF over the
 * primary and enhanced lexical rankings. */
export function planAutoRetrieveQueries(
  text: string,
  contextText: string | readonly string[] | undefined,
): AutoRetrieveQueryPlan {
  const cleaned = cleanRetrieveQuery(text)
  // A pronoun-only follow-up may be entirely removed by stopword cleaning
  // (for example "it?"). Keep a bounded alphanumeric/CJK form as the current
  // primary so history can augment it without replacing the user's message.
  const primary = cleaned.length > 0
    ? cleaned
    : boundQueryChars((text.match(/[a-z0-9\u4e00-\u9fff]+/gi) ?? []).join(' '), 200)
  const topicCount = topicKeywords(retrieveKeywords(primary)).length
  // The 40-character gate applies to the actual current message, not its
  // punctuation/stopword-stripped search form. A long turn must never become
  // history-dependent merely because cleaning made it look short.
  const needsHistory = text.trim().length <= 40 && (FOLLOW_UP_SIGNAL.test(text) || topicCount < 2)
  if (!needsHistory || contextText === undefined) return { primary }

  let history: string[]
  if (typeof contextText === 'string') {
    let raw = contextText.trim()
    const current = text.trim()
    if (current.length > 0 && raw.endsWith(current)) raw = raw.slice(0, -current.length).trim()
    history = raw.length > 0 ? [raw] : []
  } else {
    history = [...contextText].slice(-AUTO_RETRIEVE_CONTEXT_TURNS)
  }

  let enhanced = primary
  for (const raw of history.reverse()) {
    const cleaned = cleanRetrieveQuery(raw)
    if (cleaned.length === 0 || cleaned === primary) continue
    const remaining = 200 - enhanced.length - 1
    if (remaining <= 0) break
    const addition = boundQueryChars(cleaned, remaining)
    if (addition.length > 0) enhanced += ` ${addition}`
  }
  return enhanced !== primary ? { primary, enhanced } : { primary }
}

/** Longest explicit base name wins. CJK names use natural substring matching;
 * latin/id-like names require token boundaries so `docs` does not capture
 * `docs-private`. */
export function findNamedBase<T extends { readonly id: string; readonly name: string }>(bases: readonly T[], text: string): T | undefined {
  return [...bases]
    .filter(base => base.name.trim().length > 0 && containsBaseName(text, base.name))
    .sort((a, b) => b.name.length - a.name.length || a.name.localeCompare(b.name))[0]
}

function containsBaseName(text: string, name: string): boolean {
  const haystack = text.toLowerCase()
  const needle = name.trim().toLowerCase()
  if (needle.length === 0) return false
  if (/[^\x00-\x7f]/.test(needle)) return haystack.includes(needle)
  let index = haystack.indexOf(needle)
  while (index >= 0) {
    const before = index > 0 ? haystack[index - 1] : undefined
    const afterIndex = index + needle.length
    const after = afterIndex < haystack.length ? haystack[afterIndex] : undefined
    if ((before === undefined || !IDENTIFIER_TOKEN_CHAR.test(before))
      && (after === undefined || !IDENTIFIER_TOKEN_CHAR.test(after))) return true
    index = haystack.indexOf(needle, index + 1)
  }
  return false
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
  '请问', '帮我', '一下', '知道', '我想', '我问', '看看', '查查', '这个', '那个', '我们', '你们', '他们',
])

/** Tokenize into latin words (≥2 chars, stopword-filtered) plus CJK bigrams —
 *  Chinese has no word boundaries, so bigrams keep the query's signal without
 *  a segmenter. */
function retrieveKeywords(text: string): string[] {
  const out: string[] = []
  for (const segment of text.split(/[^a-z0-9\u4e00-\u9fff]+/i)) {
    if (segment.length === 0) continue
    if (/^[a-z0-9]+$/i.test(segment)) {
      const lower = segment.toLowerCase()
      if (lower.length >= 2 && !RETRIEVE_STOPWORDS.has(lower)) out.push(lower)
      continue
    }
    // Chinese prose frequently has no spaces around Latin model names
    // and ticket codes. Keep them as evidence terms in that case too.
    for (const word of segment.match(/[a-z0-9]{2,}/gi) ?? []) {
      if (!RETRIEVE_STOPWORDS.has(word.toLowerCase())) out.push(word.toLowerCase())
    }
    const runs = segment.match(/[\u4e00-\u9fff]+/g) ?? []
    for (const run of runs) {
      if (run.length === 1) continue
      if (run.length === 2) out.push(run)
      else for (let i = 0; i < run.length - 1; i += 1) out.push(run.slice(i, i + 2))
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
  '好吧', '是的', '没错', '对啊', '对呀', '是吗', '明白', '了解', '行吧', '算了', '没事', '一点',
  '再见', '拜拜', '早安', '晚安', '加油', '辛苦', '感谢', '客气', '不错', '挺好',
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
export function cleanRetrieveQuery(text: string): string {
  const parts: string[] = []
  for (const segment of text.split(/[^a-z0-9\u4e00-\u9fff]+/i)) {
    if (segment.length === 0) continue
    if (/^[a-z0-9]+$/i.test(segment)) {
      const lower = segment.toLowerCase()
      if (lower.length >= 2 && !RETRIEVE_STOPWORDS.has(lower)) parts.push(lower)
    } else {
      parts.push(segment)
    }
  }
  const identifiers = extractStrictIdentifiers(text)
  if (identifiers.length) {
    const present = new Set(parts.map(part => part.toLowerCase()))
    for (const id of identifiers) if (!present.has(id.value.toLowerCase())) parts.push(id.value)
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

// These words are useful in explicit keyword searches. In a longer prompt
// they do not, by themselves, establish the subject of an unsolicited excerpt.
const GENERIC_ACTIONS = new Set('申请 办理 流程 规定 材料 要求 使用 时间 时候 多少 多久'.split(' '))

/** A matching product name alone is poor support for a question about a
 * specific feature. Apply only to unsolicited evidence for explicit, long
 * questions. Do not require literal units or infer facts from the passage. */
function requestedAttribute(query: string, measured: boolean): string[] {
  if (query.length < 10) return []
  const text = query.replace(/[？?。！!\s]+$/u, '')
  const tail = text.match(/(?:什么|哪种|哪一种)(\p{Script=Han}{2,6}?)的\p{Script=Han}/u)?.[1]
    ?? text.match(/(?:哪里|哪儿|何处)(?:可以|能够|能)(\p{Script=Han}{4,9})$/u)?.[1]
    ?? text.match(/(?:有没有|是否|能否).{2,20}(?:专用|配套|专属|专门)的?(\p{Script=Han}{2,6})$/u)?.[1]
    ?? text.match(/(?:哪几种|哪些|是否支持|能否|有没有)(\p{Script=Han}{2,10})$/u)?.[1]
    // A unit and the verb after it need not occur literally in the answer.
    ?? (measured ? undefined : text.match(/多少(\p{Script=Han}{2,10})$/u)?.[1])
    ?? text.match(/(?:能申请|可以申请|支持|有)(\p{Script=Han}{3,10})吗$/u)?.[1]
  if (!tail || /^(?:钱|个|元|次|天|年|种|斤|度|米|小时|分钟)|就|才能|以后|之前|之后|还要|还得/u.test(tail)) return []
  const feature = tail.replace(/^(?:申请|办理|提供|使用|支持)/u, '').replace(/[吗呢啊]$/u, '')
  // Separate specifications can answer "有哪些区别" without stating that
  // they are different. Keep concrete feature names as constraints.
  if (/^(?:主要|明显|具体)?(?:区别|差异|不同(?:之处)?)$/u.test(feature)) return []
  if (/^(?:个)?(?:工作|自然)?(?:年|天|日|月|周|分钟|小时|毫秒|秒|元|钱|次|人|个|种|度)(?:内|后|前)?$/u.test(feature)) return []
  return topicKeywords(retrieveKeywords(feature)).filter(key => !GENERIC_ACTIONS.has(key))
}

/** Only coordinated comparison subjects can be evidenced by separate
 * passages. A diagnostic code and its surrounding version, for example,
 * must still co-occur even when the question mentions a difference. */
export function comparesIdentifiers(text: string, ids: readonly StrictIdentifier[]): boolean {
  if (ids.length < 2 || ids.length > 3
    || !/分别|各自|对比|比较|不同之处|区别|差异|各是多少|\b(?:compare|comparison|differences?|differ|versus|vs)\b/iu.test(text)) return false
  const spans = ids.map(id => {
    const start = strictIdentifierOffset(text, id)
    return { start, end: start + id.value.length }
  }).sort((a, b) => a.start - b.start)
  const joiner = /^(?:以及|和|与|及|、|[，,](?:\s*and)?|对比|and|versus|vs\.?)$/iu
  return spans.every(({ start }, i) => start >= 0 && (i === 0 || joiner.test(
    text.slice(spans[i - 1].end, start).replace(/[`"'“”‘’]/gu, '').trim().replace(/\/$/u, '').trim(),
  )))
}

export function evidenceConstraint(query: string, quantities = quantityChecks(query)): (evidence: string, title?: string, linked?: boolean) => boolean {
  const supportsQuantity = quantityConstraint(query, quantities)
  const terms = requestedAttribute(query, supportsQuantity !== undefined)
  const anchors = topicKeywords(retrieveKeywords(query)).filter(term =>
    /^\p{Script=Han}{2}$/u.test(term) && !GENERIC_ACTIONS.has(term))
  const prefix = query.match(/^([\p{Script=Han}]{6,})[，,]\s*(?:如何|怎么)/u)?.[1]
  const subject = prefix ? topicKeywords(retrieveKeywords(prefix)) : []
  // With many independent terms, one accidental bigram is a poor reason
  // to push context. Exact keys and concise follow-ups have their own gates.
  const longQuestion = (query.match(/\p{Script=Han}/gu)?.length ?? 0) >= 20
  const minimum = longQuestion && !extractStrictIdentifiers(query).length ? Math.min(3, Math.floor(anchors.length / 6)) : 0
  return (evidence, title, linked) => {
    if (subject.length && !subject.some(term => evidence.includes(term))) return false
    if (supportsQuantity && !supportsQuantity(evidence)) return false
    // An explicit name in another visible source can establish the subject
    // of a follow-up clause. Its attribute and unit must still be supported.
    if (!linked && minimum > 1) {
      let strength = 0
      for (const term of anchors) {
        if (!evidence.includes(term)) continue
        strength += title?.includes(term) ? 3 : 1
        if (strength >= minimum) break
      }
      if (strength < minimum) return false
    }
    let matched = 0
    for (const term of terms) if (evidence.includes(term)) matched++
    return matched * 2 >= terms.length
  }
}

/** Compile once for the candidate pool. Keep the stricter identifier
 * checks separate from the signal that starts a search. */
export function keywordConstraint(query: string, namedBase?: string, compared: readonly StrictIdentifier[] = []) {
  const keywords = topicKeywords(retrieveKeywords(query))
  if (keywords.length === 0) return () => true
  // For a short, explicit Chinese possessive question, also require
  // evidence of the named subject. An attribute such as "rate" or a
  // general action can occur in unrelated documents.
  const subject = query.match(/^([\p{Script=Han}]{3,10})的[\p{Script=Han}]{2,8}(?:如何|怎么|是否|多少)/u)?.[1]
  const anchors = subject ? topicKeywords(retrieveKeywords(subject)).filter(term => !GENERIC_ACTIONS.has(term)) : []
  // In an explicit comparison, v1/v2 inside distinct API paths are not
  // standalone constraints. An unrelated short code is still mandatory.
  const fragments = compared.length ? identifierFragments(compared) : undefined
  const shortCodes = keywords
    .filter(term => isShortCode(term) && !fragments?.has(term) && !(namedBase && containsBaseName(namedBase, term)))
    .map(term => new RegExp(`(?:^|[^a-z0-9_])${term}(?![a-z0-9_])`))
  const topics = keywords.filter(keyword => keywords.length < 3 || !GENERIC_ACTIONS.has(keyword))
  // A-1 and B-2 have no individual two-character token. The subsequent
  // identifier gate still requires each complete, boundary-checked key.
  for (const id of compared) topics.push(id.value.toLowerCase())
  return (hitText: string) => {
    const lowerHit = hitText.toLowerCase()
    if (anchors.length >= 2 && !anchors.some(term => lowerHit.includes(term))) return false
    if (shortCodes.some(check => !check.test(lowerHit))) return false
    return topics.some(keyword => lowerHit.includes(keyword))
  }
}

export function sharesKeywords(query: string, hitText: string, namedBase?: string): boolean {
  return keywordConstraint(query, namedBase)(hitText)
}

export function queryFocusRange(text: string, query: string): { start: number; end: number } | undefined {
  const passage = passageFocus(text, query)
  if (passage) return passage
  const haystack = foldForOffsets(text)
  const terms = [
    ...extractStrictIdentifiers(query).map(identifier => identifier.value),
    ...topicKeywords(retrieveKeywords(query)),
    ...(query.match(/[\p{L}\p{N}_./:-]{2,}/gu) ?? []),
  ].sort((a, b) => b.length - a.length)
  for (const term of terms) {
    const index = haystack.indexOf(foldForOffsets(term))
    if (index >= 0) return { start: index, end: index + term.length }
  }
  return undefined
}

export function retrievalIntent(text: string, queryPlan: AutoRetrieveQueryPlan) {
  const currentQuery = queryPlan.primary
  // Topic signal excludes generic bigrams ('什么' shared by every question
  // tail would otherwise make unrelated topics look like follow-ups).
  const currentTopicSignal = topicKeywords(retrieveKeywords(currentQuery))
  // Signal gate: a message must carry language intent or a strict identifier.
  // Pure filler and short random digits never search; 6–32 digit ids and
  // bounded model/version/error tokens search only through the exact-match
  // evidence gate below.
  const topicSignal = queryPlan.enhanced === undefined
    ? currentTopicSignal
    : topicKeywords(retrieveKeywords(queryPlan.enhanced))
  const gateTopicSignal = queryPlan.enhanced !== undefined && FOLLOW_UP_SIGNAL.test(text)
    ? topicSignal
    : currentTopicSignal
  const hasCjkSignal = gateTopicSignal.some(keyword => /[\u4e00-\u9fff]/.test(keyword))
  const hasWordSignal = gateTopicSignal.some(keyword => /^[a-z]{3,}$/i.test(keyword))
  const identifiers = extractStrictIdentifiers(text)
  // Repetitive filler (好的好的好的, 哈哈哈哈哈) has no retrieval intent even
  // though its cross-boundary bigrams would pass the CJK-signal check above.
  const runs = currentQuery.match(/[\u4e00-\u9fff]+/g) ?? []
  const fillerOnly = runs.length > 0 && runs.every(run => isRepetitiveRun(run))
  if ((gateTopicSignal.length === 0 || (!hasCjkSignal && !hasWordSignal)) && identifiers.length === 0) return undefined
  if (fillerOnly) return undefined
  return { topicSignal, identifiers }
}
