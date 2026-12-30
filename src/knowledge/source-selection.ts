import { containsStrictIdentifier, extractStrictIdentifiers } from './identifier.js'
import { throwIfAborted } from './net.js'
import { attachContextWindows, searchHitOf, type DocumentCheck, type SearchCandidate } from './search-context.js'
import { currentChunk, currentSource, snapshotCurrent, sourceLibrary, waitForSource } from './source-library.js'
import { sourceNeighbors, type GraphDocument, type Neighborhood } from './source-neighbors.js'
import { rankedSources } from './source-rank.js'
import { graphNetwork, type GraphNetwork } from './graph-inference.js'
import { graphPassages } from './graph-passages.js'
import { readGraph, type SourceScore } from './graph-reader.js'
import { reuseGraphRanking } from './graph-reuse.js'
import { graphFocus } from './graph-focus.js'
import type { Store } from './store.js'
import type { SearchHit, SearchResult } from './types.js'

/** In a small library the candidate pool may contain every document.
 * Avoid filling the page with material disconnected from the question.
 * A connection admits a candidate for ranking, never a citation. */
export function connectedSources(graph: Neighborhood, primary: ReadonlyMap<string, unknown>) {
  const { nodes, bm, index } = graph
  const accepted = new Set<string>()
  const edges = new Set<string>()
  const names = new Set<string>()
  const keys = new Set<string>()
  for (const { doc, mentioned } of nodes) {
    if (primary.has(doc.id) || mentioned || bm.has(doc.id)) accepted.add(doc.id)
  }
  const expanded = new Set<string>()
  for (let depth = 0; depth < 3 && accepted.size < nodes.length; depth++) {
    for (const node of nodes) {
      if (!accepted.has(node.doc.id) || expanded.has(node.doc.id)) continue
      expanded.add(node.doc.id)
      for (const id of node.edges.keys()) edges.add(id)
      for (const t of [...node.title, ...node.body]) {
        if (t.key.length < 2 || index.content.df(t.key) > Math.max(3, index.titles.size / 3)) continue
        keys.add(t.key)
        if (t.proper || node.titleKeys.has(t.key)) names.add(t.key)
      }
    }
    const count = accepted.size
    for (const node of nodes) {
      if (accepted.has(node.doc.id)) continue
      if (edges.has(node.doc.id) || Array.from(node.edges.keys()).some((id) => expanded.has(id))) {
        accepted.add(node.doc.id)
        continue
      }
      let common = 0
      for (const key of node.keys) {
        if (names.has(key) || (keys.has(key) && (node.titleKeys.has(key) || ++common >= 2))) {
          accepted.add(node.doc.id)
          break
        }
      }
    }
    if (count === accepted.size) break
  }
  return accepted
}

/** Only eligible single-base, unfiltered lexical questions arrive here. */
export async function sourceSelection(
  store: Store,
  baseId: string,
  first: SearchResult,
  topK: number,
  accepts: DocumentCheck | undefined,
  radius: number,
  tokens: number,
  check: () => void,
  signal?: AbortSignal,
): Promise<{ hits: SearchHit[]; graphReader?: boolean; graphContextual?: boolean } | undefined> {
  if (first.reranked || first.mode !== 'lexical' || !first.retrieval?.lexical.succeeded) return
  const snapshot = await sourceLibrary(store, baseId, check, signal)
  if (!snapshot) return
  throwIfAborted(signal)
  check()
  if (!snapshotCurrent(store, snapshot)) return
  const { query, hits } = first
  const primary = new Map(hits.map((h) => [h.docId, h]))
  const candidates = new Map<string, SearchCandidate>()
  const live: DocumentCheck = (d) => currentSource(d, baseId) && (!accepts || accepts(d))
  const read = (ids: string[]) => {
    const docs: GraphDocument[] = []
    if (!ids.length) return docs
    const ranges = ids.map((docId) => ({ docId, fromIdx: 0, toIdx: 0 }))
    const wanted = new Set(ids)
    for (const c of store.listChunksByIndexRanges(ranges, false)) {
      const d = store.getDocument(c.docId)
      if (!d || !wanted.has(d.id) || !live(d) || !currentChunk(c, d)) continue
      const firstHit = primary.get(d.id)
      if (
        firstHit &&
        (firstHit.chunkId !== c.id || firstHit.text !== c.text || firstHit.documentTitle !== d.title)
      )
        continue
      const hit = searchHitOf(c, {
        id: c.id,
        score: 0,
        lexicalScore: firstHit?.lexicalScore ?? firstHit?.score ?? 0,
      })
      if (!hit) continue
      candidates.set(d.id, hit)
      docs.push({ id: d.id, title: d.title, text: c.text })
    }
    return docs
  }
  const graph = sourceNeighbors(query, snapshot.index, hits, read)
  if (
    graph.nodes.length < 2 ||
    !graph.nodes.some((v) => v.mentioned || v.score > 0) ||
    hits.some((h) => !candidates.has(h.docId))
  )
    return
  const connected = connectedSources(graph, primary)
  if (connected.size < 2) return
  const ranked = rankedSources(graph, query).filter(({ i }) => connected.has(graph.nodes[i].doc.id))
  if (ranked.length < 2) return
  let order: SourceScore[] = ranked.map(({ i, raw }) => ({ id: graph.nodes[i].doc.id, raw }))
  const directory = process.env.DSH_KNOWLEDGE_GRAPH_DIR?.trim()
  const device = process.env.DSH_KNOWLEDGE_GRAPH_DEVICE?.trim() || 'cpu'
  const mode = process.env.DSH_KNOWLEDGE_GRAPH_MODE?.trim() || 'reader'
  let active: GraphNetwork | undefined
  if (directory) {
    const guard = () => {
      throwIfAborted(signal)
      check()
      if (
        !snapshotCurrent(store, snapshot) ||
        process.env.DSH_KNOWLEDGE_GRAPH_DIR?.trim() !== directory ||
        (process.env.DSH_KNOWLEDGE_GRAPH_MODE?.trim() || 'reader') !== mode ||
        (process.env.DSH_KNOWLEDGE_GRAPH_DEVICE?.trim() || 'cpu') !== device
      )
        throw new Error('Graph source changed')
    }
    try {
      guard()
      const net = await waitForSource(graphNetwork(directory, device, mode), signal)
      guard()
      const bank = await waitForSource(graphPassages(store, baseId, snapshot.index, net, guard), signal)
      guard()
      const predict = mode === 'contextual' ? (await import('./graph-order.js')).rankContext : readGraph
      guard()
      const scores = reuseGraphRanking(bank, net, mode, query, order, guard, () =>
        predict(net, bank, query, order, guard),
      )
      const learned = (await waitForSource(scores, signal)).filter(
        (x) => bank.size > 24 || connected.has(x.id) || x.raw > 0,
      )
      guard()
      if (learned.length >= 2 && learned.every((x) => Number.isFinite(x.raw))) {
        order = learned
        active = net
      }
    } catch {
      // The local pack is optional. Cancellation and revocation still
      // apply when loading or inference fails.
      throwIfAborted(signal)
      check()
    }
    if (!snapshotCurrent(store, snapshot)) return
    if (snapshot.version.content === undefined) {
      // A small in-memory store without a content revision is never
      // cached. Compare every source consulted across the async boundary.
      const rows = new Map(read(graph.nodes.map((n) => n.doc.id)).map((d) => [d.id, d]))
      if (
        graph.nodes.some(({ doc }) => rows.get(doc.id)?.text !== doc.text || rows.get(doc.id)?.title !== doc.title)
      )
        return
    }
  }
  const page = order.slice(0, topK)
  const extra = page.filter((x) => !candidates.has(x.id)).map((x) => x.id)
  if (extra.length && read(extra).length !== extra.length) return
  if (!page.every((x) => candidates.has(x.id))) return
  const winners = page.map(({ id, raw, hint }) => {
    const hit = candidates.get(id)!
    const title = snapshot.index.titles.get(id)?.original
    const range = active && hint && title !== undefined ? graphFocus(active, title, hit.text, hint) : undefined
    return {
      ...hit,
      score: 1 / (1 + Math.exp(-raw)),
      ...(range ? { ...range, semanticChunkId: hit.chunkId } : {}),
    }
  })
  if (!snapshotCurrent(store, snapshot)) return
  const selected = attachContextWindows(store, winners, query, radius, tokens, live)
  if (selected.length !== winners.length || !snapshotCurrent(store, snapshot)) return
  for (const id of extractStrictIdentifiers(query)) {
    const matches = (h: SearchHit) => containsStrictIdentifier(h.documentTitle + '\n' + h.text, id)
    if (hits.slice(0, topK).some(matches) && !selected.some(matches)) return
  }
  return {
    hits: selected,
    ...(directory ? { graphReader: !!active } : {}),
    ...(directory && mode === 'contextual' ? { graphContextual: !!active } : {}),
  }
}
