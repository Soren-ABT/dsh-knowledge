import { currentRecord, recordRelevance } from './record-links.js'
import { containsStrictIdentifier } from './identifier.js'
import { terms } from './title-index.js'
import type { SearchHit } from './types.js'

const weekdays = /星期[日天一二三四五六]|周[日天一二三四五六]|\b(?:Mon|Tues|Wednes|Thurs|Fri|Satur|Sun)day\b/giu
function daysOfWeek(s: string) {
  const en = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday']
  return new Set((s.match(weekdays) ?? []).map(day =>
    /^[a-z]/iu.test(day) ? en.indexOf(day.toLowerCase()) : '日一二三四五六'.indexOf(day.at(-1)!.replace('天', '日'))))
}
const ignore = /^(?:this|that|these|those|there|after|before|only|other|also|first|when|while|then|next|have|some|made|time|need|from|last|about|again|under|one|two|small|large|both|each)$/iu

// A translated record may share only a printed name, an explicitly
// introduced alias or a labeled order suffix with the source language.
// Use that literal as a second local query, never a generated translation.
function literalBridge(selection: string, text: string) {
  const suffix = /(?:尾号|末(?:尾)?四位|\b(?:[a-z]+ ){1,2}(?:ends? in|ending(?: in)?))\s*[:：#]?\s*(\d{4,8})(?!\d)/iu
  const number = suffix.exec(selection)?.[1]
  if (number) return { query: number, applies: (s: string) => suffix.exec(s)?.[1] === number }
  const labels = (s: string) => [...s.matchAll(/\b[A-Z][a-z]{2,}(?: (?:of|the|and|at|in|for|to)){0,2} [A-Z][a-z]{2,}\b/gu)]
    .map(m => m[0]).filter(name => !/^(?:The|Our|This|That|Your|Which|What|For|From|After|Use|See) /u.test(name))
  // A single CJK phrase embedded between English words in a bilingual
  // record is often the printed name in the other catalog.
  const translated = [...text.matchAll(/[a-z]\s+[“「"]?(\p{Script=Han}{2,12})[”」"]?(?=\s+[a-z]|[.,;]|$)/gu)]
  const explicit = /(?:\bas|\bcalled|\bnamed|又名|称为|叫|名为|译为)\s*[“「"]?([A-Z][a-z]{2,} [A-Z][a-z]{2,}|\p{Script=Han}{2,8}(?=\s+[a-z]))/u.exec(text)?.[1]
  const names = labels(text)
  const name = (translated.length === 1 ? translated[0][1] : undefined)
    ?? explicit ?? labels(selection)[0] ?? /\b(?:Mon|Tues|Wednes|Thurs|Fri|Satur|Sun)day [a-z]{4,}\b/u.exec(selection)?.[0]
    ?? /\b([A-Z][a-z]{3,}) (?=branch|office|campus|division|station|department)\b/u.exec(selection)?.[1]
    ?? (names.length === 1 ? names[0] : undefined)
  if (name && !/^(?:The|Our|This|That|Your|Which|What) /u.test(name))
    return { query: name, applies: (s: string) => containsStrictIdentifier(s, { kind: 'compound', value: name }) }
  const site = /[东西南北中上下前后][门区站楼馆店厂院]/u.exec(selection)?.[0]
  if (site) return { query: site, applies: (s: string) => s.includes('(' + site + ')') || s.includes('（' + site + '）') }
}

function namedSource(topic: string, title: string) {
  if (title.length < 3) return false
  if (topic.includes(title)) return true
  for (const term of terms(title, 32)) {
    if (term.proper && term.key.length >= 4 && !term.word.match(weekdays)
      && topic.includes(term.word[0].toUpperCase() + term.word.slice(1))) return true
    if (/^\p{Script=Han}+$/u.test(term.word)) {
      for (let i = 0; i + 4 <= Math.min(96, term.word.length); i++)
        if (topic.includes(term.word.slice(i, i + 4))) return true
    }
  }
  return false
}

// Compare literal names and phrases only on a bounded local shortlist.
// Field words in the question are tie breakers, never the bridge itself.
function affinity(source: string, text: string, question: string, focus: string) {
  const books = [...focus.matchAll(/《[^》\n]{2,64}》/gu)]
  if (books.length && text.includes('《') && !books.some(m => text.includes(m[0]))) return 0
  // A shared surname or first component cannot resolve conflicting names.
  const personOrPlace = /\b([A-Z][a-z]{2,}) [A-Z][a-z]{2,}\b/gu
  const names = [...focus.matchAll(personOrPlace)]
  if (names.some(name => [...text.matchAll(personOrPlace)].some(other =>
    name[1] === other[1] && name[0] !== other[0] && !text.includes(name[0])))) return 0
  const tokens = (s: string) => terms(s.replace(/([a-z]{3,}e)s\b/giu, '$1'))
    .filter(t => t.key.length >= 3 && /^[a-z]+$/u.test(t.key) && !ignore.test(t.word))
  const target = new Set(tokens(text).map(t => t.key))
  const shared = new Map(tokens(source).filter(t => target.has(t.key)).map(t => [t.key, t.proper]))
  const proper = [...shared.values()].filter(Boolean).length
  const english = shared.size >= 2 ? shared.size * 2 + proper : 0
  const pairs = new Set<string>()
  let longest = 0
  for (const [run] of source.matchAll(/\p{Script=Han}{2,}/gu)) {
    for (let i = 0; i + 1 < run.length; i++) {
      const pair = run.slice(i, i + 2)
      if (!text.includes(pair)) continue
      pairs.add(pair)
      let n = 2
      while (n < 16 && i + n < run.length && text.includes(run.slice(i, i + n + 1))) n++
      longest = Math.max(n, longest)
    }
  }
  const chinese = longest >= 3 || (pairs.size >= 3 && [...pairs].some(pair => focus.includes(pair))) ? longest + pairs.size : 0
  const bridge = Math.max(chinese, english)
  if (!bridge) return 0
  const local = [...pairs].filter(pair => focus.includes(pair)).length
  // A locally named entity often reappears beside other entities in a
  // directory. Prefer names repeated in the sentence with the selection.
  const repeated = [...pairs].some(pair => focus.includes(pair) && source.indexOf(pair) !== source.lastIndexOf(pair))
  return bridge + Math.min(4, local) + (repeated ? 3 : 0) + Math.min(3, recordRelevance(question, text))
}

// A secondary hop requires an explicit named entity in the destination or
// an explicit handoff, never a recursive expansion of arbitrary neighbors.
function destinations(text: string) {
  const names = [...text.matchAll(/\b[A-Z][a-z]{2,}(?: [A-Z][a-z]{2,}){1,2}\b/gu)].map(m => m[0])
  for (const match of text.matchAll(/(?:交给|转交|移交|委托|转至|负责方为)(?:了)?[「“《]?(\p{Script=Han}{2,10})(?=[」”》。！；，\s]|$)/gu)) names.push(match[1])
  for (const match of text.matchAll(/(?:称为|叫|使用|用|是|分配给|设为)[“「"]([^”」"\n]{2,24})[”」"]|\b([A-Z][a-z]{2,}) (?:profile|preset|configuration|plan|template|van|team|route)\b/gu)) names.push(match[1] ?? match[2])
  for (const match of text.matchAll(/(?:由|分给|交给)(\p{Script=Han}{2,5}?[队组社])(?=\p{Script=Han}|[。；，])/gu)) names.push(match[1])
  for (const match of text.matchAll(/(?:预设|模板|方案|配置)(?:为|叫|是)(\p{Script=Han}{2,6})(?=[，。；、\s]|$)/gu)) names.push(match[1])
  for (const match of text.matchAll(/(?:分到|分配到|使用|对应)([红橙黄绿青蓝紫白黑灰粉]色)(?:通道|线路|分组|接口)/gu)) names.push(match[1])
  return [...new Set(names)].slice(0, 3)
}

export async function relatedPassages(source: SearchHit, selection: string, question: string,
  lookup: (query: string) => Promise<readonly SearchHit[]>) {
  const { text } = source
  if (text.length > 512 || !currentRecord(text, source.documentTitle)) return []
  const eligible = (hit: SearchHit) => hit.baseId === source.baseId && hit.docId !== source.docId
    && hit.text.length <= 1024 && hit.text !== text && currentRecord(hit.text, hit.documentTitle)
  // Prefer the sentence containing the selected words. A warning such as
  // "do not confuse with …" must not become a stronger link than the name.
  const topic = text.replace(/(?:别|不要|请勿)(?:混|误|错)[^。；！\n]+|\b(?:not to be confused with|do not confuse with) [^.!?\n]+/giu, '')
  const sentence = text.split(/[。！？!?]|\.\s/u).find(s => s.includes(selection)) ?? selection
  const clues = topic.replace(/\b\d{1,4}\b/gu, ' ')
  const bridge = literalBridge(selection, text)
  // A complete instruction or a pair of amounts in the selection is
  // usually self-contained. Generic field labels should not expand it.
  if (!bridge && /(?:.{2,}[,，;；].{2,})|(?:\d.+\d)/u.test(selection)
    && !/另见|参见|查找|详见|知识库|\b(?:refer|lookup|search|according to|see also)\b/iu.test(text + ' ' + question)) return []
  const days = daysOfWeek(text + ' ' + question)
  let candidates = await lookup(clues + '\n' + question.slice(0, 160))
  if (bridge && !candidates.some(hit => eligible(hit) && bridge.applies(hit.text))) {
    const extra = await lookup(bridge.query)
    candidates = [...candidates, ...extra.filter(hit => !candidates.some(row => row.chunkId === hit.chunkId))]
  }
  const exclusions = [...text.matchAll(/\b(?:not (?:the )?([a-z]{4,})|([a-z]{4,}) (?:fare|rate|offer|discount) (?:doesn't|does not) apply)\b/giu)]
    .map(m => (m[1] ?? m[2]).toLowerCase())
  const ranked = candidates.filter(eligible).map(hit => {
    const calendar = days.size ? daysOfWeek(hit.text) : undefined
    const sameDay = calendar && [...calendar].some(day => days.has(day))
    if (calendar?.size && !sameDay) return { hit, value: 0 }
    if (exclusions.some(word => hit.text.toLowerCase().includes(word))
      || /(?:别|不要|不按).{0,8}去年/u.test(text) && /去年|往年/u.test(hit.text)) return { hit, value: 0 }
    if (bridge && /^\d+$/u.test(bridge.query) && !bridge.applies(hit.text)) return { hit, value: 0 }
    if (/(?:暂定|未.{0,10}确认|拟定)|\b(?:tentative|unconfirmed|provisional)\b/iu.test(hit.text)
      && !/暂定|拟定|\b(?:tentative|provisional)\b/iu.test(question)) return { hit, value: 0 }
    // A named source is stronger than an incidental title word. A label
    // alone must never create a relationship absent from the body.
    const value = affinity(topic, hit.text, question, sentence)
    const title = hit.documentTitle.replace(/\.[a-z0-9]{1,6}$/iu, '')
    const named = value && namedSource(topic, title)
    const literal = bridge?.applies(hit.text) === true
    return { hit, literal, value: value + (named ? 3 : 0) + (literal ? 12 : 0) + (sameDay && (literal || value) ? 8 : 0) }
  })
    .filter(x => x.value >= 7).sort((a, b) => Number(!!b.literal) - Number(!!a.literal) || b.value - a.value)
  if (!ranked.length) return []
  if (ranked[1]?.value === ranked[0].value && ranked[1].literal === ranked[0].literal) {
    // For two records that repeat the exact printed label, show both
    // originals so the reader can compare their conditions. Never break
    // a tie on fuzzy overlap or on insertion order.
    if (!ranked[0].literal || ranked[2]?.value === ranked[0].value) return []
    const assigned = ranked.slice(0, 2).filter(row => /\b(?:assign(?:ed|ment)?|allocation)\b|分配|派工/iu.test(row.hit.documentTitle))
    if (assigned.length !== 1 || !/分配|派工|\b(?:assigned|allocation)\b/iu.test(text)) return ranked.slice(0, 2).map(row => row.hit)
    if (ranked[0] !== assigned[0]) [ranked[0], ranked[1]] = [ranked[1], ranked[0]]
  }
  const best = ranked[0].hit
  const next = destinations(best.text).filter(name => !text.includes(name))
  const profile = /\b(?:profile|preset|configuration|template|card|van|team|route)\b|预设|模板|配置|通道|线路|队/iu.test(best.text)
  if (!next.length || (!profile && !/\b(?:who|which|where|whose)\b|谁|哪[位里儿]|何处/iu.test(question))) return [best]
  const linked = (await lookup(next.join(' ') + ' ' + question.slice(0, 128)))
    .filter(hit => eligible(hit) && hit.docId !== best.docId && next.some(name => hit.text.includes(name)))
  if (next.length > 1 && linked.length > 1) {
    const complete = linked.filter(hit => next.every(name => hit.text.includes(name)))
    if (complete.length === 1) return [best, complete[0]]
  }
  return linked.length === 1 ? [best, linked[0]] : [best]
}
