import { containsStrictIdentifier, extractStrictIdentifiers, isRecordKey } from './identifier.js'

// Compact one-record documents often repeat an asset or contract number,
// while only the register names the subject. Keep postings, never passages.
type Row = { id: string; codes: string[]; entity: string; links: string[] }
const historical = /\b(?:obsolete|withdrawn|superseded|unsigned|draft|revoked|retracted|cancell?ed|archived(?! by\b))\b|已(?:经)?(?:撤销|取消|废止|作废|撤回)|撤稿|旧版|草案|初稿|征求意见稿/iu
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

type Candidate = { docId: string; text: string }

// Keep literal context around a code, including a subject introduced after
// the code. The index stores no passages. Match only live lexical candidates.
function currentStatement(text: string) {
  const previousCode = /\s+(?:replaces|supersedes|disregard|instead of (?:the )?cancell?ed)\s+(?=[a-z ]{0,40}[a-z]+[-_/]?\d)/iu
  const previousDocument = /\.\s+(?=the (?:previous|original|introductory|old) [^.!?]{1,48} (?:is|was) (?:superseded|withdrawn|cancelled)\b)/iu
  const previousDraft = /[，；]\s*(?=(?:替代|替换|取代|作废)?(?:原稿|初稿|作废稿|旧稿|旧单|旧编号|旧方案|旧版))/u
  return text.split(previousCode, 1)[0].split(previousDocument, 1)[0].split(previousDraft, 1)[0]
}

// Require an explicit label declaration, never an arbitrary pair of words
// shared by two records. File-title references have their own namespace.
function declaredLabels(text: string) {
  const labels = new Set<string>()
  for (const m of text.matchAll(/[“「"](\p{Script=Han}{3,12}|[A-Za-z]{3,24}(?:[ -][A-Za-z]{2,24}){1,2})[”」"]|\b([A-Z][a-z]{2,23}(?:[ -][A-Z][a-z]{2,23}){1,2})\b/gu)) {
    const before = text.slice(Math.max(0, m.index - 32), m.index)
    const after = text.slice(m.index + m[0].length)
    if (!/(?:\b(?:alias|label|codename|named|name|called|filed under|known as|tagged|code)|别名|代号|别称|路线|批次|归入|归档在|标记|标签|代称|命名|简称|称作)(?:为|是|叫|作|用| is| as)?\s*[:：=]?\s*$/iu.test(before)
      && !/^(?:\s+(?:card|label|tag|batch|file|code)\b|批次|名下|标签|代号)/iu.test(after)) continue
    labels.add((m[1] ?? m[2]).toLowerCase())
    if (labels.size > 2) return []
  }
  return [...labels]
}

// Only derive keys from the highlighted text or a verified short record
// that will itself be shown as evidence for the link.
export function selectionKeys(text: string, title: string) {
  const statement = currentStatement(text)
  if (historical.test(title) || historical.test(statement)) return []
  const ids = extractStrictIdentifiers(statement).filter(isRecordKey)
  return ids.length ? ids.map(id => id.value.toLowerCase()) : declaredLabels(statement)
}

export function matchesSelection(text: string, title: string, key: string) {
  const statement = currentStatement(text)
  if (historical.test(title) || historical.test(statement)) return false
  const codes = extractStrictIdentifiers(statement).filter(isRecordKey)
  return (codes.length === 0 || (codes.length === 1 && codes[0].value.toLowerCase() === key))
    && containsStrictIdentifier(statement, { kind: 'compound', value: key })
}

export function currentRecord(text: string, title: string) {
  return !historical.test(title) && !historical.test(currentStatement(text))
}

const filler = /^(?:the|what|where|which|when|does|how|for|can|you|this|and|was|with|from|are|has|about|that|will|who|whose|our|should|would|could|please|give|find|name|show|tell|have|been|were|their|your|request|document)$/u
function subjectScore(query: string, text: string) {
  const parts = words(text)
  const english = new Set(parts.filter(t => /^[a-z]/u.test(t)))
  const term = new Set(words(query).filter(t => english.has(t) && !filler.test(t)))
  const proper = query.match(/\b[A-Z][a-z]{2,31}\b/gu)?.some(t => term.has(t.toLowerCase()) && !generic.test(t) && text.includes(t))
  const score = term.size >= (proper ? 2 : 3) ? term.size + Number(!!proper) : 0
  // A lone Han bigram can be a field label or an unrelated person. Require
  // a contiguous phrase, discounting common question and attribute phrases.
  const phrases = new Set<string>()
  for (const part of parts) {
    if (part.length < 3 || /^[a-z]/u.test(part)) continue
    const clean = part.replace(/(?:项目|设备|合同)?负责人|联系方式|联系电话|使用说明|申请日期|截止日期|有效期限|申请时间|登记编号|合同编号|产品型号|项目名称|采购(?:数量|单价|价格)|需要多少|多少钱|是什么|是多少/gu, ' ')
      .replace(/^[的在从为是将把向和与]+|[的从为是将把向和与]+$/gu, '')
    for (let i = 0; i <= clean.length - 3; i++) {
      if (!query.includes(clean.slice(i, i + 3))) continue
      let end = i + 3
      while (end < clean.length && end - i < 24 && query.includes(clean.slice(i, end + 1))) end++
      phrases.add(clean.slice(i, end))
      i = end - 1
    }
  }
  const lengths = [...phrases].map(p => p.length).sort((a, b) => b - a)
  const shared = (lengths[0] ?? 0) + (lengths[1] ?? 0)
  return Math.max(score, shared >= 4 ? shared : 0)
}

// A direct result may match both subject and field, while the directory
// covers just the subject. Do not replace it on the basis of the field alone.
function sameSubject(query: string, lead: string, statement: string) {
  const literal = lead.match(/^\s*[《“「"]?(\p{Script=Han}{4})/u)?.[1]
  if (literal && query.includes(literal) && statement.includes(literal)) return true
  const names = query.match(/\b[A-Z][a-z]{2,31}\b/gu) ?? []
  return names.some(t => !filler.test(t.toLowerCase()) && !generic.test(t)
    && lead.includes(t) && statement.includes(t))
}

export class RecordLinks {
  private readonly rows: Row[] = []
  private readonly byId = new Map<string, Row>()
  private readonly aliases = new Map<string, string | null>()
  private readonly groups = new Map<string, string[]>()
  private readonly eligible = new Map<string, string | undefined>()
  private readonly declarations = new Map<string, string[]>()

  constructor(titles: readonly { id: string; title: string }[]) {
    for (const { id, title } of titles) {
      const key = title.split(/[/\\]/u).pop()!.replace(/\.[a-z0-9]{1,6}$/iu, '').trim().toLowerCase()
      if (/^(?:[a-z]{3,32}(?:[ -][a-z]{2,24}){0,3}|\p{Script=Han}{2,24})$/u.test(key))
        this.aliases.set(key, this.aliases.has(key) ? null : id)
    }
  }

  add(id: string, text: string, title: string) {
    if (text.length > 512 || historical.test(title)) return
    // Do not use a superseded code as a second live destination. Only
    // interpret explicit forward replacement statements, never two dates.
    const correction = currentStatement(text)
    if (historical.test(correction)) return
    const keys = extractStrictIdentifiers(correction).filter(isRecordKey)
    const codes = keys.map(t => t.value.toLowerCase())
    if (codes.length <= 1) this.eligible.set(id, codes[0])
    if (codes.length > 2) return
    // Only single-key records can be destinations. A two-key directory can
    // link two sets of facts, but never connect their members transitively.
    if (codes.length === 1) {
      const group = this.groups.get(codes[0]) ?? []
      group.push(id)
      this.groups.set(codes[0], group)
    }
    // A field name or incidental mention in the body is not an entity.
    // Require the record to introduce a named subject before the key.
    const intro = (keys.length ? correction.slice(0, correction.indexOf(keys[0].value)) : correction).trim()
    const entity = /^(?:The |A |An )?[《“「"]?(\p{Script=Han}{2}|[A-Z][a-zA-Z]{2,31}\b)/u.exec(intro)?.[1]?.toLowerCase()
    const links = new Set<string>()
    // Single names are too ambiguous unless capitalized or explicitly quoted.
    for (const match of correction.matchAll(/[《“「"](?:\p{Script=Han}{2,24}|[A-Za-z]{3,32}(?:[ -][A-Za-z]{2,24}){0,3})[》”」"]|\b[A-Z][a-z]{2,31}\b/gu)) {
      const word = match[0]
      if ((/^[A-Z]/u.test(word) || !codes.length && !word.startsWith('《'))
        && !/(?:\b(?:is|see|named|under|refer to|in|per)|参见|详见|查阅|[:：=])\s*["“]?\s*$/iu.test(correction.slice(Math.max(0, match.index - 24), match.index))) continue
      const target = this.aliases.get(word.replace(/[《“「"》”」]/gu, '').toLowerCase())
      if (target && target !== id) links.add(target)
    }
    if (!codes.length && !links.size) {
      const labels = declaredLabels(correction)
      if (labels.length && labels.every(label => !this.aliases.has(label))) this.declarations.set(id, labels)
      return
    }
    const row = { id, codes, entity: entity ?? '', links: [...links] }
    this.byId.set(id, row)
    if (entity && !generic.test(entity) && !filler.test(entity) && !/^(?:修订|现行|更正|批复|申请)$/u.test(entity))
      this.rows.push(row)
  }

  // Build bounded postings while the cold builder still owns the texts.
  // Accept just one declaration and at most one live destination per label.
  bindLabels(texts: ReadonlyMap<string, string>) {
    if (!this.declarations.size) return
    if (this.declarations.size > 64) { this.declarations.clear(); return }
    const owners = new Map<string, string | null>()
    for (const [id, labels] of this.declarations)
      for (const label of labels) owners.set(label, owners.has(label) ? null : id)
    const targets = new Map<string, string | null>()
    for (const [id, text] of texts) {
      if (!this.eligible.has(id) || this.eligible.get(id) || this.byId.has(id) || this.declarations.has(id)) continue
      const body = currentStatement(text)
      const lower = body.toLowerCase()
      for (const [label, owner] of owners) {
        const start = lower.indexOf(label)
        if (!owner || start < 0 || !containsStrictIdentifier(body, { kind: 'compound', value: label })) continue
        if (label.includes(' ') && /^\s+[A-Z][a-z]{2,}\b/u.test(body.slice(start + label.length))) continue
        targets.set(label, targets.has(label) ? null : id)
      }
    }
    for (const [id, codes] of this.declarations) {
      if (codes.some(label => owners.get(label) !== id || targets.get(label) === null)) continue
      if (codes.length === 2 && targets.get(codes[0]) === targets.get(codes[1])) continue
      this.byId.set(id, { id, codes, entity: '', links: [] })
      for (const code of codes) {
        const target = targets.get(code)
        if (target) this.groups.set(code, [target])
      }
    }
    this.declarations.clear()
  }

  selection(id: string, keys: readonly string[]) {
    const row = this.byId.get(id)
    return keys.map(key => {
      if (!isRecordKey({ kind: 'compound', value: key }) && !row?.codes.includes(key)) return []
      return this.groups.get(key)?.filter(member => member !== id) ?? []
    })
  }

  find(query: string, candidates: readonly Candidate[] = []) {
    if (!this.byId.size || query.length > 384 || /\b(?:previous|history)\b|曾经|历史|原来/iu.test(query)
      || historical.test(query.replace(/\b(?:exclude|excluding|ignore|ignoring) (?:the )?(?:retracted|withdrawn|obsolete|draft)\b|(?:排除|忽略|不含)(?:撤稿|旧版|初稿|草案)/giu, ''))
      || extractStrictIdentifiers(query).some(id => !/^\d{4}-\d{2}-\d{2}$/u.test(id.value))) return
    const keys = new Set(names(query))
    const named = this.rows.filter(row => keys.has(row.entity))
    if (named.length > 1 && new Set(named.map(r => r.entity)).size !== named.length) return
    let anchor: Row | undefined
    let best = 0
    for (const hit of candidates) {
      const row = this.byId.get(hit.docId)
      if (!row) continue
      const statement = currentStatement(hit.text)
      const overlap = subjectScore(query, statement)
      // Prefer a named subject over a coincidentally repeated attribute in
      // its data rows. Two different names cannot establish the same key.
      const nameMatch = named.length === 1 && named[0] === row
      const score = overlap + (nameMatch && (query.toLowerCase().startsWith(row.entity) || overlap) ? 3 : 0)
      if (!score || score < best) continue
      if (score === best) { anchor = undefined; continue }
      best = score
      anchor = row
    }
    if (!best && named.length === 1) anchor = named[0]
    if (!anchor) return
    const lead = candidates[0]
    if (lead && lead.docId !== anchor.id && !named.includes(anchor) && lead.text.length <= 512
      && !historical.test(lead.text) && subjectScore(query, lead.text) > best) {
      const statement = candidates.find(hit => hit.docId === anchor.id)?.text ?? ''
      if (!sameSubject(query, lead.text, statement)
        && !/(?:编号|单号|凭证|回执|工单|合同|登记|索引|参考|详见|参见|\b(?:id|reference|record|ticket|code|booking|order|invoice)\b)/iu.test(statement)) return
    }
    const { id, codes, links } = anchor
    if (comparison.test(query) && codes.length < 2) return
    const members = codes.map(code => this.groups.get(code)?.filter(key => key !== id) ?? [])
    const related = members.flat()
    if ((codes.length > 1 && members.some(list => !list.length)) || related.length > 7) return
    const liveLinks = links.filter(key => this.eligible.has(key) && (!this.eligible.get(key) || codes.includes(this.eligible.get(key)!)))
    if (!codes.length && !liveLinks.length) return
    return { anchor: id, codes, entity: anchor.entity, members: related, branches: members, links: liveLinks }
  }
}

/** A near code is not the missing document. Only reject same-namespace
 * identifiers with conflicting suffixes. Plain text remains searchable. */
export function conflictingRecord(text: string, code: string) {
  if (text.length > 512 || containsStrictIdentifier(text, { kind: 'compound', value: code })) return false
  if (/^\p{Script=Han}{3,12}$/u.test(code)) {
    // Require a bounded label, not an incidental bigram inside prose.
    const lead = text.trim().replace(/^[“「"]/u, '')
    const label = lead.slice(0, code.length)
    return /^[的为在，：、」”":\s]/u.test(lead.slice(code.length))
      && (label.startsWith(code.slice(0, -1)) || label.endsWith(code.slice(1)))
  }
  if (code.includes(' ')) {
    const words = code.split(' ')
    const lead = /^(?:The )?([A-Z][a-z]{2,23}) ([A-Z][a-z]{2,23})\b/u.exec(text.trim())
    return !!lead && (lead[1].toLowerCase() === words[0] || lead[2].toLowerCase() === words.at(-1))
  }
  const suffix = /^\d+([-_/][a-z]+)$/iu.exec(code)?.[1]
  if (suffix) {
    const candidates = extractStrictIdentifiers(text).filter(k => isRecordKey(k) && k.value.toLowerCase().endsWith(suffix))
    return candidates.length === 1 && Math.abs(candidates[0].value.length - code.length) <= 1
  }
  const prefix = /^[a-z]+[-_/:.]?/iu.exec(code)?.[0]
  if (!prefix) return false
  const found = extractStrictIdentifiers(text).filter(k => isRecordKey(k)
    && k.value.toLowerCase().startsWith(prefix) && /^\d/u.test(k.value.slice(prefix.length)))
  // A cross-reference between two entries of the register may itself
  // resolve the link. Model numbers from unrelated namespaces are values.
  if (found.length !== 1) return false
  const key = found[0].value.toLowerCase()
  return key !== code && Math.abs(key.length - code.length) <= 2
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
    || /\d|[?？].+|[,，;；、及与或]|\b(?:if|would|could|last|first|and|or|both|maximum|minimum|total|deadline|when|until|after|before|date|sum|difference|combined)\b|日期|合计|总计|最大|最小|和|到期|之前|之后|如果|能否|是否|之差|加上/iu.test(query)) return false
  const sought = new Set(names(query).filter(key => !common.test(key)))
  const matches = (row: { text: string }) => names(row.text).filter(key => sought.has(key)).length >= 2
  return matches(facts[0]) && !facts.slice(1).some(matches)
}
