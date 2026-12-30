import { containsStrictIdentifier, extractStrictIdentifiers } from '../knowledge/identifier.js'
import { compileLexicalQuery } from '../knowledge/lexical-query.js'
import type { SearchHit } from '../knowledge/types.js'

function followUpTerms(query: string) {
  const clause = query.match(/(?:[，,。;；]\s*|\b(?:and|then)\s+)(?:它|其|该|这个|那里|那[个位]|(?:where|when|how|what|which)\b)(.{2,160})$/iu)?.[1]
  if (!clause) return []
  const { pairs, match } = compileLexicalQuery(clause)
  return [...pairs, ...match].filter(t => !/^(?:位置|地方|怎么|在哪|那里|这里|那个|多少|does|its|their)$/iu.test(t))
}

/** A user asks where a named entity is or what it does, but only the
 * first source names it. Follow one explicit quotation inside the existing
 * same-library results. No generated search, graph or provider call. */
export function linkedEvidence(
  query: string, first: SearchHit, visible: string, hits: readonly SearchHit[],
): SearchHit | undefined {
  const terms = followUpTerms(query)
  if (!terms.length) return
  // Require the actual quoted text, not a match supplied by metadata.
  const references = first.contextWindow?.anchor.text ?? first.text
  for (const quote of references.slice(0, 4096).matchAll(/“([^”\n]{3,48})”|《([^》\n]{3,48})》|"([^"\n]{3,48})"/gu)) {
    const name = (quote[1] ?? quote[2] ?? quote[3]).trim()
    if (name.length < 3 || !visible.includes(quote[0]) || query.includes(name)) continue
    const matches = hits.filter(hit => {
      if (hit.baseId !== first.baseId || hit.docId === first.docId || !hit.documentTitle.includes(name)) return false
      const body = hit.contextWindow?.anchor.text ?? hit.text
      if (!body.includes(name)) return false
      const rest = body.replaceAll(name, '').toLowerCase()
      return terms.some(term => rest.includes(term.toLowerCase()))
    })
    if (matches.length && matches.every(hit => hit.docId === matches[0].docId)) return matches[0]
  }
}

/** Manual search can also join two returned anchors on one literal key.
 * Only use a new, complete alphanumeric key and require a term from the
 * follow-up clause in the destination. Conflicting links keep rank order. */
export function linkedIdentifier(query: string, first: SearchHit, visible: string, hits: readonly SearchHit[]) {
  const terms = followUpTerms(query)
  if (!terms.length) return
  const anchor = first.contextWindow?.anchor.text ?? first.text
  const ids = extractStrictIdentifiers(anchor).filter(id => id.kind === 'compound' && /[a-z]/i.test(id.value)
    && /\d/.test(id.value) && id.value.length >= 5 && !containsStrictIdentifier(query, id)
    && containsStrictIdentifier(visible, id))
  if (ids.length !== 1) return
  const [id] = ids
  const matches = hits.filter(hit => {
    if (hit.baseId !== first.baseId || hit.docId === first.docId) return false
    const body = hit.contextWindow?.anchor.text ?? hit.text
    if (!containsStrictIdentifier(body, id)) return false
    const lower = body.toLowerCase()
    return terms.some(term => lower.includes(term.toLowerCase()))
  })
  if (matches.length && matches.every(hit => hit.docId === matches[0].docId)) {
    return { hit: matches[0], key: id.value }
  }
}
