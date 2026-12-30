import { containsStrictIdentifier, extractStrictIdentifiers } from './identifier.js'
import { compileLexicalQuery } from './lexical-query.js'
import { quantityConstraint } from './quantity-evidence.js'
import { qualifierConstraint } from './evidence-qualifiers.js'
import type { SearchHit, SearchResult } from './types.js'

/** A selective retrieval decision, never a claim that the entire library
 * lacks the answer. No token from generated labels counts as support. */
export type EvidenceDecision = 'candidate' | 'insufficient' | 'unavailable'

function stem(word: string): string {
  return word.length < 5 ? word : word.replace(/(?:ies|ing|ed|es|s)$/u, '')
}
function words(text: string): Set<string> {
  return new Set((text.toLowerCase().match(/[\p{Script=Latin}\d]+/gu) ?? []).map(stem))
}
export function queryTerms(query: string) {
  const { pairs, match } = compileLexicalQuery(query.toLowerCase())
  const terms = [...new Set([...pairs.filter(p => !/[的了呢吗请问]/u.test(p)),
    ...match.filter(p => /^[a-z]{3,}$/u.test(p)).map(stem)])].slice(0, 64)
  return (text: string) => {
    const tokens = words(text)
    const matches = terms.filter(t => /^[a-z]/u.test(t) ? tokens.has(t) : text.includes(t))
    return { matches, count: terms.length, coverage: matches.length / Math.max(1, terms.length) }
  }
}

function body(hit: SearchHit) {
  const w = hit.contextWindow
  return w ? [...w.before, w.anchor, ...w.after].map(p => p.text).join('\n') : hit.text.slice(0, 8192)
}

// Check answer form in genuine body text. A timestamp, phone number or
// document code embedded in an index label is not a measurement.
const number = /(?:(?<![a-z0-9_-])\d+(?![a-z0-9_-])|[零〇一二三四五六七八九十百千万两半]+(?:个|位|种|项|次|张|份|年|月|天|时|分|秒|元|万|人|门|名|本|件|组|套|格)|不限|无上限|\b(?:zero|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|none|dozen|half|hundred|thousand|unlimited|(?:thir|four|fif|six|seven|eigh|nine)teen|(?:twen|thir|for|fif|six|seven|eigh|nine)ty)\b)/iu
const amount = /(?:[¥￥$€£]\s*\d|[零〇一二三四五六七八九十百千万两半\d]\s*(?:元|块钱)|免费|免收|不收费|\b(?:dollars?|yuan|euros?|pounds?|free|no charge|USD|CNY|EUR|GBP)\b)/iu
const duration = /(?:秒|分钟|小时|钟头|天|日|周|星期|月|年|刻钟|\b(?:secs?|seconds?|minutes?|mins?|hours?|hrs?|days?|weeks?|months?|years?|immediately|overnight)\b)/iu

const calendar = /(?:\d[:：./-]\d|[\d一二三四五六七八九十两半](?:点|时|年|月|日|号|周|天|分)|周.|星期|午夜|上午|下午|当天|立即|次日|\b(?:\d{4}|\d+\s*[ap]\.?m|[a-z]+day|noon|midnight|morning|afternoon|evening|today|tomorrow|(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*|immediately|hours?|weeks?|months?|years?)\b)/iu
const readerCalendar = new RegExp(calendar.source + String.raw`|\b(?:\d{4}s|\d{1,4}\s*(?:bce?|ce|ad)|decades?|centur(?:y|ies))\b`, 'iu')

function answerShape(query: string, forReader: boolean): RegExp | undefined {
  if (/(?:邮箱地址|电邮地址|\be-?mail address\b)/iu.test(query)) return /[\w.+-]+@[\w.-]+\.\w+/u
  if (/(?:电话号码|联系电话|电话(?:是|为)?多少|\b(?:phone|telephone) number\b)/iu.test(query)) return /(?:\d[\s().-]*){5,}|(?:电话|热线|拨打|拨号)\s*[:：]?\s*\d{3,4}(?!\d)/u
  if (/(?:多少钱|多少元|几块钱|(?:费|金|价|款|酬|金额|价格)(?:用|格)?(?:是|为)?多少|\b(?:how much|compare|what(?:'s| is| was| are) (?:the|a))\b.*\b(?:costs?|pay|charges?|fees?|prices?|salary|fares?|rent|deposits?)\b)/iu.test(query)) return amount
  // In e.g. “what happens when ...” the subordinate clause is a
  // condition. Requiring a date in its answer suppresses valid facts.
  const when = /\bwhen\b/iu.test(query) && (!forReader || !/\b(?:what|which|who|whose|where|how|why)\b.*\bwhen\b/iu.test(query))
  if (when || /(?:几点|何时|什么时间|什么时候|哪(?:一)?(?:天|年|月)|\b(?:what time|(?:which|what) (?:date|month|year|day)|how late|what .{0,30} time)\b)/iu.test(query)) {
    return forReader ? readerCalendar : calendar
  }
  if (/(?:多久|多长时间|几(?:个)?(?:工作日|小时|星期|月|天|年|分钟)|多少(?:个)?(?:小时|天|分钟)|\bhow (?:long|many (?:days|weeks|months|hours|minutes|years))\b)/iu.test(query)) return duration
  if (/(?:多少|几(?:个|人|位|次|份|种|公里|米|克)|\bhow many\b)/iu.test(query)) return number
  return undefined
}

// Distinguish an explicit statement that a value is unknown from an answer
// to a question *about* its availability. Check only the relevant clause.
const unknown = /(?:暂无|暂不|尚未|未予|没有|不予|未)(?:提供|公布|记录|披露|列出|说明|确定|登记|公开)|未定|待定|待公布|不详|未知|\b(?:unknown|undisclosed|unavailable|unconfirmed|unspecified|tbd|tba|not (?:yet )?(?:listed|recorded|known|published|specified|provided|disclosed|announced|decided|set))\b/iu
const status = /是否|有没有|能否|了吗|了没|可否|\b(?:has|have|did|is|are|can|was|were)\b.{0,70}\b(?:published|listed|recorded|known|announced|available|confirmed|specified|provided|disclosed)\b/iu
function unresolved(text: string, match: ReturnType<typeof queryTerms>) {
  if (!unknown.test(text)) return false
  let negative = 0, positive = 0
  for (const sentence of text.split(/[.?!。！？\n；;]+/u).slice(0,96)) {
    const n = match(sentence).matches.length
    if (unknown.test(sentence)) negative = Math.max(negative,n)
    else positive = Math.max(positive,n)
  }
  return negative > 0 && negative >= positive
}

// The local expander emits at most two verified edges per page. A second
// edge may leave a first-hop child. Do not credit an orphaned grandchild,
// an ambiguous parent, or a matching ID in another library.
function evidenceChain<T extends {hit: SearchHit}>(root: T, candidates: readonly T[]): T[] {
  const same = candidates.filter(c => c.hit.baseId === root.hit.baseId)
  const unique = (c: T) => !same.some(other => other !== c && other.hit.chunkId === c.hit.chunkId)
  if (!unique(root)) return [root]
  const children = (parent: T) => same.filter(c => c.hit.hop?.viaChunkId === parent.hit.chunkId && unique(c))
  const first = children(root)
  if (first.length > 2) return [root]
  const next = first.length === 1 ? children(first[0]) : []
  return [root, ...first, ...(next.length === 1 ? next : [])]
}

/** The relaxed path is private to the optional reader. It may recover
 * paraphrases but never relax an explicit key, qualifier or measurement. */
export function screenEvidence(result: SearchResult, forReader = false): {status:EvidenceDecision; hits:SearchHit[]} {
  const none = { status:'insufficient' as const, hits:[] }
  const { retrieval, hits, query } = result
  if (retrieval && !retrieval.lexical.succeeded && !retrieval.vector.succeeded
    && (retrieval.lexical.attempted || retrieval.vector.attempted)) return {status:'unavailable',hits:[]}
  if (!hits.length) return none
  const ids = extractStrictIdentifiers(query)
  const quoted = [...query.matchAll(/[“「《"]([^”」》"\r\n]{2,100})[”」》"]/gu)].map(m => m[1].toLowerCase())
  const shape = answerShape(query, forReader)
  const measurement = quantityConstraint(query)
  const check = qualifierConstraint(query, compileLexicalQuery(query.toLowerCase()).match.join(' '))
  const han = /\p{Script=Han}/u.test(query)
  const natural = han ? query.length >= 6 : (query.match(/[a-z]+/gi)?.length ?? 0) >= 4
  // Case-sensitive proper names away from sentence starts are useful
  // anchors. Insist on at least one component, allowing aliases and titles.
  const names = [...query.matchAll(/(?<![.!?]\s)(?<=\s)[A-Z][a-z]{2,}\b/g)]
    .map(m => m[0].toLowerCase()).filter(w => !/^(?:what|which|who|why|when|where|how|and|the|can|does|did|could|please|would|should|for|from|with|you|this|that|are|any|not|will)$/.test(w))
  const match = queryTerms(query)
  const comparison = /分别|各自|比较|对比|区别|\b(?:compare|versus|vs|differences?)\b/iu.test(query)
  const candidates = hits.map(hit => {
    const text = body(hit)
    const source = [hit.documentTitle, hit.heading, text].filter(Boolean).join('\n')
    return { hit, text, source }
  })
  const hasKeys = (source: string) => ids.every(id => containsStrictIdentifier(source, id))
    && quoted.every(q => source.toLowerCase().includes(q))
  const best = Math.max(0, ...candidates.map(c => c.hit.vectorScore ?? 0))
  const runner = candidates.map(c=>c.hit.vectorScore ?? 0).sort((a,b)=>b-a)[1] ?? 0
  const accepted = new Set<SearchHit>()
  const groups = new Map<string, string[]>()
  const linked = hits.some(hit => hit.hop)
  for (const c of candidates) {
    if (c.hit.hop) continue
    const chain = linked ? evidenceChain(c, candidates) : [c]
    const source = chain.map(x => x.source).join('\n')
    const text = chain.map(x => x.text).join('\n')
    if (!text.trim() || (measurement ? !measurement(text) : shape && !shape.test(text))) continue
    if (!hasKeys(source)) {
      if (!comparison) continue
      if (!ids.some(id => containsStrictIdentifier(source, id)) && !quoted.some(q => source.toLowerCase().includes(q))) continue
    }
    const support = match(source)
    const dense = c.hit.vectorScore ?? 0
    const decisive = dense >= 0.56 && dense === best && dense-runner >= 0.065 && runner > 0
    if (!forReader && names.length && !names.some(w=>source.toLowerCase().includes(w)) && !decisive) continue
    const literal = ids.length + quoted.length > 0
    if (natural && !check(source)) continue
    if (natural && !status.test(query) && unresolved(text,match)) continue
    const adequate = support.count === 0 ? literal || dense >= 0.6
      : support.coverage >= 0.5 || (support.matches.length >= 2 && support.coverage >= 0.25)
    if (adequate || (forReader && (support.matches.length > 0 || dense >= 0.45))
      || (literal && (support.matches.length >= 1 || shape || measurement)) || decisive
      || (dense >= 0.62 && dense >= best - 0.035 && (support.matches.length > 0 || dense >= 0.75))) {
      for (const {hit} of chain) accepted.add(hit)
      const group = groups.get(c.hit.baseId) ?? []
      group.push(source)
      groups.set(c.hit.baseId,group)
    }
  }
  const selected = hits.filter(hit => accepted.has(hit)
    && (!comparison || hasKeys((groups.get(hit.baseId) ?? []).join('\n'))))
  return selected.length ? {status:'candidate',hits:selected} : none
}

export function evidenceDecision(result: SearchResult): EvidenceDecision {
  return screenEvidence(result).status
}
