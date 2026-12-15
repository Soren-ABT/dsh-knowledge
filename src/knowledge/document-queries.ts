import { Script } from 'node:vm'
import { clampInt } from './bounds.js'
import { composeContextWindow } from './context.js'
import { mimeTypeForFileName } from './parse.js'
import type { Store } from './store.js'
import { snapSliceEnd, snapSliceStart } from './text-safety.js'
import type { ContextWindow, DocumentDetail, DocumentSourceType, KnowledgeChunk } from './types.js'

/** Max characters one deep-read slice returns (Cherry's CONCEPT_READ_MAX_CHARS). */
const CONCEPT_READ_MAX_CHARS = 20_000
/** Characters of context kept on each side of a grep match in its snippet (Cherry's pad). */
const CONCEPT_GREP_SNIPPET_PAD = 60
/** Max characters of any single line grep runs its pattern over. */
const CONCEPT_GREP_MAX_LINE_CHARS = 2000
/**
 * Hard cap for a caller-supplied `rawTextLimit`. The limit exists to bound a
 * document payload; without an upper bound a single request could ask for the
 * whole (arbitrarily large) text, and without a lower bound a negative value
 * slices from the end instead of capping. Clamping lives in the service so
 * every caller (HTTP, tools, tests) shares the same contract.
 */
export const MAX_RAW_TEXT_LIMIT = 5_000_000

// A short line alone cannot bound regexp evaluation time. Use a single
// interruptible call per request. No user input is compiled as JavaScript.
const scanScript = new Script('scan()')

export function safeIndexingErrorMessage(message: string): string {
  // Status polling must remain useful without copying document text or a
  // potentially huge provider payload into the API response.
  const normalized = message.replace(/[\r\n]+/g, ' ')
  return normalized.slice(0, snapSliceEnd(normalized, 300))
}

export function reconstructFromChunks(chunks: KnowledgeChunk[]): string {
  return chunks
    .slice()
    .sort((a, b) => a.index - b.index)
    .map(chunk => chunk.text)
    .join('\n\n')
}

/**
 * Clamp a caller-supplied `rawTextLimit` to `[0, MAX_RAW_TEXT_LIMIT]`.
 * `undefined` and non-finite values mean "no cap" (the caller did not ask for
 * one); anything else is truncated and bounded. Exported for tests.
 */
export function clampRawTextLimit(limit: number | undefined): number | undefined {
  if (limit === undefined || !Number.isFinite(limit)) return undefined
  return Math.min(MAX_RAW_TEXT_LIMIT, Math.max(0, Math.trunc(limit)))
}

/** Read-only document operations. The store is resolved at call time so the
 * host's startup errors and disposal remain the service's responsibility. */
export class DocumentQueries {
  constructor(private readonly requireStore: () => Store) {}

  listChunks(documentId: string, limit?: number, offset?: number, includeEmbeddings = true): KnowledgeChunk[] {
    // Bounded SQL read (LIMIT/OFFSET) on the SQLite-backed store.
    const start = clampInt(offset ?? 0, 0, Number.MAX_SAFE_INTEGER, 0)
    const count = limit === undefined ? undefined : clampInt(limit, 0, Number.MAX_SAFE_INTEGER, 0)
    return this.requireStore().listChunksByDoc(documentId, count, start, includeEmbeddings)
  }

  /** Read a bounded ordered context window around one current chunk anchor. */
  getDocumentContext(
    documentId: string,
    options: {
      anchorChunkId?: string
      anchorIndex?: number
      before?: number
      after?: number
      maxTokens?: number
      focus?: string
      crossHeading?: boolean
    },
  ): {
    id: string
    baseId: string
    title: string
    sourceType: DocumentSourceType
    charCount: number
    chunkCount: number
    contextWindow: ContextWindow
  } {
    const hasChunkId = options.anchorChunkId !== undefined
    const hasIndex = options.anchorIndex !== undefined
    if (hasChunkId === hasIndex) throw new Error('provide exactly one of anchorChunkId or anchorIndex')
    if (options.focus !== undefined && options.focus.length > 500) throw new Error('focus must not exceed 500 characters')
    const store = this.requireStore()
    const doc = store.getDocument(documentId)
    if (doc === undefined) throw new Error(`document not found: ${documentId}`)
    let anchor: KnowledgeChunk | undefined
    if (options.anchorChunkId !== undefined) {
      anchor = store.getChunk(options.anchorChunkId, false)
      if (anchor === undefined) throw new Error('anchor chunk is stale or no longer exists; run knowledge_search again')
    } else {
      const requestedIndex = options.anchorIndex!
      if (!Number.isInteger(requestedIndex) || requestedIndex < 0 || requestedIndex >= doc.chunkCount) {
        throw new Error('anchorIndex is outside this document')
      }
      const index = requestedIndex
      anchor = store.listChunksByIndexRange(documentId, index, index, false)[0]
      if (anchor === undefined) throw new Error('anchorIndex is outside this document')
    }
    if (anchor.docId !== documentId || anchor.baseId !== doc.baseId) {
      throw new Error('anchor chunk does not belong to the requested document')
    }
    const before = clampInt(options.before ?? 2, 0, 10, 2)
    const after = clampInt(options.after ?? 2, 0, 10, 2)
    const maxTokens = clampInt(options.maxTokens ?? 1600, 128, 4096, 1600)
    const chunks = store.listChunksByIndexRange(documentId, anchor.index - before, anchor.index + after, false)
    const contextWindow = composeContextWindow(chunks, anchor, {
      before,
      after,
      maxTokens,
      focus: options.focus,
      crossHeading: options.crossHeading === true,
      documentChunkCount: doc.chunkCount,
    })
    return {
      id: doc.id,
      baseId: doc.baseId,
      title: doc.title,
      sourceType: doc.sourceType,
      charCount: doc.charCount,
      chunkCount: doc.chunkCount,
      contextWindow,
    }
  }

  getDocument(id: string, opts?: { includeChunks?: boolean; rawTextLimit?: number }): DocumentDetail {
    const store = this.requireStore()
    const doc = store.getDocument(id)
    if (doc === undefined) throw new Error(`document not found: ${id}`)
    const rawText = doc.rawText
    const rawTextLimit = clampRawTextLimit(opts?.rawTextLimit)
    const truncated = rawText !== undefined && rawTextLimit !== undefined && rawText.length > rawTextLimit
    return {
      id: doc.id,
      baseId: doc.baseId,
      title: doc.title,
      sourceType: doc.sourceType,
      ...(doc.fileName !== undefined ? { fileName: doc.fileName } : {}),
      ...(doc.url !== undefined ? { url: doc.url } : {}),
      ...(doc.sourcePath !== undefined ? { sourcePath: doc.sourcePath } : {}),
      ...(doc.rawFilePath !== undefined ? { rawFilePath: doc.rawFilePath } : {}),
      ...(doc.syncIntervalMinutes !== undefined ? { syncIntervalMinutes: doc.syncIntervalMinutes } : {}),
      ...(doc.lastDirectorySync !== undefined ? { lastDirectorySync: doc.lastDirectorySync } : {}),
      ...(doc.processing !== undefined ? { processing: doc.processing } : {}),
      ...(doc.embeddingProgress !== undefined ? { embeddingProgress: doc.embeddingProgress } : {}),
      ...(doc.embeddingError !== undefined ? { embeddingError: safeIndexingErrorMessage(doc.embeddingError) } : {}),
      ...(doc.errorCode !== undefined ? { errorCode: doc.errorCode } : {}),
      rawText: truncated ? rawText.slice(0, snapSliceEnd(rawText, rawTextLimit)) : rawText,
      ...(truncated ? { rawTextTruncated: true } : {}),
      charCount: doc.charCount,
      ...(doc.tokenCount !== undefined ? { tokenCount: doc.tokenCount } : {}),
      chunkCount: doc.chunkCount,
      createdAt: doc.createdAt,
      ...(opts?.includeChunks === false ? {} : { chunks: store.listChunksByDoc(id) }),
    }
  }

  /** Original source bytes of a file document (for the download route). */
  async getRawFile(id: string): Promise<{ bytes: Uint8Array; fileName: string; mimeType?: string } | undefined> {
    const store = this.requireStore()
    const doc = store.getDocument(id)
    if (doc === undefined || doc.rawFilePath === undefined) return undefined
    const bytes = await store.raw?.read(doc.rawFilePath)
    if (bytes === null || bytes === undefined) return undefined
    const fileName = doc.fileName ?? doc.title
    return { bytes, fileName, mimeType: mimeTypeForFileName(fileName, doc.mimeType) }
  }

  /** Read one document's source text as a `[charStart, charEnd)` slice (kb_read read mode). */
  readDocumentText(id: string, charStart?: number, charEnd?: number): {
    id: string
    baseId: string
    title: string
    sourceType: DocumentSourceType
    totalChars: number
    charStart: number
    charEnd: number
    content: string
    truncated: boolean
  } {
    const store = this.requireStore()
    const doc = store.getDocument(id)
    if (doc === undefined) throw new Error(`document not found: ${id}`)
    const text = doc.rawText ?? reconstructFromChunks(store.listChunksByDoc(id, undefined, undefined, false))
    const total = text.length
    const rawStart = clampInt(charStart ?? 0, 0, total, 0)
    const start = snapSliceStart(text, rawStart)
    // Where the caller would have ended without the cap (an omitted charEnd
    // reads to the document end) — Cherry's readConcept slice cap.
    const naturalEnd = clampInt(charEnd ?? total, start, total, total)
    const rawEnd = Math.max(start, Math.min(naturalEnd, start + CONCEPT_READ_MAX_CHARS))
    const end = Math.max(start, snapSliceEnd(text, rawEnd))
    return {
      id: doc.id,
      baseId: doc.baseId,
      title: doc.title,
      sourceType: doc.sourceType,
      totalChars: total,
      charStart: start,
      charEnd: end,
      content: text.slice(start, end),
      // "There is more to read" — true both when the 20k cap cut the slice
      // short and when the caller stopped before the document end.
      truncated: end < total,
    }
  }

  /** Grep one document's source text for a regular expression (kb_read grep mode). */
  grepDocument(id: string, pattern: string, maxMatches?: number, ignoreCase = true): {
    id: string
    baseId: string
    title: string
    totalMatches: number
    matches: Array<{ line: number; charStart: number; charEnd: number; snippet: string }>
  } {
    const store = this.requireStore()
    const doc = store.getDocument(id)
    if (doc === undefined) throw new Error(`document not found: ${id}`)
    const text = doc.rawText ?? reconstructFromChunks(store.listChunksByDoc(id, undefined, undefined, false))
    let regex: RegExp
    try {
      regex = new RegExp(pattern, `g${ignoreCase ? 'i' : ''}`)
    } catch (error) {
      throw new Error(`invalid regex: ${error instanceof Error ? error.message : String(error)}`)
    }
    const cap = clampInt(maxMatches ?? 50, 1, 200, 50)
    // Count all matches on the first 2,000 characters per line, even
    // after the response reaches its limit.
    const matches: Array<{ line: number; charStart: number; charEnd: number; snippet: string }> = []
    let totalMatches = 0
    let lineNumber = 0
    let lineStart = 0
    const scan = () => {
      while (lineStart <= text.length) {
        lineNumber += 1
        const newlineIndex = text.indexOf('\n', lineStart)
        const lineEnd = newlineIndex === -1 ? text.length : newlineIndex
        const line = text.slice(lineStart, snapSliceEnd(text, Math.min(lineEnd, lineStart + CONCEPT_GREP_MAX_LINE_CHARS)))
        regex.lastIndex = 0
        for (let match = regex.exec(line); match !== null; match = regex.exec(line)) {
          totalMatches += 1
          const matchLength = match[0].length
          const matchStart = lineStart + match.index
          const matchEnd = matchStart + matchLength
          if (matches.length < cap) {
            const snippetStart = snapSliceStart(text, Math.max(0, matchStart - CONCEPT_GREP_SNIPPET_PAD))
            const snippetEnd = snapSliceEnd(text, Math.min(text.length, matchEnd + CONCEPT_GREP_SNIPPET_PAD))
            matches.push({
              line: lineNumber,
              charStart: matchStart,
              charEnd: matchEnd,
              snippet: `${snippetStart > 0 ? '…' : ''}${text.slice(snippetStart, snippetEnd)}${snippetEnd < text.length ? '…' : ''}`,
            })
          }
          // Zero-width match: advance past the same position so exec() moves on.
          if (matchLength === 0) regex.lastIndex = match.index + 1
        }
        lineStart = lineEnd + 1
      }
    }
    try {
      scanScript.runInNewContext({ scan }, { timeout: 250 })
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === 'ERR_SCRIPT_EXECUTION_TIMEOUT') {
        throw new Error('regular expression timed out; narrow the pattern or read a text slice')
      }
      throw error
    }
    return { id: doc.id, baseId: doc.baseId, title: doc.title, totalMatches, matches }
  }
}
