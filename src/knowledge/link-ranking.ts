import { linkFeatures } from './link-features.js'
import { linkShortlist, linkTopology } from './link-topology.js'
import { treeMargin } from './tree-model.js'
import trees from './link-model.json' with { type: 'json' }
import { queryTerms } from './evidence-support.js'
import { containsStrictIdentifier, extractStrictIdentifiers } from './identifier.js'
import { attachContextWindows, searchHitOf, type DocumentCheck } from './search-context.js'
import type { RetrievalDocumentFilter } from './chunkdb.js'
import type { Store } from './store.js'
import type { SearchHit, SearchResult } from './types.js'

export const LINK_POOL = 16
// Keep the lexical request bounded independently from the number of
// authorized first chunks that can be checked together.
const SMALL_LIBRARY = 24

/** Trained only on English questions. Do not reinterpret bare keys, filters,
 * code or short literal searches as requests for related passages. */
export function pairQuestion(query: string): boolean {
  return query.length <= 512 && !/[\p{Script=Han}\x60]/u.test(query)
    && (query.match(/[a-z]+/gi)?.length ?? 0) >= 4
    && (/\?/u.test(query) || /\b(?:who|what|how|where|when|which|why|whose|whom|compare|between|both)\b/iu.test(query)
      || /^(?:are|was|were|is|did|do|does|can|name|give|find|list|identify|describe)\b/iu.test(query))
}

/** LightGBM inference on numeric features only. Scores determine the order
 * within this pool, never a probability, lexical score or factual claim. */
export function pairMargin(input: number[]) {
  return treeMargin(trees,input)
}

/** A local, bounded alternative to serial lexical follow-ups. Retain the
 * primary lane scores. A document discovered only by the joint pass carries
 * zero primary credit. Never infer a verified citation edge from proximity. */
export function pairSelection(
  store: Store, baseId: string, first: SearchResult, topK: number, filter: RetrievalDocumentFilter | undefined,
  check: DocumentCheck | undefined, radius: number, tokens: number,
): SearchHit[] | undefined {
  const { query, hits } = first
  if (first.reranked || first.mode !== 'lexical' || !first.retrieval?.lexical.succeeded) return
  const allowed = filter?.docIds ? new Set(filter.docIds) : undefined
  const excluded = new Set(filter?.excludeDocIds)
  const accepts: DocumentCheck = d => d.baseId === baseId && (!allowed || allowed.has(d.id))
    && !excluded.has(d.id) && (!check || check(d))
  const pool = new Map(hits.slice(0,LINK_POOL).map(h => [h.docId,h]))
  const primary = new Set(pool.keys())
  // A small filtered set can contain relevant secondary sources with zero
  // lexical overlap. Inspect first chunks only, in one bounded storage read.
  const closed = (allowed && allowed.size <= SMALL_LIBRARY)
    || store.catalog.summary(baseId).documentCount <= SMALL_LIBRARY
  if (closed) {
    const docs = allowed && allowed.size <= SMALL_LIBRARY
      ? [...store.catalog.select(baseId,allowed)] : store.listDocuments(baseId)
    const wanted = new Map(docs.filter(d=>accepts(d) && !pool.has(d.id) && d.chunkCount>0
      && !d.incomplete && !d.embeddingProgress).map(d=>[d.id,d]))
    const ranges = [...wanted.keys()].slice(0,SMALL_LIBRARY-pool.size).map(docId=>({docId,fromIdx:0,toIdx:0}))
    if (ranges.length) for (const chunk of store.listChunksByIndexRanges(ranges,false)) {
      const doc = wanted.get(chunk.docId)
      if (!doc || chunk.baseId!==baseId || chunk.index!==0 || pool.size>=SMALL_LIBRARY
        || (doc.processing && doc.processing.revision !== chunk.processingRevision)) continue
      const candidate = searchHitOf(chunk,{id:chunk.id,score:0})
      if (candidate) pool.set(doc.id,{...candidate,documentTitle:doc.title})
    }
  }
  if (pool.size < 2) return
  const items = [...pool.values()]
  const match = queryTerms(query)
  const support = items.map(h=>match(h.documentTitle+'\n'+h.text.slice(0,4096)).matches)
  if (!support.some(s=>s.length)) return
  const graph = linkTopology(query, items)
  const { documents, anchors, outgoing } = graph
  // An open-ended lexical page may have omitted the very document that
  // resolves a named reference. Keep the explicit local probes available.
  if (!closed && !anchors.some(Boolean)) return
  const shortlist = linkShortlist(graph,support,LINK_POOL,primary.size)
  const features = linkFeatures(query,shortlist.map(i=>documents[i]))
  const scores = features.map(({i,j,x})=>({i:shortlist[i],j:shortlist[j],margin:pairMargin(x)}))
    .sort((a,b)=>b.margin-a.margin)
  const win = scores[0]
  const linked = (i: number, j: number) => outgoing[i][j] || outgoing[j][i]
  if (!closed && !(anchors[win.i] && anchors[win.j]) && !linked(win.i,win.j)) return
  const covered = new Set([...support[win.i],...support[win.j]])
  if (covered.size < 2 && !(anchors[win.i] && anchors[win.j])
    && !((anchors[win.i] || anchors[win.j]) && linked(win.i,win.j))) return
  // A source added outside the lexical lane must contribute a query
  // aspect or have independent evidence of a link to the other source.
  const relevant = (i: number) => primary.has(items[i].docId) || support[i].length > 0 || anchors[i]
  for (const [i,j] of [[win.i,win.j],[win.j,win.i]]) {
    if (!relevant(i) && !linked(i,j)) return
  }
  // A compound name inside a natural question need not suppress the
  // entire joint pass. Keep an exact key in the primary lane if the
  // proposed pair would discard it.
  const ids = extractStrictIdentifiers(query)
  for (const id of ids) {
    const has = (h: SearchHit) => containsStrictIdentifier(h.documentTitle + '\n' + h.text, id)
    if (!has(items[win.i]) && !has(items[win.j]) && hits.slice(0,topK).some(has)) return
  }
  const indices = new Set([win.i,win.j])
  if (topK > 2) {
    // Preserve the winning order. Prefer an actual intervening source
    // between endpoints, then a reference covering another query aspect.
    // A title edge affects ranking only. It is not a verified citation.
    const tail = [...new Set(scores.flatMap(({i,j}) => [i,j]))].filter(i=>!indices.has(i))
    const connects = (i: number) => outgoing[win.i][i] && outgoing[i][win.j]
      || outgoing[win.j][i] && outgoing[i][win.i]
    const priority = (i: number) => !linked(win.i,win.j) && connects(i) ? 2
      : (linked(win.i,i) || linked(win.j,i)) && support[i].some(w=>!covered.has(w)) ? 1 : 0
    for (const i of tail.sort((a,b)=>priority(b)-priority(a))) {
      if (relevant(i) || [...indices].some(k=>outgoing[k][i])) indices.add(i)
      if (indices.size >= topK) break
    }
  }
  const selected = [...indices].slice(0,topK).map(i=>items[i])
  const live = attachContextWindows(store, selected,query,radius,tokens,accepts)
  if (live.length===selected.length) return live
}
