import { passageIdentifiers } from '../knowledge/passage-focus.js'
import { sourceSpanLabel } from '../knowledge/source-spans.js'
import { treeMargin } from '../knowledge/tree-model.js'
import type { SearchHit } from '../knowledge/types.js'
import { evidenceParts, renderRange } from './evidence-passages.js'
import { pairPassageFeatures } from './passage-features.js'
import trees from './passage-model.json' with { type: 'json' }

/** A small sentence prior for the two leading jointly ranked English
 * sources. It is conditional on the input pair. Do not use this score to
 * admit evidence, to rank documents or to assert a citation relationship. */
export function pairPassages(query: string, hits: SearchHit[]) {
  const pair = hits.slice(0, 2)
  if (pair.length !== 2 || pair[0].baseId !== pair[1].baseId || pair[0].docId === pair[1].docId
    || pair.some(h => h.hop) || /\p{Script=Han}/u.test(query) || passageIdentifiers(query).length) return
  const anchors = pair.map(h => h.contextWindow?.anchor ?? evidenceParts(h)[0])
  if (anchors.some((p, i) => !p.text.trim() || p.text.length > 8192 || p.truncatedStart || p.truncatedEnd
    || p.text !== pair[i].text || p.chunkId !== pair[i].chunkId || /[|｜]|\x60{3}|~~~/u.test(p.text)
    || p.sourceSpans?.some(s => ['code', 'equation', 'table'].includes(s.blockType)))) return
  const features = pairPassageFeatures(query, pair.map(h => ({ title: h.documentTitle, text: h.text })))
  if (features.some(rows => !rows.length || rows.length >= 64)) return
  return features.map((rows, i) => {
    const ranked = rows.map(({ x, start, end }) => ({ start, end, margin: treeMargin(trees, x) }))
      .sort((a, b) => b.margin - a.margin)
    const anchor = anchors[i]
    function quote(indices: number[]) {
      const groups: Array<{ start: number; end: number }> = []
      for (const { start, end } of indices.map(k => ranked[k]).sort((a, b) => a.start - b.start)) {
        const last = groups.at(-1)
        if (last && !anchor.text.slice(last.end, start).trim()) last.end = end
        else groups.push({ start, end })
      }
      const excerpts = groups.map(({ start, end }) => renderRange(anchor, start, end, anchor).excerpt)
      const body = excerpts.map(p => sourceSpanLabel(p.sourceSpans) + p.text.trim()).join(' … ')
      return { excerpts, body }
    }
    return { ranked, quote }
  })
}
