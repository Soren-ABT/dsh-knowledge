import { createHash } from 'node:crypto'
import { fork, type ForkOptions } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { ConflictError, NotFoundError } from './service-errors.js'
import { passageFingerprint } from './source-digest.js'
import { isSourceReference, type SourcePage, type SourceRect, type SourceReference, type SourceWindow } from './source-reference.js'
import { sliceSourceSpans } from './source-spans.js'
import type { Store } from './store.js'
import { snapSliceEnd, snapSliceStart } from './text-safety.js'

const CONTEXT = 320
const PDF_BYTES = 24 * 1024 * 1024
const unavailable = () => new NotFoundError('This source is no longer available.')
const changed = () => new ConflictError('The source has changed. Search again to view the current version.')
export class PreviewError extends Error {
  constructor(readonly code: 'preview_limit' | 'preview_busy' | 'preview_unavailable') { super(code) }
}

/** Neither browser text nor a model-authored link can select an arbitrary file or change the range. */
export function resolveSource(store: Store, ref: SourceReference, inScope: (baseId: string) => boolean) {
  if (!isSourceReference(ref) || !inScope(ref.baseId)) throw unavailable()
  const doc = store.getDocument(ref.docId)
  if (!doc || doc.id !== ref.docId || doc.baseId !== ref.baseId) throw unavailable()
  const chunk = store.getChunk(ref.chunkId, false)
  if (!chunk || chunk.id !== ref.chunkId || chunk.docId !== ref.docId || chunk.baseId !== ref.baseId
    || chunk.index !== ref.index || ref.revision !== doc.processing?.revision
    || (chunk.processingRevision ?? chunk.sourceSpans?.[0]?.revision) !== ref.revision
    || chunk.sourceSpans?.some(span => span.revision !== ref.revision)
    || ref.end > chunk.text.length || snapSliceStart(chunk.text, ref.start) !== ref.start
    || snapSliceEnd(chunk.text, ref.end) !== ref.end) throw changed()

  if (passageFingerprint(ref, chunk.text.slice(ref.start, ref.end)) !== ref.fingerprint) throw changed()
  const { start, end } = ref.focus ?? ref
  if (snapSliceStart(chunk.text, start) !== start || snapSliceEnd(chunk.text, end) !== end) throw changed()
  const passage = chunk.text.slice(start, end)
  const lo = snapSliceStart(chunk.text, Math.max(0, start - CONTEXT))
  const hi = snapSliceEnd(chunk.text, Math.min(chunk.text.length, end + CONTEXT))
  const spans = sliceSourceSpans(chunk.sourceSpans, start, end)
  const pages = [...new Set(spans.flatMap(s => s.pageIndex === undefined ? [] : [s.pageIndex]))].slice(0, 64)
  const sourceHash = doc.processing?.sourceHash
  const hasPdf = !!(store.raw?.readLimited && ref.revision && sourceHash && /^[a-f0-9]{64}$/.test(sourceHash)
    && doc.rawFilePath && doc.sourceType === 'file'
    && (doc.mimeType === 'application/pdf' || /\.pdf$/i.test(doc.fileName ?? doc.rawFilePath)))
  const window: SourceWindow = {
    title: doc.title, index: chunk.index, passage, pages, hasPdf,
    before: chunk.text.slice(lo, start), after: chunk.text.slice(end, hi),
    clippedBefore: lo > 0, clippedAfter: hi < chunk.text.length,
    partial: doc.processing?.completeness === 'partial',
  }
  // A PDF converter can decorate a standalone title with Markdown. Do not apply
  // that interpretation to a focused quote, an OCR block, or a cut-off range.
  const mayBeHeading = !ref.focus && doc.processing?.provider === 'builtin' && pages.length === 0
    && (start === 0 || chunk.text[start - 1] === '\n')
    && (end === chunk.text.length || chunk.text[end] === '\n')
    && /^## [^#\s][^\r\n]{11,319}$/u.test(passage)
  return { window, spans, sourceHash, rawPath: doc.rawFilePath, raw: store.raw, mayBeHeading, doc, chunk }
}

type Source = ReturnType<typeof resolveSource>
type PageResult = Omit<SourcePage, 'png'> & { png: Uint8Array }

async function raster(bytes: Uint8Array, source: Source, page: number | undefined, signal: AbortSignal): Promise<SourcePage> {
  signal.throwIfAborted()
  const { pages, passage } = source.window
  const at = page ?? pages[0]
  const blocks = source.spans.flatMap(({ bbox, pageIndex }): SourceRect[] => {
    if (!bbox || pageIndex !== at || bbox.coordinateSpace !== 'normalized') return []
    const { x0, x1, y0, y1 } = bbox
    if (!(x0 >= 0 && x1 <= 1 && y0 >= 0 && y1 <= 1 && x1 > x0 && y1 > y0)) return []
    return [[x0, y0, x1, y1]]
  }).slice(0, 64)
  // Keep native/WASM failures outside the host. On Node 24 for Windows even
  // terminating a worker thread during WASM teardown can end the host.
  const options: ForkOptions & { windowsHide: boolean } = {
    stdio: ['ignore', 'ignore', 'ignore', 'ipc'], serialization: 'advanced',
    windowsHide: true, execArgv: [], env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
  }
  const child = fork(fileURLToPath(new URL('./source-page-worker.mjs', import.meta.url)), [], options)
  const abort = () => { child.kill('SIGKILL') }
  signal.addEventListener('abort', abort, { once: true })
  try {
    const result = await new Promise<PageResult>((resolve, reject) => {
      let result: PageResult | undefined
      child.once('error', reject)
      child.once('message', (r?: PageResult) => { result = r })
      child.once('exit', code => {
        if (code === 0 && result?.png && !signal.aborted) resolve(result)
        else reject(new PreviewError('preview_unavailable'))
      })
      child.send({ bytes, page, pages, passage, blocks, mayBeHeading: source.mayBeHeading }, error => { if (error) reject(error) })
    })
    return { ...result, png: Buffer.from(result.png).toString('base64') }
  } finally {
    signal.removeEventListener('abort', abort)
    if (child.exitCode === null && child.signalCode === null && !child.killed) abort()
  }
}

/** On-demand only. One render per service, no shared cache of pages or document bytes. */
export class SourcePreview {
  private busy = false

  async page(resolve: () => Source, page: number | undefined, parent: AbortSignal): Promise<SourcePage> {
    const signal = AbortSignal.any([parent, AbortSignal.timeout(12_000)])
    signal.throwIfAborted()
    const source = resolve()
    if (!source.window.hasPdf || !source.rawPath || !source.raw?.readLimited) throw unavailable()
    if (this.busy) throw new PreviewError('preview_busy')
    this.busy = true
    try {
      const bytes = await source.raw.readLimited(source.rawPath, PDF_BYTES, signal)
      signal.throwIfAborted()
      if (bytes === 'too-large') throw new PreviewError('preview_limit')
      if (!bytes) throw unavailable()
      if (createHash('sha256').update(bytes).digest('hex') !== source.sourceHash) throw changed()
      if (Buffer.from(bytes.subarray(0, 5)).toString('ascii') !== '%PDF-') throw new PreviewError('preview_unavailable')
      const result = await raster(bytes, source, page, signal)
      signal.throwIfAborted()
      const now = resolve()
      if (!now.window.hasPdf || now.sourceHash !== source.sourceHash || now.rawPath !== source.rawPath) throw changed()
      return result
    } catch (error) {
      if (error instanceof ConflictError || error instanceof NotFoundError || error instanceof PreviewError) throw error
      // Never echo host filesystem paths or parser diagnostics in the conversation.
      throw new PreviewError('preview_unavailable')
    } finally {
      this.busy = false
    }
  }
}
