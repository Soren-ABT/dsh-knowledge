import { estimateContextTokens, serializeContextWindow } from '../knowledge/context-protocol.js'
import type { ContextChunkExcerpt, SearchHit } from '../knowledge/types.js'
import type { AutoRetrieveCandidate, EvidenceCoverage } from './auto-retrieve-selection.js'

type Interval = [start: number, end: number]

/** renderAutoRetrieveHit identifies partial excerpts by canonical UTF-16
 * offsets. A complete chunk uses its ordinary generated id. */
function decodeKey(key: string): [string, number, number] {
  if (key.startsWith('[')) {
    try {
      const value = JSON.parse(key)
      if (Array.isArray(value) && value.length === 3 && typeof value[0] === 'string'
        && Number.isSafeInteger(value[1]) && Number.isSafeInteger(value[2])
        && value[1] >= 0 && value[2] > value[1]) return [value[0], value[1], value[2]]
    } catch { /* Treat non-range keys as opaque ids. */ }
  }
  return [key, 0, Infinity]
}

/** A transient index, rebuilt from the bounded FIFO so that evicting a key
 * also forgets its range. Merge touching intervals but never bridge a gap. */
export class VisibleEvidence {
  private readonly ranges = new Map<string, Interval[]>()

  constructor(keys: Iterable<string> = []) {
    this.add(keys)
  }

  add(keys: Iterable<string>): void {
    for (const key of keys) {
      let [id, start, end] = decodeKey(key)
      const ranges = this.ranges.get(id) ?? []
      for (let i = ranges.length - 1; i >= 0; i--) {
        const [lo, hi] = ranges[i]
        if (lo > end || hi < start) continue
        start = Math.min(start, lo)
        end = Math.max(end, hi)
        ranges.splice(i, 1)
      }
      ranges.push([start, end])
      this.ranges.set(id, ranges)
    }
  }

  contains(id: string, start: number, end: number): boolean {
    return this.ranges.get(id)?.some(([lo, hi]) => lo <= start && hi >= end) ?? false
  }

  covers({ evidenceKeys, hit }: AutoRetrieveCandidate): boolean {
    if (!this.ranges.size) return !evidenceKeys.length
    return evidenceKeys.every(key => {
      const [id, start, end] = decodeKey(key)
      if (end !== Infinity || !this.ranges.has(id)) return this.contains(id, start, end)
      if (id === hit.chunkId) return this.contains(id, 0, hit.text.length)
      const window = hit.contextWindow
      const part = window?.before.find(p => p.chunkId === id) ?? window?.after.find(p => p.chunkId === id)
      return this.contains(id, 0, part?.textEnd ?? Infinity)
    })
  }
}

/** Only ordinary full, stand-alone passages can be duplicates by content.
 * Do not conflate documents, headings, revisions, OCR blocks, or pages.
 * Even a one-character difference (a sign, number or negation) matters. */
function standalone(hit: SearchHit): boolean {
  const window = hit.contextWindow
  return !hit.sourceSpans?.length && (!window || (!window.before.length && !window.after.length
    && !window.anchor.sourceSpans?.length && !window.anchor.truncatedStart && !window.anchor.truncatedEnd
    && window.anchor.text === hit.text && window.anchor.heading === hit.heading))
}

export function repeatedPassage(a: SearchHit, b: SearchHit): boolean {
  return a.docId === b.docId && a.baseId === b.baseId && a.documentTitle === b.documentTitle
    && a.heading === b.heading && a.processingRevision === b.processingRevision
    && standalone(a) && standalone(b) && a.text === b.text
}

/** Prune delivered neighbours before a new remote call. Within a single
 * prompt only trim the outside edges to keep each reduced window contiguous.
 * The anchor always retains its canonical identity and position. */
export function trimCoveredNeighbours(hit: SearchHit, seen: VisibleEvidence, edgesOnly = false): SearchHit {
  const window = hit.contextWindow
  if (!window) return hit
  const covered = (part: ContextChunkExcerpt) => seen.contains(part.chunkId, part.textStart, part.textEnd)
  let before: ContextChunkExcerpt[], after: ContextChunkExcerpt[]
  if (edgesOnly) {
    let start = 0
    let end = window.after.length
    while (start < window.before.length && covered(window.before[start])) start++
    while (end > 0 && covered(window.after[end - 1])) end--
    before = window.before.slice(start)
    after = window.after.slice(0, end)
  } else {
    before = window.before.filter(part => !covered(part))
    after = window.after.filter(part => !covered(part))
  }
  if (before.length === window.before.length && after.length === window.after.length) return hit
  const next = {
    ...window,
    before,
    after,
    hasMoreBefore: window.hasMoreBefore || before.length < window.before.length,
    hasMoreAfter: window.hasMoreAfter || after.length < window.after.length,
  }
  return { ...hit, contextWindow: { ...next, estimatedTokens: estimateContextTokens(serializeContextWindow(next)) } }
}

/** Two winners can share a prefix/suffix of neighbours. Drop the overlap
 * only if no evidence is lost to a different crop, no unseen material is
 * introduced and the reduced preview still independently passes the gates. */
export function compactAutoWindows(
  candidates: readonly AutoRetrieveCandidate[],
  preview: (hit: SearchHit, score: number) => AutoRetrieveCandidate,
  relevant: (candidate: AutoRetrieveCandidate) => boolean,
  coverage?: EvidenceCoverage,
): readonly AutoRetrieveCandidate[] {
  if (candidates.length < 2) return candidates
  const shown: string[] = []
  return candidates.map(candidate => {
    const hit = shown.length ? trimCoveredNeighbours(candidate.hit, new VisibleEvidence(shown), true) : candidate.hit
    if (hit !== candidate.hit) {
      const shorter = preview(hit, candidate.score)
      if (shorter.evidenceKeys.length && relevant(shorter)
        && estimateContextTokens(shorter.evidence) < estimateContextTokens(candidate.evidence)
        && !coverage?.checks.some(check => check(candidate.matchText) && !check(shorter.matchText))
        && new VisibleEvidence(candidate.evidenceKeys).covers(shorter)
        && new VisibleEvidence([...shown, ...shorter.evidenceKeys]).covers(candidate)) {
        candidate = shorter
      }
    }
    shown.push(...candidate.evidenceKeys)
    return candidate
  })
}
