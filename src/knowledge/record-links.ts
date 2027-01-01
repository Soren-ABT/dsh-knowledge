import { extractStrictIdentifiers } from './identifier.js'

// Compact one-record documents often repeat an asset or contract number,
// while only the register names the subject. Keep postings, never passages.
type Row = { id: string; codes: string[]; entity: string; links: string[] }
const historical = /\b(?:obsolete|withdrawn|superseded|unsigned|draft|revoked|retracted|archived)\b|已撤销|已废止|已作废|已撤回|撤稿|旧版|草案|初稿|征求意见稿/iu
const comparison = /\b(?:compare|versus|both|between .+ and )\b|对比|分别|比较|各自/iu
const generic = /^(?:the|this|our|new|project|entry|record|report|equipment|device|asset|reference|location|contract|company|编号|本项|设备|项目|合同|登记|名称|资料|索引|记录|档案|负责|单价|型号|通知|管理)$/iu
const words = (s: string) => s.toLowerCase().match(/[a-z]{3,32}|\p{Script=Han}+/gu) ?? []
function names(s: string) {
  const set = new Set<string>()
  for (const word of words(s)) {
    if (/^[a-z]/u.test(word)) set.add(word)
    else for (let i = 0; i + 1 < word.length; i++) set.add(word.slice(i, i + 2))
  }
  return [...set]
}

export class RecordLinks {
  private readonly rows: Row[] = []
  private readonly aliases = new Map<string, string | null>()
  private readonly groups = new Map<string, string[]>()
  private readonly eligible = new Map<string, string | undefined>()

  constructor(titles: readonly { id: string; title: string }[]) {
    for (const { id, title } of titles) {
      const key = title.split(/[/\\]/u).pop()!.replace(/\.[a-z0-9]{1,6}$/iu, '').trim().toLowerCase()
      if (/^(?:[a-z]{3,32}|\p{Script=Han}{2,12})$/u.test(key))
        this.aliases.set(key, this.aliases.has(key) ? null : id)
    }
  }

  add(id: string, text: string, title: string) {
    if (text.length > 512 || historical.test(title)) return
    // Do not use a superseded code as a second live destination. Only
    // interpret explicit forward replacement statements, never two dates.
    const correction = /(?:revision|corrected|approved|更正|修订|现行)/iu.test(text)
      ? text.split(/\s+(?:replaces|supersedes)\s+(?=[a-z ]{0,40}[a-z]+[-_/]?\d)|[，；]\s*(?=原稿|初稿|作废稿|旧稿)/iu, 1)[0]
      : text
    if (historical.test(correction)) return
    const keys = extractStrictIdentifiers(correction).filter(t =>
      t.kind === 'compound' && /^[a-z]{1,12}[-_/]?\d{2,12}[a-z]?(?:[-_][a-z\d]{1,12})?$/iu.test(t.value))
    const codes = keys.map(t => t.value.toLowerCase())
    if (codes.length <= 1) this.eligible.set(id, codes[0])
    if (!codes.length || codes.length > 2) return
    // Only single-key records can be destinations. A two-key directory can
    // link two sets of facts, but never connect their members transitively.
    if (codes.length === 1) {
      const group = this.groups.get(codes[0]) ?? []
      group.push(id)
      this.groups.set(codes[0], group)
    }
    // A field name or incidental mention in the body is not an entity.
    // Require the record to introduce a named subject before the key.
    const intro = correction.slice(0, correction.indexOf(keys[0].value)).trim()
    const entity = /^(?:The |A |An )?[《“「"]?(\p{Script=Han}{2}|[A-Z][a-zA-Z]{2,31}\b)/u.exec(intro)?.[1]?.toLowerCase()
    if (!entity || generic.test(entity)) return
    const links = new Set<string>()
    // Single names are too ambiguous unless capitalized or explicitly quoted.
    for (const match of correction.matchAll(/\b[A-Z][a-z]{2,31}\b|[《“「"]\p{Script=Han}{2,12}[》”」"]/gu)) {
      const word = match[0]
      if (/^[A-Z]/u.test(word) && !/(?:\b(?:is|see|named|under)|[:=])\s*["“]?\s*$/iu.test(correction.slice(Math.max(0, match.index - 24), match.index))) continue
      const target = this.aliases.get(word.replace(/[《“「"》”」]/gu, '').toLowerCase())
      if (target && target !== id) links.add(target)
    }
    this.rows.push({ id, codes, entity, links: [...links] })
  }

  find(query: string) {
    if (!this.rows.length || query.length > 384 || /\b(?:previous|history)\b|曾经|历史|原来/iu.test(query)
      || historical.test(query.replace(/\b(?:exclude|excluding|ignore|ignoring) (?:the )?(?:retracted|withdrawn|obsolete|draft)\b|(?:排除|忽略|不含)(?:撤稿|旧版|初稿|草案)/giu, ''))
      || extractStrictIdentifiers(query).some(id => !/^\d{4}-\d{2}-\d{2}$/u.test(id.value))) return
    const keys = new Set(names(query))
    let anchor: Row | undefined
    for (const row of this.rows) {
      if (!keys.has(row.entity)) continue
      // Do not merge two memberships or infer a direction between peers.
      if (anchor) return
      anchor = row
    }
    if (!anchor) return
    const { id, codes, links } = anchor
    if (comparison.test(query) && codes.length === 1) return
    const members = codes.map(code => this.groups.get(code)?.filter(key => key !== id) ?? [])
    const related = members.flat()
    if ((codes.length > 1 && members.some(list => !list.length)) || related.length > 7) return
    return { anchor: id, codes, entity: anchor.entity, members: related, branches: members,
      links: links.filter(key => this.eligible.has(key) && (!this.eligible.get(key) || codes.includes(this.eligible.get(key)!))) }
  }
}

/** A near code is not the missing document. Only reject same-namespace
 * identifiers with conflicting suffixes. Plain text remains searchable. */
export function conflictingRecord(text: string, code: string) {
  const prefix = /^[a-z]+[-_/]?/iu.exec(code)?.[0]
  if (!prefix || text.length > 512) return false
  const found = extractStrictIdentifiers(text).map(t => t.value.toLowerCase())
  return !found.includes(code) && found.some(key => key.startsWith(prefix)
    && /^\d/u.test(key.slice(prefix.length)) && Math.abs(key.length - code.length) <= 2)
}

/** Prefer direct lexical overlap while preserving stable order on ties. */
export function recordRelevance(query: string, text: string) {
  const tokens = new Set(names(text))
  const dated = /\b(?:when|date|day|time|until|deadline|morning)\b|哪天|何时|日期|期限|时间|有效期|\d{4}-\d\d-\d\d/iu.test(query)
    && /\d{4}[-年/]\d{1,2}[-月/]\d{1,2}/u.test(text)
  return names(query).filter(k => tokens.has(k)).length + (dated ? 3 : 0)
}

// A small decoder can mistake a neighbouring quantity for the requested
// value. Keep the directory and one matching fact only for plain lookups.
// Multiple fields, conditions and ambiguous matches need the whole group.
const common = /^(?:who|what|where|when|which|how|many|much|the|can|for|and|with|are|about|does|this|under|has|的是|多少|什么|设备|编号)$/u
export function focusedRecord(query: string, facts: readonly { text: string }[]) {
  if (facts.length < 2 || query.length > 160 || comparison.test(query)
    || /\d|[?？].+|[,，;；]|\b(?:if|would|could|last|first|and|or|both|maximum|minimum|total|deadline|when|until|after|before|date|sum|difference|combined)\b|日期|合计|总计|最大|最小|和|以及|到期|之前|之后|如果|能否|是否|之差|加上/iu.test(query)) return false
  const sought = new Set(names(query).filter(key => !common.test(key)))
  const matches = (row: { text: string }) => names(row.text).filter(key => sought.has(key)).length >= 2
  return matches(facts[0]) && !facts.slice(1).some(matches)
}
