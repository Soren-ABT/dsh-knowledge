import { createHash } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { resolveSource, SourcePreview } from '../src/knowledge/source-reader.js'
import { sourceTextSlice } from '../src/knowledge/source-text.js'
import { passageFingerprint } from '../src/knowledge/source-digest.js'
import { isSourceReference } from '../src/knowledge/source-reference.js'
import { ConflictError, NotFoundError } from '../src/knowledge/service-errors.js'
import { RawFileStorage, type Store } from '../src/knowledge/store.js'
import type { KnowledgeChunk, KnowledgeDocument } from '../src/knowledge/types.js'

const passage = 'The intake pressure limit is 87 kPa.'
function pdf(first = 'Operation and maintenance', second = passage) {
  const objects = ['<< /Type /Catalog /Pages 2 0 R >>', '<< /Type /Pages /Kids [4 0 R 6 0 R] /Count 2 >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>']
  for (const line of [first, second]) {
    const stream = 'BT /F1 18 Tf 54 682 Td (' + line + ') Tj ET'
    objects.push('<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents ' + (objects.length + 2)
      + ' 0 R /Resources << /Font << /F1 3 0 R >> >> >>')
    objects.push('<< /Length ' + stream.length + ' >>\nstream\n' + stream + '\nendstream')
  }
  let file = '%PDF-1.4\n', xref = 'xref\n0 ' + (objects.length + 1) + '\n0000000000 65535 f \n'
  for (const [i, object] of objects.entries()) {
    xref += String(file.length).padStart(10, '0') + ' 00000 n \n'
    file += (i + 1) + ' 0 obj\n' + object + '\nendobj\n'
  }
  return Buffer.from(file + xref + 'trailer\n<< /Size ' + (objects.length + 1) + ' /Root 1 0 R >>\nstartxref\n' + file.length + '\n%%EOF\n', 'ascii')
}

function fixture(bytes = pdf()) {
  const before = '📝' + 'a'.repeat(319)
  const after = 'b'.repeat(319) + '🎉'
  const text = before + passage + after
  const ids = { docId: 'doc', baseId: 'base', chunkId: 'chunk', index: 7, title: 'Old', rank: 1, revision: 'v1',
    start: before.length, end: before.length + passage.length }
  const ref = { ...ids, fingerprint: passageFingerprint(ids, passage) }
  const doc: KnowledgeDocument = {
    id: ids.docId, baseId: ids.baseId, title: 'New', sourceType: 'file', charCount: text.length, createdAt: 0,
    rawFilePath: 'base/copy.pdf', mimeType: 'application/pdf', chunkCount: 8,
    processing: { revision: 'v1', sourceHash: createHash('sha256').update(bytes).digest('hex'), artifactId: 'a',
      provider: 'builtin', optionsFingerprint: 'options', parsedAt: 0, completeness: 'partial', warnings: [] },
  }
  const chunk: KnowledgeChunk = { id: 'chunk', docId: 'doc', baseId: 'base', index: 7, text, processingRevision: 'v1' }
  const readLimited = vi.fn(async (): Promise<Uint8Array | 'too-large' | null> => Uint8Array.from(bytes))
  const getChunk = vi.fn(() => chunk)
  const state = { available: true }
  const store = { getDocument: vi.fn(() => doc), getChunk, raw: { readLimited } } as unknown as Store
  const source = () => resolveSource(store, ref, id => id === 'base' && state.available)
  return { source, ref, store, doc, chunk, readLimited, getChunk, state, signal: new AbortController().signal, preview: new SourcePreview() }
}

function titlePreview(bytes: ReturnType<typeof pdf>, indexed = '## ' + passage) {
  const { store, ref, chunk, getChunk, preview, signal } = fixture(bytes)
  const heading = { ...ref, start: 0, end: indexed.length }
  heading.fingerprint = passageFingerprint(heading, indexed)
  getChunk.mockReturnValue({ ...chunk, text: indexed })
  return (page?: number, focused = false) => preview.page(() => resolveSource(store, focused
    ? { ...heading, focus: { start: 0, end: heading.end } } : heading, () => true), page, signal)
}

describe('continuous document reading', () => {
  it('starts at the excerpt and walks both ways without skipping or splitting characters', () => {
    const { source, ref, doc, store, chunk } = fixture()
    const rawText = 'x' + '📄'.repeat(20_000) + chunk.text + '\n\n' + 'other 📚\n\n'.repeat(5_000)
    const { window } = source()
    const read = (args: {from?: number; before?: number}) =>
      sourceTextSlice(store, { ...doc, rawText }, chunk, ref, window, args)
    const middle = read({})
    expect(middle.start).toBeGreaterThan(0)
    expect(middle.text.slice(...middle.highlight!)).toBe(passage)
    expect(sourceTextSlice(store, { ...doc, rawText }, chunk, ref, window, { query: 'absent' }).highlight).toBeUndefined()
    expect(middle.partial).toBe(true)
    const parts = [middle]
    while (parts[0].start > 0) {
      const before = parts[0].start
      const prev = read({ before })
      expect(prev.start).toBeLessThan(before)
      expect(prev.start + prev.text.length).toBe(before)
      parts.unshift(prev)
    }
    for (let from = middle.start + middle.text.length; from < rawText.length;) {
      const next = read({ from })
      expect(next.start).toBe(from)
      expect(next.text.length).toBeGreaterThan(0)
      parts.push(next)
      from += next.text.length
    }
    expect(parts.every(row => row.text.length <= 16384 && !/^[\udc00-\udfff]|[\ud800-\udbff]$/u.test(row.text))).toBe(true)
    expect(parts.map(row => row.text).join('')).toBe(rawText)
  })
  it('does not guess between duplicate passages, and finds literal matches across windows in both directions', () => {
    const { source, ref, doc, store, chunk } = fixture()
    const rawText = chunk.text + 'Aa.*' + '-'.repeat(30_000) + 'aa.*' + chunk.text
    const read = (query?: string, occurrence?: number) =>
      sourceTextSlice(store, { ...doc, rawText }, chunk, ref, source().window, { query, occurrence })
    expect(read().highlight).toBeUndefined()
    expect(read('aa.*', 0)).toMatchObject({ matches: 2, occurrence: 0 })
    const last = read('AA.*', -1)
    expect(last.start).toBeGreaterThan(0)
    expect(last.text.slice(...last.highlight!)).toBe('aa.*')
    expect(read('aa.*', 2)).toEqual(read('aa.*', 0))
    expect(read('none')).toMatchObject({ matches: 0 })
  })
  it('labels a reconstruction and refuses chunks from a different revision', () => {
    const { source, store, doc, chunk, ref } = fixture()
    const prior = { ...chunk, index: 1, id: 'earlier', text: 'first' }
    store.listChunksByDoc = vi.fn(() => [chunk, prior])
    const read = () => sourceTextSlice(store, doc, chunk, ref, source().window, {})
    expect(read()).toMatchObject({ reconstructed: true, text: 'first\n\n' + chunk.text })
    expect(store.listChunksByDoc).toHaveBeenCalledWith(doc.id, undefined, undefined, false)
    prior.processingRevision = 'old'
    expect(read).toThrow(ConflictError)
  })
})

describe('standalone headings from a text PDF', () => {
  it('identifies the full line without pretending a Markdown prefix was printed', async () => {
    const page = titlePreview(pdf())
    const result = await page()
    expect(result).toMatchObject({ page: 1, match: 'heading' })
    expect(result.boxes).toHaveLength(1)
    expect(await page(0)).toMatchObject({ page: 0, match: 'none', boxes: [] })
    expect(await page(1)).toMatchObject({ page: 1, match: 'heading' })
  }, 20_000)
  it('retains literal markers and leaves an explicitly focused quote alone', async () => {
    expect(await titlePreview(pdf(passage, '## ' + passage))()).toMatchObject({ page: 1, match: 'text' })
    expect(await titlePreview(pdf())(undefined, true)).toMatchObject({ page: 0, match: 'none', boxes: [] })
  }, 20_000)
  it('refuses duplicate, embedded, changed and improperly prefixed lines', async () => {
    for (const page of [titlePreview(pdf(passage)), titlePreview(pdf('Old: ' + passage)),
      titlePreview(pdf(undefined, 'Not ' + passage)), titlePreview(pdf(undefined, passage.replace('87', '97'))),
      titlePreview(pdf(), '### ' + passage)]) {
      expect(await page()).toMatchObject({ page: 0, match: 'none', boxes: [] })
    }
  }, 30_000)
})

describe('retrieved passages stay bound to live, authorized chunks', () => {
  it('checks the entire returned passage before focusing the exact quote inside it', () => {
    const { store, ref, chunk, getChunk } = fixture()
    const focus = { start: ref.start + passage.indexOf('87'), end: ref.end - 1 }
    const view = resolveSource(store, { ...ref, focus }, () => true).window
    expect(view.passage).toBe('87 kPa')
    expect(view.before.endsWith('pressure limit is ')).toBe(true)
    expect(view.after.startsWith('.')).toBe(true)
    for (const bounds of [{ start: ref.start - 1 }, { end: ref.end + 1 }, { start: 1.1 }, { start: focus.end }]) {
      expect(isSourceReference({ ...ref, focus: { ...focus, ...bounds } })).toBe(false)
    }
    getChunk.mockReturnValueOnce({ ...chunk, text: chunk.text.replace('limit', 'LIMIT') })
    expect(() => resolveSource(store, { ...ref, focus }, () => true)).toThrow(ConflictError)
  })
  it('does not trust a historical title or split surrogate pairs or read the file on an excerpt click', () => {
    const { source, readLimited, getChunk } = fixture()
    const window = source().window
    expect(window).toEqual({ title: 'New', passage, before: 'a'.repeat(319), after: 'b'.repeat(319),
      index: 7, clippedBefore: true, clippedAfter: true, pages: [], hasPdf: true, partial: true })
    expect(getChunk).toHaveBeenCalledWith('chunk', false)
    expect(readLimited).not.toHaveBeenCalled()
    expect(JSON.stringify(window)).not.toContain('copy.pdf')
  })

  it('refuses inactive scopes, moved chunks, different revisions and changed UTF-16 ranges', () => {
    const { source, store, ref, getChunk, state, chunk } = fixture()
    state.available = false
    expect(source).toThrow(NotFoundError)
    expect(getChunk).not.toHaveBeenCalled()
    state.available = true
    for (const diff of [{ start: ref.start + 1 }, { end: ref.end + 2 }, { revision: undefined }, { index: 0 },
      { chunkId: 'other' }, { fingerprint: '0'.repeat(64) }]) {
      expect(() => resolveSource(store, { ...ref, ...diff }, () => true)).toThrow(ConflictError)
    }
    for (const diff of [{ processingRevision: 'v2' }, { docId: 'other' }, { baseId: 'other' },
      { text: chunk.text.replace('87', '32') }]) {
      getChunk.mockReturnValueOnce({ ...chunk, ...diff })
      expect(source).toThrow(ConflictError)
    }
    for (const diff of [{ start: -1 }, { end: 99_999 }, { end: 2.3 }, { title: 'x'.repeat(97) },
      { docId: '../a' }, { revision: 3 }, { rank: NaN }]) expect(isSourceReference({ ...ref, ...diff })).toBe(false)
  })

  it('only attributes pages from overlapping spans of the same revision', () => {
    const { source, getChunk, chunk, ref } = fixture()
    const span = { blockId: 'p', revision: 'v1', blockStart: 0, blockEnd: 4, blockType: 'text' as const }
    const spans = [{ ...span, chunkStart: 0, chunkEnd: 4, pageIndex: 1 },
      { ...span, chunkStart: ref.start, chunkEnd: ref.start + 4, pageIndex: 4 }]
    getChunk.mockReturnValueOnce({ ...chunk, sourceSpans: spans })
    expect(source().window.pages).toEqual([4])
    getChunk.mockReturnValueOnce({ ...chunk, sourceSpans: [{ ...spans[0], revision: 'other' }] })
    expect(source).toThrow(ConflictError)
  })

  it('does not claim an original for an old document without a verifiable digest', async () => {
    const { source, doc, store, preview, signal, readLimited } = fixture()
    vi.mocked(store.getDocument).mockReturnValue({ ...doc, processing: { ...doc.processing!, sourceHash: '' } })
    expect(source().window.hasPdf).toBe(false)
    await expect(preview.page(source, 0, signal)).rejects.toThrow(NotFoundError)
    expect(readLimited).not.toHaveBeenCalled()
  })

  it('reads bounded files without reopening the path or altering existing raw reads', async () => {
    const root = await mkdtemp(join(tmpdir(), 'knowledge-preview-'))
    const raw = new RawFileStorage(root)
    try {
      const path = await raw.write('base', 'doc', '.pdf', pdf())
      const signal = new AbortController().signal
      expect(await raw.readLimited(path, 4, signal)).toBe('too-large')
      expect(Buffer.from((await raw.readLimited(path, pdf().length, signal)) as Uint8Array)).toEqual(pdf())
      expect(await raw.readLimited('base/gone.pdf', 4, signal)).toBeNull()
      await expect(raw.readLimited(path, 4, AbortSignal.abort())).rejects.toBeTruthy()
      expect(await raw.read(path)).toEqual(pdf())
    } finally { await rm(root, { force: true, recursive: true }) }
  })

  it('locates a unique passage without page metadata and rechecks equal-length replacement bytes on every click', async () => {
    const { source, preview, signal, readLimited } = fixture()
    const page = await preview.page(source, undefined, signal)
    expect(page).toMatchObject({ count: 2, page: 1, match: 'text' })
    expect(page.png.startsWith('iVBORw0KGgo')).toBe(true)
    expect(page.boxes).toHaveLength(1)
    expect(page.lines?.map(line => line.text)).toEqual([passage])
    expect(page.lines?.[0].bounds.every(n => n >= 0 && n <= 1)).toBe(true)
    expect(page.boxes.flat().every(x => x >= 0 && x <= 1)).toBe(true)
    const replaced = pdf(undefined, passage.replace('87', '32'))
    expect(replaced.length).toBe(pdf().length)
    readLimited.mockResolvedValueOnce(replaced)
    await expect(preview.page(source, 1, signal)).rejects.toThrow(ConflictError)
    expect(await preview.page(source, 0, signal)).toMatchObject({ page: 0, match: 'none', boxes: [] })
  }, 20_000)

  it('prefers the exact matching page among multiple recorded spans and respects manual navigation', async () => {
    const { source, preview, signal, getChunk, chunk, ref } = fixture()
    getChunk.mockReturnValue({ ...chunk, sourceSpans: [0, 1].map(pageIndex => ({
      revision: 'v1', blockId: 'p' + pageIndex, blockType: 'text' as const, pageIndex,
      chunkStart: pageIndex ? ref.start + 4 : ref.start, chunkEnd: pageIndex ? ref.end : ref.start + 4,
      blockStart: 0, blockEnd: pageIndex ? passage.length - 4 : 4,
    })) })
    expect(await preview.page(source, undefined, signal)).toMatchObject({ page: 1, match: 'text' })
    expect(await preview.page(source, 0, signal)).toMatchObject({ page: 0, match: 'page' })
  }, 20_000)

  it('keeps duplicate sentences ambiguous and labels a stored block separately', async () => {
    const { source, preview, signal, getChunk, chunk, ref } = fixture(pdf(passage))
    expect(await preview.page(source, undefined, signal)).toMatchObject({ page: 0, match: 'none', boxes: [] })
    const scanned = fixture(pdf('Image page one', 'Image page two'))
    scanned.getChunk.mockReturnValue({ ...chunk, sourceSpans: [{
      revision: 'v1', blockId: 'b', blockType: 'text', chunkStart: ref.start, chunkEnd: ref.end,
      blockStart: 0, blockEnd: passage.length, pageIndex: 1,
      bbox: { coordinateSpace: 'normalized', x0: .2, y0: .3, x1: .9, y1: .5 },
    }] })
    expect(await scanned.preview.page(scanned.source, undefined, signal)).toMatchObject({
      page: 1, match: 'block', boxes: [[.2, .3, .9, .5]],
    })
    expect(getChunk).toHaveBeenCalledTimes(2)
  }, 20_000)

  it('limits concurrent work, handles cancellation, and rechecks live scope after a read', async () => {
    const { source, preview, signal, readLimited, state } = fixture()
    await expect(preview.page(source, 0, AbortSignal.abort())).rejects.toBeTruthy()
    readLimited.mockResolvedValueOnce('too-large')
    await expect(preview.page(source, 0, signal)).rejects.toMatchObject({ code: 'preview_limit' })
    readLimited.mockRejectedValueOnce(new Error('private path'))
    await expect(preview.page(source, 0, signal)).rejects.toMatchObject({ message: 'preview_unavailable' })
    const first = preview.page(source, 0, signal)
    await expect(preview.page(source, 0, signal)).rejects.toMatchObject({ code: 'preview_busy' })
    state.available = false
    await expect(first).rejects.toThrow(NotFoundError)
  }, 20_000)
})
