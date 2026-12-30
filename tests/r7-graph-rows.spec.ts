import { afterEach, describe, expect, it, vi } from 'vitest'
import { MemoryStore } from '../src/knowledge/memory-store.js'
import { ChunkDatabase } from '../src/knowledge/chunkdb.js'
import { graphPassages } from '../src/knowledge/graph-passages.js'
import { EMBEDDING_BATCH } from '../src/knowledge/graph-rows.js'
import { TitleIndex } from '../src/knowledge/title-index.js'
import type { GraphNetwork, Pieces } from '../src/knowledge/graph-inference.js'
import type { KnowledgeChunk, KnowledgeDocument } from '../src/knowledge/types.js'

const databases: ChunkDatabase[] = []
afterEach(() => {
  for (const db of databases.splice(0)) db.close()
})

function decoder() {
  const tokens = vi.fn((text: string) => [
    Number(text.split(' ').at(-1)),
    1012,
    ...Array(text.includes('longer') ? 2 : 1).fill(9300),
  ])
  const embed = vi.fn(async (rows: readonly Pieces[]) =>
    rows.map((r, i) => {
      const v = new Float32Array(384)
      // One host request contains up to three independent native batches.
      // Make each embedding sensitive to the position and its neighbours
      // within the same native run, even when other runs are skipped.
      const position = i % EMBEDDING_BATCH
      const start = i - position
      v[0] = r[0] + position / 100
      v[1] = rows.slice(start, start + EMBEDDING_BATCH).reduce((s, x) => s + x[0], 0)
      return v
    }),
  )
  const net: GraphNetwork = { tokens, embed, read: async () => [], score: async () => [] }
  return { net, embed, tokens }
}

async function setup(n = 103) {
  const store = new MemoryStore()
  const db = new ChunkDatabase(':memory:', null)
  databases.push(db)
  const baseId = 'docset'
  await store.putBase({ id: baseId, name: 'mock', description: '', createdAt: 0, updatedAt: 0 })
  const chunks: KnowledgeChunk[] = []
  const docs: KnowledgeDocument[] = []
  for (let i = 0; i < n; i++) {
    const id = 'id' + i
    const title = 'Title ' + i
    const text = 'Content ' + (3000 + i)
    const d: KnowledgeDocument = {
      id,
      title,
      baseId,
      sourceType: 'text',
      chunkCount: 1,
      charCount: text.length,
      createdAt: 1,
    }
    await store.putDocument(d)
    docs.push(d)
    chunks.push({ baseId, docId: id, id: 'chunk' + i, index: 0, text, context: title })
  }
  db.putChunkBatch(chunks)
  Object.assign(store, { retrievalLane: db, listChunksByIndexRanges: db.listChunksByIndexRanges.bind(db) })
  const build = (net: GraphNetwork, guard = () => {}, order = docs) =>
    graphPassages(store, baseId, new TitleIndex(order), net, guard)
  const change = (i: number, text: string) => {
    chunks[i] = { ...chunks[i], text }
    db.putChunkBatch([chunks[i]])
  }
  return { store, build, change, docs, chunks, baseId }
}

const probe = new Float32Array(384)
probe[0] = 1
probe[1] = 0.00001

describe('incremental source embeddings', () => {
  it('reuses exactly the unchanged 32-row groups and verifies same-ID text even without metadata changes', async () => {
    const { build, change } = await setup()
    const { net, embed, tokens } = decoder()
    const first = await build(net)
    expect(embed.mock.calls.map(([batch]) => batch.length)).toEqual([96, 7])
    expect(tokens).toHaveBeenCalledTimes(103)
    change(52, 'Content 7999')
    const rebuilt = await build(net)
    expect(embed.mock.calls.map(([batch]) => batch.length)).toEqual([96, 7, 32])
    expect(tokens).toHaveBeenCalledTimes(104)
    expect(first.body('id52')[0]).toBe(3052)
    expect(rebuilt.body('id52')[0]).toBe(7999)
    expect(rebuilt.nearest(probe).keys().next().value).toBe('id52')
    const again = await build(net)
    expect(embed).toHaveBeenCalledTimes(3)
    expect(again.nearest(probe)).toEqual(rebuilt.nearest(probe))
    expect((await build(decoder().net)).nearest(probe)).toEqual(rebuilt.nearest(probe))
  })
  it('rebuilds partial tails, preserves identity across length sorting and avoids stale order', async () => {
    const { build, change, docs } = await setup()
    const a = decoder()
    await build(a.net)
    a.embed.mockClear()
    change(102, 'Content 8500')
    await build(a.net)
    expect(a.embed.mock.calls.map(([r]) => r.length)).toEqual([7])
    a.embed.mockClear()
    change(62, 'longer Content 8501')
    const rebuilt = await build(a.net)
    expect(a.embed.mock.calls.map(([r]) => r.length)).toEqual([64, 7])
    const next = [...docs]
    ;[next[0], next[30]] = [next[30], next[0]]
    const reordered = await build(a.net, () => {}, next)
    expect(a.embed.mock.calls.at(-1)?.[0].length).toEqual(32)
    expect(reordered.nearest(probe)).toEqual((await build(decoder().net, () => {}, next)).nearest(probe))
    expect(rebuilt.nearest(probe)).toEqual((await build(decoder().net)).nearest(probe))
  })
  it('does not share across catalog replacement, base recreation, store or network', async () => {
    const { build, store, baseId, docs } = await setup(33)
    const a = decoder()
    await build(a.net)
    const token = store.catalog.documentRevision(baseId, docs[5].id)
    expect(token).toBeDefined()
    expect(store.catalog.documentRevision('foreign', docs[5].id)).toBeUndefined()
    docs[5] = { ...docs[5], title: 'Changed' }
    await store.putDocument(docs[5])
    expect(store.catalog.documentRevision(baseId, docs[5].id)).not.toBe(token)
    await build(a.net)
    expect(a.tokens).toHaveBeenCalledTimes(34)
    store.catalog.drop(baseId)
    for (const doc of docs) store.catalog.put(doc)
    await build(a.net)
    store.catalog.invalidate()
    await build(a.net)
    const b = decoder()
    await build(b.net)
    await build(a.net)
    await (await setup(33)).build(a.net)
    expect(a.tokens).toHaveBeenCalledTimes(34 + 33 * 4)
    expect(b.tokens).toHaveBeenCalledTimes(33)
  })
  it('does not publish an interrupted or invalidated batch, including partial cache hits', async () => {
    const { build, change } = await setup(97)
    const a = decoder()
    await build(a.net)
    a.tokens.mockClear()
    change(3, 'Content 9999')
    change(96, 'Content 9998')
    const original = a.embed.getMockImplementation()!
    let revoked = false
    a.embed.mockImplementationOnce(async (rows) => {
      const result = await original(rows)
      revoked = true
      return result
    })
    await expect(
      build(a.net, () => {
        if (revoked) throw new Error('revoked')
      }),
    ).rejects.toThrow('revoked')
    a.embed.mockResolvedValueOnce([])
    await expect(build(a.net)).rejects.toThrow('Incomplete')
    const next = await build(a.net)
    expect(a.tokens).toHaveBeenCalledTimes(6)
    expect(next.body('id3')[0]).toBe(9999)
    expect(next.body('id96')[0]).toBe(9998)
    expect(next.nearest(probe)).toEqual((await build(decoder().net)).nearest(probe))
  })
})
