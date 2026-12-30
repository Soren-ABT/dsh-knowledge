import type { OriginalSourceCitation } from '../knowledge/citations.js'
import { serializeExcerpt } from '../knowledge/context-protocol.js'
import { passageFocus } from '../knowledge/passage-focus.js'
import type { DocumentEvidence } from '../knowledge/processing-types.js'
import { sliceSourceSpans } from '../knowledge/source-spans.js'
import { ensureWellFormed, snapSliceEnd, snapSliceStart } from '../knowledge/text-safety.js'
import type { ContextChunkExcerpt } from '../knowledge/types.js'
import { renderKnowledgeDocumentPage, renderKnowledgeEvidence } from './render.js'
import { configuredCounter } from './token-budget.js'

type Page = Parameters<typeof renderKnowledgeDocumentPage>[0]
type Count = (text: string) => number
const insufficient = 'Insufficient space for cited evidence and metadata. Increase maxTokens.'

function citationTrailer(
  indices: readonly number[],
  citations?: ReadonlyMap<number, Pick<OriginalSourceCitation, 'label' | 'href'>>,
): string {
  if (!citations?.size) return ''
  const rows: string[] = []
  for (const index of indices) {
    const citation = citations.get(index)
    if (citation) rows.push(`[chunk ${index}] [${citation.label}](${citation.href})`)
  }
  return rows.length ? `\n\nCite each passage with its supplied link.\n${rows.join('\n')}` : ''
}

/** Check complete strings, including provenance and continuation. BPE
 * joins are not additive, so only a measured candidate may be returned. */
function fit(count: Count, limit: number, max: number, render: (size: number) => string) {
  let low = 1, high = max, size = 0, text = ''
  while (low <= high) {
    const mid = Math.floor((low + high) / 2)
    const candidate = render(mid)
    if (!candidate) low = mid + 1 // would split the only surrogate pair
    else if (count(candidate) > limit) high = mid - 1
    else {
      size = mid
      text = candidate
      low = mid + 1
    }
  }
  return { size, text }
}

function retry(count: Count, limit: number) {
  return count(insufficient) <= limit ? insufficient : ''
}

export function budgetedDocumentPage(
  value: Page,
  args: {
    documentId: string
    maxTokens?: number
    focus?: string
    citations?: ReadonlyMap<number, Pick<OriginalSourceCitation, 'label' | 'href'>>
  },
): string {
  const append = (rendered: string, indices: readonly number[]) => {
    const trailer = citationTrailer(indices, args.citations)
    return trailer ? ensureWellFormed(rendered + trailer) : rendered
  }
  const window = value.contextWindow
  if (value.readMode !== 'context' || !window) {
    return append(renderKnowledgeDocumentPage(value), value.chunks.map(c => c.index))
  }
  const count = configuredCounter()
  if (!count) {
    return append(renderKnowledgeDocumentPage(value), [...window.before, window.anchor, ...window.after].map(c => c.index))
  }
  const limit = args.maxTokens ?? 1600
  const { before, anchor, after, hasMoreBefore, hasMoreAfter } = window
  if (!anchor.text && (anchor.truncatedStart || anchor.truncatedEnd)) return retry(count, limit)
  const processing = value.processing
  const header = [
    `document ${JSON.stringify(value.title)} around chunk ${anchor.index}`,
    ...(processing ? [
      `[processor=${processing.provider}; completeness=${processing.completeness}; revision=${JSON.stringify(processing.revision)}]`,
      ...processing.warnings.map(w => `[warning ${JSON.stringify(w.code)}: ${JSON.stringify(w.message)}]`),
    ] : []),
  ].join('\n')
  const neighbours = [...before, ...after].sort((a, b) => Math.abs(a.index - anchor.index) - Math.abs(b.index - anchor.index))
  function render(part: ContextChunkExcerpt, n: number) {
    const ordered = [...neighbours.slice(0, n), part].sort((a, b) => a.index - b.index)
    const partial = value.truncated || n < neighbours.length || hasMoreBefore || hasMoreAfter
      || ordered.some(p => p.truncatedStart || p.truncatedEnd)
    // Chunk-local offsets are NOT document-wide charStart values. A paged
    // read of the same chunk recovers both ends of a focus-centred excerpt.
    const first = ordered[0], last = ordered.at(-1)!
    const left = first.index - (first.truncatedStart ? 0 : 1)
    const right = last.index + (last.truncatedEnd ? 0 : 1)
    const next = part.truncatedStart || part.truncatedEnd ? part.index
      : right < value.chunkCount ? right : Math.max(0, left)
    const other = left >= 0 && next !== left ? `; earlier chunkOffset=${left}` : ''
    const more = partial
      ? `[partial context; knowledge_get_document(documentId=${JSON.stringify(args.documentId)}, chunkOffset=${next}, chunkLimit=1)${other}]`
      : processing && processing.completeness !== 'complete' ? '[end of available context]' : '[complete context window]'
    const body = ordered.map(p => `[chunk ${p.index}; UTF-16 ${p.textStart}-${p.textEnd}] ${serializeExcerpt(p, p === part)}`)
    const trailer = citationTrailer(ordered.map(p => p.index), args.citations)
    return ensureWellFormed([header, ...body, more].join('\n\n') + trailer)
  }
  const full = render(anchor, neighbours.length)
  if (count(full) <= limit) return full
  const single = render(anchor, 0)
  if (count(single) <= limit) return fit(count, limit, neighbours.length - 1, n => render(anchor, n)).text || single

  const { text } = anchor
  const focus = args.focus && passageFocus(text, args.focus)
  const centre = focus ? Math.floor((focus.start + focus.end) / 2) : 0
  return fit(count, limit, text.length - 1, length => {
    const offset = Math.max(0, Math.min(text.length - length, centre - Math.floor(length / 2)))
    const start = snapSliceStart(text, offset)
    const end = snapSliceEnd(text, offset + length)
    if (end <= start) return ''
    return render({
      ...anchor, text: text.slice(start, end), textStart: anchor.textStart + start, textEnd: anchor.textStart + end,
      truncatedStart: anchor.truncatedStart || start > 0, truncatedEnd: anchor.truncatedEnd || end < text.length,
      sourceSpans: sliceSourceSpans(anchor.sourceSpans, start, end),
    }, 0)
  }).text || retry(count, limit)
}

export function budgetedEvidence(value: DocumentEvidence, args: {
  pageIndex?: number; blockId?: string; blockOffset?: number; maxTokens?: number; revision?: string
}): string {
  const count = configuredCounter()
  if (!count) return renderKnowledgeEvidence(value, args.pageIndex)
  const limit = args.maxTokens ?? 1600
  const note = (text: string) => count(text) <= limit ? text : retry(count, limit)
  if (args.revision !== undefined && args.revision !== value.processing?.revision) {
    return note('Evidence revision changed. Search again.')
  }
  if (!value.processing) return note('No structured processing metadata. Read the source document instead.')
  if (value.truncated && (!value.next || !value.blocks.length)) return retry(count, limit)
  const rendered = renderKnowledgeEvidence(value, args.pageIndex)
  const full = value.processing.completeness === 'complete' ? rendered
    : rendered.replace(/\[complete evidence selection\]$/u, '[end of available evidence selection]')
  if (count(full) <= limit) return full
  const blocks = value.blocks
  if (!blocks.length) return retry(count, limit)

  // Preserve a contiguous prefix. The first omitted character, not the
  // service's later page cursor, is the only safe point to resume at.
  function prefix(n: number, length = 0) {
    const block = blocks[n]
    const parts = blocks.slice(0, n)
    const end = snapSliceEnd(block.text, length)
    if (length && !end) return ''
    if (end) parts.push({ ...block, text: block.text.slice(0, end), textEnd: block.textStart + end })
    const start = value.next?.blockId === block.id ? value.next.blockOffset - block.text.length
      : args.blockId === block.id ? args.blockOffset ?? 0 : 0
    return renderKnowledgeEvidence({
      ...value, blocks: parts, truncated: true, next: { blockId: block.id, blockOffset: start + end },
    }, args.pageIndex)
  }
  const whole = fit(count, limit, blocks.length - 1, n => prefix(n))
  const partial = fit(count, limit, blocks[whole.size].text.length - 1, length => prefix(whole.size, length))
  return partial.text || whole.text || retry(count, limit)
}
