/** Presentation-only locators. Persist no full passages, embeddings, local paths or service URLs here. */
export type SourceReference = {
  baseId: string
  docId: string
  chunkId: string
  title: string
  index: number
  rank: number
  start: number
  end: number
  /** Start of this entire passage in the emitted DSH text block, when unambiguous. */
  displayStart?: number
  /** UI-only selection in chunk coordinates. Never taken from model-authored URLs. */
  focus?: { start: number; end: number }
  revision?: string
  fingerprint: string
}

/** The two halves can be clipped independently for long contexts. UTF-16 offsets are chunk-relative. */
export interface SourceWindow {
  title: string
  index: number
  before: string
  passage: string
  after: string
  clippedBefore: boolean
  clippedAfter: boolean
  pages: number[]
  hasPdf: boolean
  partial: boolean
}

export const MAX_SOURCE_REFS = 12
export const MAX_SOURCE_CHARS = 8192
export const MAX_SOURCE_TITLE = 96

export type SourceRect = [number, number, number, number]
export type PdfTextLine = { text: string; bounds: SourceRect }
export interface SourceTextRequest {
  from?: number
  before?: number
  query?: string
  occurrence?: number
}
export interface SourceTextSlice {
  text: string
  start: number
  total: number
  highlight?: [number, number]
  occurrence?: number
  matches?: number
  partial: boolean
  reconstructed: boolean
}
export interface SourcePage {
  lines?: PdfTextLine[]
  page: number // zero-based as in DocumentSourceSpan
  count: number
  match: 'text' | 'heading' | 'block' | 'page' | 'none'
  boxes: SourceRect[]
  png: string
}

function validId(value: unknown): value is string {
  return typeof value === 'string' && /^[\w-]{1,160}$/.test(value)
}

export function isSourceReference(x: unknown): x is SourceReference {
  if (!x || typeof x !== 'object' || Array.isArray(x)) return false
  const ref = x as SourceReference
  return validId(ref.baseId) && validId(ref.docId) && validId(ref.chunkId)
    && typeof ref.title === 'string' && ref.title.length <= MAX_SOURCE_TITLE
    && Number.isSafeInteger(ref.index) && ref.index >= 0
    && Number.isSafeInteger(ref.rank) && ref.rank >= 1 && ref.rank <= 1000
    && Number.isSafeInteger(ref.start) && ref.start >= 0
    && Number.isSafeInteger(ref.end) && ref.end > ref.start && ref.end - ref.start <= MAX_SOURCE_CHARS
    && (ref.displayStart === undefined || (Number.isSafeInteger(ref.displayStart) && ref.displayStart >= 0 && ref.displayStart <= 1_048_576))
    && (ref.focus === undefined || (!!ref.focus && Number.isSafeInteger(ref.focus.start) && Number.isSafeInteger(ref.focus.end)
      && ref.focus.start >= ref.start && ref.focus.end <= ref.end && ref.focus.start < ref.focus.end))
    && (ref.revision === undefined || validId(ref.revision))
    && typeof ref.fingerprint === 'string' && /^[a-f0-9]{64}$/.test(ref.fingerprint)
}
