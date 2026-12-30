import { clampInt } from '../knowledge/bounds.js'
import { containsStrictIdentifier } from '../knowledge/identifier.js'
import type { SearchHit } from '../knowledge/types.js'
import { repeatedPassage, VisibleEvidence } from './auto-retrieve-overlap.js'

export interface AutoRetrievePreview {
  readonly evidence: string
  /** Visible document content, excluding citation identifiers and library metadata. */
  readonly matchText: string
  /** Visible prose after clipping, before headings and labels are added. */
  readonly bodyText?: string
  /** Only visible anchor prose, excluding title, headings and neighbours. */
  readonly anchorText?: string
  /** Full chunk ids or partial source ranges actually visible after clipping. */
  readonly evidenceKeys: readonly string[]
}

export interface AutoRetrieveCandidate extends AutoRetrievePreview {
  readonly hit: SearchHit
  readonly score: number
}

export interface EvidenceCoverage {
  readonly checks: readonly ((text: string) => boolean)[]
  /** Comparison IDs must all survive. Measurements can have a partial answer. */
  readonly required: boolean
  /** A tentative phrase split may reorder hits only if all phrases match. */
  readonly preferComplete?: boolean
}

/** A hybrid order has no absolute relevance scale. Its gate must examine
 * the original lane scores and the evidence actually visible to the user. */
export type EvidenceGate = 'lexical' | 'rerank' | ((candidate: AutoRetrieveCandidate) => boolean)

export const LEXICAL_MIN_SCORE = 0.12
const RERANK_MIN_SCORE = 0.3
const STRONG_SCORE_MULTIPLIER = 2
const LEAD_RATIO = 1.2
const GROUP_RATIO = 0.6
const DEFAULT_BASE_WEIGHT = 3

/** Compare lexical relevance only to other lexical scores, never RRF or
 * cosine. A weak pool with no clear leader should not trigger injection. */
export function lexicalFloor(first: number, second?: number): number {
  if (!Number.isFinite(first) || first < LEXICAL_MIN_SCORE) return Infinity
  if (second !== undefined && first < LEXICAL_MIN_SCORE * STRONG_SCORE_MULTIPLIER
    && first < second * LEAD_RATIO) return Infinity
  return first * GROUP_RATIO
}

export function quotedSubjects(query: string): string[] {
  if (query.length > 200) return []
  return [...query.matchAll(/“([^”\n]+)”|《([^》\n]+)》|"([^"\n]+)"|`([^`\n]+)`/gu)]
    .map(match => (match[1] ?? match[2] ?? match[3] ?? match[4]).trim())
}

/** Only use explicit pairs/triples of names. A speculative phrase split
 * cannot relax any gate, expand the search, or require an exact answer. */
export function comparisonCoverage(query: string): EvidenceCoverage | undefined {
  if (query.length > 200 || !/分别|各自|比较|对比|区别|差异|\b(?:compare|versus|vs|differences?)\b/iu.test(query)) return
  let names = quotedSubjects(query)
  if (!names.length) {
    const list = query.replace(/^.*?(?:比较|对比|\bcompare\b|\bbetween\b)/iu, '')
      .split(/[，。！？；;?!\n]|分别|各自|有何|有什么|有哪些|\b(?:for|on|under|during|in|with)\b/iu)[0]
    names = list.split(/以及|和|与|、|,\s*(?:and\s+)?|\s+(?:and|versus|vs\.?)\s+/iu)
      .map((part, i) => i === 0 ? part.split('的').at(-1)! : part.split('的')[0])
  }
  names = names.map(name => name.trim().toLowerCase())
  if (names.length < 2 || names.length > 3 || names.length !== new Set(names).size
    || names.some(name => name.length < 2 || name.length > 40 || !/\p{L}/u.test(name))) return
  return {
    required: false, preferComplete: true,
    checks: names.map(name => text => containsStrictIdentifier(text, { value: name, kind: 'compound' })),
  }
}

/** Apply relevance thresholds and per-base limits to freshly ranked evidence. */
export function selectAutoRetrieveEvidence(
  ranked: readonly AutoRetrieveCandidate[],
  gate: EvidenceGate,
  limit: number,
  weightFor: (baseId: string) => number,
  coverage?: EvidenceCoverage,
): AutoRetrieveCandidate[] {
  if (!ranked.length || limit < 1) return []
  const floor = gate === 'lexical' ? lexicalFloor(ranked[0].score, ranked[1]?.score) : RERANK_MIN_SCORE
  const eligible = ranked.filter(candidate => Number.isFinite(candidate.score)
    && (typeof gate === 'function' ? gate(candidate) : candidate.score >= floor))
  const seats = new Map<string, number>()
  for (const { hit: { baseId } } of eligible) {
    if (!seats.has(baseId)) seats.set(baseId, clampInt(weightFor(baseId), 0, 5, DEFAULT_BASE_WEIGHT))
  }
  const preferred = coverage ? coverSubjects(eligible, seats, limit, coverage) : []
  // Leave redundant passages out of an exact comparison. Validate the
  // complete subject set again after any late deletion or budget clipping.
  if (coverage?.required) return preferred
  const covered = new VisibleEvidence()
  const chosen: AutoRetrieveCandidate[] = []
  for (const candidate of preferred.length ? [...preferred, ...eligible] : eligible) {
    if (chosen.includes(candidate)) continue
    // Once both names are evidenced, leave out a third document matching
    // only the shared attribute. An incomplete split keeps ordinary order.
    if (preferred.length && coverage?.preferComplete && !coverage.checks.some(check => check(candidate.matchText))) continue
    // Adjacent hits can expose the exact same set of excerpts with different
    // anchors. Leave the remaining seats available for new evidence.
    if (candidate.hit.contextWindow && covered.covers(candidate)) continue
    if (candidate.evidenceKeys.includes(candidate.hit.chunkId) && chosen.some(previous =>
      previous.evidenceKeys.includes(previous.hit.chunkId) && repeatedPassage(previous.hit, candidate.hit))) continue
    const id = candidate.hit.baseId
    const left = seats.get(id)!
    if (left <= 0) continue
    seats.set(id, left - 1)
    covered.add(candidate.evidenceKeys)
    chosen.push(candidate)
    // A run of windows A+B, A+B+C, B+C+D can fill every seat even
    // though the middle one adds nothing to the final visible union.
    // Keep the leader and any explicitly selected comparison/quantity.
    if (chosen.length > 2 && candidate.hit.contextWindow) {
      const middle = chosen[chosen.length - 2]
      if (middle.hit.contextWindow && !preferred.includes(middle)) {
        const neighbours = [chosen[chosen.length - 3], candidate]
        if (neighbours.every(({ hit }) => hit.docId === middle.hit.docId && hit.baseId === middle.hit.baseId
          && hit.documentTitle === middle.hit.documentTitle && hit.processingRevision === middle.hit.processingRevision
          && hit.heading === middle.hit.heading)
          && new VisibleEvidence(neighbours.flatMap(item => item.evidenceKeys)).covers(middle)) {
          chosen.splice(chosen.length - 2, 1)
          seats.set(id, left)
        }
      }
    }
    if (chosen.length >= limit) break
  }
  return chosen
}

/** The automatic pool has at most 12 candidates and 3 seats. Inspect at most
 * 12 + 66 + 220 subsets in rank order, keeping the first maximum-coverage
 * set. Greedy selection can spend a library's only seat on a subject that
 * another library could provide, leaving a second subject uncovered. */
function coverSubjects(
  ranked: readonly AutoRetrieveCandidate[],
  seats: ReadonlyMap<string, number>,
  limit: number,
  { checks, required, preferComplete }: EvidenceCoverage,
): AutoRetrieveCandidate[] {
  const matches = ranked.map(candidate => checks.map(check => check(candidate.matchText)))
  const chosen: AutoRetrieveCandidate[] = []
  let best: AutoRetrieveCandidate[] = []
  let count = 0
  function visit(from: number, covered: boolean[]): void {
    if (chosen.length >= limit) return
    for (let i = from; i < ranked.length && count < checks.length; i++) {
      if (!matches[i].some((value, j) => value && !covered[j])) continue
      const candidate = ranked[i]
      const id = candidate.hit.baseId
      if (chosen.filter(item => item.hit.baseId === id).length >= seats.get(id)!) continue
      if (candidate.hit.contextWindow && candidate.evidenceKeys.every(key =>
        chosen.some(item => item.evidenceKeys.includes(key)))) continue
      const next = covered.map((value, j) => value || matches[i][j])
      const size = next.filter(Boolean).length
      chosen.push(candidate)
      if (size > count) {
        best = [...chosen]
        count = size
      }
      visit(i + 1, next)
      chosen.pop()
    }
  }
  visit(0, checks.map(() => false))
  return (required || preferComplete) && count !== checks.length ? [] : best
}
