import { chunkText, normalizeSeparator, type ChunkPiece } from './chunk.js'
import { estimateContextTokens } from './context-protocol.js'
import type { DocumentSourceSpan, ParsedBlock, ParsedDocument } from './processing-types.js'
import { snapSliceEnd, snapSliceStart } from './text-safety.js'
import { sliceSourceSpans } from './source-spans.js'

export interface StructuredChunkPiece extends ChunkPiece {
  readonly sourceSpans?: readonly DocumentSourceSpan[]
}

/** Structure-aware, exactly mapped chunks. Ordinary unstructured text keeps its old splitter. */
export function chunkParsedDocument(
  parsed: ParsedDocument,
  revision: string,
  size: number,
  overlap: number,
  options?: { worksheet?: boolean; structured?: boolean; smartChunk?: boolean; separator?: string; tokenLimit?: number },
): StructuredChunkPiece[] {
  if (parsed.blocks.length === 0) return chunkText(parsed.text, size, overlap, options)
  if (!revision) throw new Error('processing revision is required for source mappings')
  const budget = Math.min(
    Number.isFinite(size) ? Math.max(64, Math.trunc(size)) : 800,
    options?.tokenLimit !== undefined && options.tokenLimit > 0 ? Math.max(1, Math.trunc(options.tokenLimit)) : Number.MAX_SAFE_INTEGER,
  )
  const overlapTokens = Number.isFinite(overlap) ? Math.max(0, Math.min(Math.trunc(overlap), Math.floor(budget / 3))) : 0
  const separator = normalizeSeparator(options?.separator ?? '\n\n')
  const splitText = options?.smartChunk === false || separator !== '\n\n'
  const result: StructuredChunkPiece[] = []
  let cursor = 0
  let heading: string | undefined
  let pendingHeading: StructuredChunkPiece | undefined
  const add = (piece: StructuredChunkPiece): void => {
    if (piece.text.trim().length === 0) return
    if (pendingHeading !== undefined) {
      const combined = joinPieces(pendingHeading, piece)
      const pages = new Set(combined.sourceSpans?.map(span => span.pageIndex).filter(page => page !== undefined))
      if (pages.size <= 1 && estimateContextTokens(combined.text) <= budget) {
        result.push(combined)
        pendingHeading = undefined
        return
      }
      result.push(pendingHeading)
      pendingHeading = undefined
    }
    result.push(piece)
  }
  for (const block of parsed.blocks) {
    if (!Number.isSafeInteger(block.textStart) || !Number.isSafeInteger(block.textEnd)
      || block.textStart < cursor || block.textEnd < block.textStart
      || parsed.text.slice(block.textStart, block.textEnd) !== block.text) {
      throw new Error('parsed block ranges are inconsistent with canonical text')
    }
    // Preserve unmapped text too. Whitespace joins need no invented citation.
    if (block.textStart > cursor) {
      const gap = parsed.text.slice(cursor, block.textStart)
      for (const piece of windows({ text: gap, heading }, budget, overlapTokens)) add(piece)
    }
    cursor = block.textEnd
    heading = block.heading ?? heading
    const piece = blockPiece(block, revision, heading)
    if (options?.worksheet) {
      for (const entry of worksheetPieces(piece, budget, overlapTokens)) add(entry)
      continue
    }
    if (splitText && block.type === 'text' && piece.text.includes(separator)) {
      // Slice the canonical block before windowing. Identical passages on
      // the same page must retain different OCR and native PDF offsets.
      let start = 0
      for (const part of piece.text.split(separator)) {
        const end = start + part.length
        if (part.trim()) {
          for (const entry of windows(slicePiece(piece, start, end), budget, overlapTokens)) add(entry)
        }
        start = end + separator.length
      }
      continue
    }
    if (options?.structured !== false && block.type === 'heading') {
      if (pendingHeading !== undefined) result.push(pendingHeading)
      const pieces = windows(piece, budget, 0)
      for (const earlier of pieces.slice(0, -1)) result.push(earlier)
      pendingHeading = pieces.at(-1)
      continue
    }
    const pieces = options?.structured !== false && block.type === 'table'
      ? tablePieces(piece, budget)
      : windows(piece, budget, block.type === 'equation' || block.type === 'image' ? 0 : overlapTokens)
    for (const entry of pieces) add(entry)
  }
  for (const piece of windows({ text: parsed.text.slice(cursor), heading }, budget, overlapTokens)) add(piece)
  if (pendingHeading !== undefined) result.push(pendingHeading)
  return result
}

function blockPiece(block: ParsedBlock, revision: string, heading?: string): StructuredChunkPiece {
  return {
    text: block.text,
    ...(heading !== undefined ? { heading } : {}),
    sourceSpans: block.text.length === 0 ? [] : [{
      revision, blockId: block.id, blockType: block.type,
      chunkStart: 0, chunkEnd: block.text.length,
      blockStart: 0, blockEnd: block.text.length,
      ...(block.pageIndex !== undefined ? { pageIndex: block.pageIndex } : {}),
      ...(block.bbox !== undefined ? { bbox: block.bbox } : {}),
      ...(block.assetIds !== undefined ? { assetIds: block.assetIds } : {}),
    }],
  }
}

function slicePiece(piece: StructuredChunkPiece, start: number, end: number): StructuredChunkPiece {
  // Trim by advancing offsets, not by rematching repeated source strings.
  const raw = piece.text.slice(start, end)
  const lo = start + raw.length - raw.trimStart().length
  const hi = Math.max(lo, end - (raw.length - raw.trimEnd().length))
  return {
    text: piece.text.slice(lo, hi),
    ...(piece.heading !== undefined ? { heading: piece.heading } : {}),
    ...(piece.sourceSpans !== undefined ? { sourceSpans: sliceSourceSpans(piece.sourceSpans, lo, hi) } : {}),
  }
}

function joinPieces(left: StructuredChunkPiece, right: StructuredChunkPiece, separator = '\n\n'): StructuredChunkPiece {
  const shift = left.text.length + separator.length
  return {
    text: `${left.text}${separator}${right.text}`,
    ...(right.heading !== undefined || left.heading !== undefined ? { heading: right.heading ?? left.heading } : {}),
    sourceSpans: [
      ...(left.sourceSpans ?? []),
      ...(right.sourceSpans ?? []).map(span => ({ ...span, chunkStart: span.chunkStart + shift, chunkEnd: span.chunkEnd + shift })),
    ],
  }
}

/** Exact bounded continuation; a giant formula/row cannot bypass the token cap. */
function windows(piece: StructuredChunkPiece, budget: number, overlap: number): StructuredChunkPiece[] {
  if (piece.text.trim().length === 0) return []
  if (estimateContextTokens(piece.text) <= budget) return [slicePiece(piece, 0, piece.text.length)]
  const pieces: StructuredChunkPiece[] = []
  let start = 0
  while (start < piece.text.length) {
    let end = boundedEnd(piece.text, start, budget)
    if (end < piece.text.length) {
      const floor = start + Math.floor((end - start) * 0.7)
      for (let i = end - 1; i >= floor; i -= 1) {
        if (/[\n。！？.!?;]/.test(piece.text[i])) { end = i + 1; break }
      }
    }
    const part = slicePiece(piece, start, end)
    if (part.text.length > 0) pieces.push(part)
    if (end >= piece.text.length) break
    start = snapSliceStart(piece.text, overlapStart(piece.text, start, end, overlap))
  }
  return pieces
}

function overlapStart(text: string, start: number, end: number, overlap: number): number {
  // Four UTF-16 units per token is the widest possible suffix. For
  // mixed scripts find the earliest suffix within budget by bisection.
  let low = Math.max(start + 1, end - overlap * 4)
  let high = end
  if (low < end && estimateContextTokens(text.slice(low, end)) > overlap) {
    while (low < high) {
      const mid = Math.floor((low + high) / 2)
      if (estimateContextTokens(text.slice(mid, end)) <= overlap) high = mid
      else low = mid + 1
    }
  }
  return low
}

function boundedEnd(text: string, start: number, budget: number): number {
  let low = start + 1
  let high = Math.min(text.length, start + budget * 4)
  let best = low
  while (low <= high) {
    const mid = Math.floor((low + high) / 2)
    if (estimateContextTokens(text.slice(start, mid)) <= budget) { best = mid; low = mid + 1 }
    else high = mid - 1
  }
  return snapSliceEnd(text, best)
}

// Worksheet whitespace encodes physical coordinates. Preserve the original
// tabs and blank rows, use complete rows for overlap and split a single
// oversized row only when required by the token limit.
function worksheetPieces(piece: StructuredChunkPiece, budget: number, overlap: number): StructuredChunkPiece[] {
  const result: StructuredChunkPiece[] = []
  const { text } = piece
  let start = 0, previousEnd = 0
  while (start < text.length) {
    const limit = boundedEnd(text, start, budget)
    const line = limit < text.length ? text.slice(start, limit).lastIndexOf('\n') + 1 : 0
    const end = line ? start + line : limit
    // The next row doesn't fit alongside the overlap. Retry without it.
    if (end <= previousEnd) { start = previousEnd; continue }
    const body = text.slice(start, end)
    if (body.trim()) result.push({ text: body, sourceSpans: sliceSourceSpans(piece.sourceSpans ?? [], start, end) })
    if (end === text.length) break
    const low = overlapStart(text, start, end, overlap)
    start = line && low < end ? text.indexOf('\n', low - 1) + 1 : end
    previousEnd = end
  }
  return result
}

function tablePieces(piece: StructuredChunkPiece, budget: number): StructuredChunkPiece[] {
  if (estimateContextTokens(piece.text) <= budget) return [piece]
  if (/<table\b/i.test(piece.text)) return htmlTablePieces(piece, budget)
  const lines = [...piece.text.matchAll(/[^\n]+(?:\n|$)|\n/g)].map(match => ({ start: match.index, end: match.index + match[0].length, text: match[0] }))
  const separator = lines.findIndex(line => /^\s*\|?\s*:?-{3,}:?\s*(?:\|\s*:?-{3,}:?\s*)+\|?\s*$/.test(line.text.trim()))
  if (separator !== 1 || lines.length < 3) return windows(piece, budget, 0)
  const header = slicePiece(piece, 0, lines[1].end)
  const headerCost = estimateContextTokens(header.text + '\n')
  // Oversized headers cannot be repeated truthfully under the budget. Retain
  // all their source bytes as bounded pieces rather than silently truncate.
  if (headerCost >= budget / 2) return windows(piece, budget, 0)
  const result: StructuredChunkPiece[] = []
  let current = header
  let hasRow = false
  const flush = (): void => { if (hasRow) result.push(current); current = header; hasRow = false }
  for (const line of lines.slice(2)) {
    if (line.text.trim().length === 0) continue
    const row = slicePiece(piece, line.start, line.end)
    const combined = joinPieces(current, row, '\n')
    if (estimateContextTokens(combined.text) <= budget) { current = combined; hasRow = true; continue }
    flush()
    for (const segment of windows(row, Math.max(1, budget - headerCost), 0)) {
      const candidate = joinPieces(current, segment, '\n')
      if (hasRow && estimateContextTokens(candidate.text) > budget) flush()
      current = joinPieces(current, segment, '\n')
      hasRow = true
    }
  }
  flush()
  return result
}

/** Keep HTML table rows/header as exact slices, not a lossy HTML-to-text guess. */
function htmlTablePieces(piece: StructuredChunkPiece, budget: number): StructuredChunkPiece[] {
  const rows = [...piece.text.matchAll(/<tr\b[^>]*>[\s\S]*?<\/tr\s*>/gi)]
  if (rows.length < 2) return windows(piece, budget, 0)
  let headerRows = 0
  while (headerRows < rows.length && /<th\b/i.test(rows[headerRows][0])) headerRows += 1
  if (headerRows === 0 || headerRows === rows.length) return windows(piece, budget, 0)
  // A row range includes any intervening wrapper/spacing so no source content
  // disappears when the table uses thead/tbody or a trailing caption.
  const header = slicePiece(piece, 0, rows[headerRows].index)
  const tailStart = rows.at(-1)!.index + rows.at(-1)![0].length
  const tail = slicePiece(piece, tailStart, piece.text.length)
  const envelope = estimateContextTokens(header.text + tail.text + '\n\n')
  if (envelope >= budget / 2) return windows(piece, budget, 0)
  const result: StructuredChunkPiece[] = []
  let body: StructuredChunkPiece | undefined
  const wrap = (body: StructuredChunkPiece): StructuredChunkPiece => joinPieces(joinPieces(header, body, ''), tail, '')
  const flush = (): void => { if (body !== undefined) result.push(wrap(body)); body = undefined }
  for (let i = headerRows; i < rows.length; i += 1) {
    const row = slicePiece(piece, rows[i].index, i + 1 < rows.length ? rows[i + 1].index : tailStart)
    for (const segment of windows(row, budget - envelope, 0)) {
      const candidate = body === undefined ? segment : joinPieces(body, segment, '')
      if (body !== undefined && estimateContextTokens(wrap(candidate).text) > budget) flush()
      body = body === undefined ? segment : joinPieces(body, segment, '')
    }
  }
  flush()
  return result
}
