import { afterEach, describe, expect, it } from 'vitest'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { ArtifactRepository } from '../src/knowledge/artifacts.js'
import { parsedTextDocument } from '../src/knowledge/parsed-document.js'
import { chunkParsedDocument } from '../src/knowledge/structured-chunk.js'
import { ProcessingQueue } from '../src/knowledge/processing-queue.js'
import { composeDocumentEvidence } from '../src/knowledge/evidence.js'
import { createPageToken, pageMarker } from '../src/knowledge/page-markers.js'
import type { KnowledgeDocument } from '../src/knowledge/types.js'

const dirs: string[] = []
afterEach(async () => { for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true }) })
const output = () => parsedTextDocument('hello evidence', new TextEncoder().encode('source'), 'builtin', 'options')

describe('processing lifecycle', () => {
  it('stores immutable revisions and rejects cross-document access and tampering', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-artifacts-')); dirs.push(root)
    const repository = new ArtifactRepository(root)
    const one = await repository.save('base', 'document', output())
    const two = await repository.save('base', 'document', output())
    expect(one.revision).not.toBe(two.revision)
    expect((await repository.load('base', 'document', one)).text).toBe('hello evidence')
    await expect(repository.load('base', 'other', one)).rejects.toThrow('belong')
    const path = join(root, one.artifactId, 'document.json')
    await writeFile(path, (await readFile(path, 'utf8')).replace('hello evidence', 'wrong evidence'))
    await expect(repository.load('base', 'document', one)).rejects.toThrow('checksum')
    expect((await repository.load('base', 'document', two)).text).toBe('hello evidence')
  })

  it('deletion waits for pending writes and rejects late resurrection', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-artifacts-')); dirs.push(root)
    const repository = new ArtifactRepository(root)
    await repository.withWriter('base', 'document', async () => {
      const save = repository.save('base', 'document', output())
      await repository.deleteDocument('base', 'document')
      const info = await save
      await expect(repository.load('base', 'document', info)).rejects.toThrow()
      await expect(repository.save('base', 'document', output())).rejects.toThrow('deleted')
    })
    await expect(repository.save('../outside', 'document', output())).rejects.toThrow('identity')
  })

  it('retires a whole base of late producers without retaining historical IDs', async () => {
    const repo = new ArtifactRepository()
    await repo.withWriter('base', 'doc', async () => {
      await repo.deleteBase('base')
      await expect(repo.save('base', 'doc', output())).rejects.toThrow('deleted')
    })
    for (let n = 0; n < 500; n++) await repo.deleteDocument('other', 'doc-' + n)
    const state = repo as unknown as { producers: Map<string, unknown>; deleting: Map<string, unknown> }
    expect([state.producers.size, state.deleting.size]).toEqual([0, 0])
  })

  it('bounds waiting work, independently cancels a waiter, and releases capacity after failure', async () => {
    const queue = new ProcessingQueue(1, 1)
    const signal = new AbortController().signal
    let finish!: () => void
    const active = queue.run(() => new Promise<void>(resolve => { finish = resolve }), signal)
    const canceled = new AbortController()
    let ran = false
    const waiting = queue.run(async () => { ran = true }, canceled.signal)
    await expect(queue.run(async () => 3, signal)).rejects.toMatchObject({ code: 'busy' })
    canceled.abort()
    await expect(waiting).rejects.toMatchObject({ name: 'AbortError' })
    finish(); await active
    expect(ran).toBe(false)
    await expect(queue.run(async () => { throw new Error('failed task') }, signal)).rejects.toThrow('failed task')
    expect(await queue.run(async () => 7, signal)).toBe(7)
  })

  it('turns OCR page markers into page-mapped blocks and strips them from text', () => {
    const token = createPageToken()
    const marked = `${pageMarker(1, token)}\nFirst scanned page.\n\n${pageMarker(2, token)}\nSecond scanned page.`
    const parsed = parsedTextDocument(marked, new Uint8Array([1]), 'builtin', 'options').document
    expect(parsed.text).toBe('First scanned page.\n\nSecond scanned page.')
    expect(parsed.text).not.toContain('<!-- page')
    expect(parsed.blocks.map(block => block.pageIndex)).toEqual([0, 1])
    expect(parsed.processedPages).toEqual([0, 1])

    const pieces = chunkParsedDocument(parsed, 'revision', 800, 0)
    expect(pieces).toHaveLength(2)
    expect(pieces.map(piece => piece.text)).toEqual(['First scanned page.', 'Second scanned page.'])
    expect(pieces.map(piece => piece.sourceSpans?.[0]?.pageIndex)).toEqual([0, 1])
  })

  it('continues large evidence blocks without dropped or duplicated text', () => {
    const text = '测量结果为42kg。'.repeat(250)
    const parsed = parsedTextDocument(text, new Uint8Array([1]), 'builtin', 'options').document
    const doc: KnowledgeDocument = { id: 'document', baseId: 'base', title: 'Synthetic', sourceType: 'file', charCount: text.length, chunkCount: 1, createdAt: 1 }
    let options: { blockId?: string; blockOffset?: number; maxTokens: number } = { maxTokens: 128 }
    let combined = ''
    for (let i = 0; i < 100; i++) {
      const result = composeDocumentEvidence(doc, parsed, options)
      expect(result.estimatedTokens).toBeLessThanOrEqual(128)
      combined += result.blocks.map(block => block.text).join('')
      for (const block of result.blocks) expect(text.slice(block.textStart, block.textEnd)).toBe(block.text)
      if (!result.next) break
      expect(result.next.blockOffset).toBeGreaterThan(options.blockOffset ?? 0)
      options = { ...result.next, maxTokens: 128 }
    }
    expect(combined).toBe(text)
    expect(() => composeDocumentEvidence(doc, parsed, { blockId: 'missing' })).toThrow('not found')
  })
})
