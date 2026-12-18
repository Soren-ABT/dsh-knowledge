import { nativeOwner, withNativeOwner } from '../src/knowledge/native-scope.js'
import { embeddingKey } from '../src/knowledge/embedding-runtime.js'
import { describe, expect, it, onTestFinished, vi } from 'vitest'
import type { Domain } from '@deepseek-ai/dsh-storage-domain'
import { FakeTable } from './helpers/memory-kv-table.js'
import { Context } from '@deepseek-ai/cordis'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { knowledgeDomainSpec } from '../src/knowledge/domain.js'
import { ChunkDatabase, hashEmbeddingText, migrateLegacyChunkFile } from '../src/knowledge/chunkdb.js'
import { MetadataWriteError } from '../src/knowledge/metadata-write.js'
import { openStore, RawFileStorage, StorageUnavailableError } from '../src/knowledge/store.js'
import type { StorageDomainFacility, Store } from '../src/knowledge/store.js'
import { KnowledgeService } from '../src/knowledge/index.js'
import { knowledgeRoute } from '../src/knowledge/http.js'
import type { Config } from '../src/knowledge/config.js'
import type { KnowledgeChunk, KnowledgeDocument, SearchResult } from '../src/knowledge/types.js'

const TEST_CONFIG: Config = {
  embeddingProvider: 'none',
  embeddingBaseUrl: '',
  embeddingModel: '',
  embeddingApiKey: '',
  rerankModel: '',
  rerankBaseUrl: '',
  rerankApiKey: '',
  localRerankTimeoutMs: 60000,
  smartChunk: true,
  chunkSeparator: '\n\n',
  chunkSize: 800,
  chunkOverlap: 100,
  topK: 6,
  searchMode: 'auto',
  similarityThreshold: 0,
  mmrDiversity: 0,
  rrfVectorWeight: 1,
  embeddingBatchSize: 32,
  siblingChunks: 1,
  localModelCacheDir: '',
  hfEndpoint: '',
  chunkStorePath: '',
  documentProcessorProvider: 'builtin',
  mineruApiKey: '',
  mineruApiHost: '',
  semanticChunk: false,
  semanticChunkThreshold: 0.75,
  chunkTokenLimit: 0,
  conflictStrategy: 'rename',
  urlRefreshHours: 0,
  imageCaptionProvider: 'off',
  imageCaptionModel: '',
  imageCaptionBaseUrl: '',
  imageCaptionApiKey: '',
  resumeInterruptedOnStartup: true,
  autoRetrieve: true,
  autoRetrieveWeight: 3,
  localWorkerIdleTimeoutMs: 60000,
}

function fakeDomain(): Domain<typeof knowledgeDomainSpec> {
  const tables = {
    bases: new FakeTable<string, unknown>(),
    documents: new FakeTable<string, unknown>(),
  }
  let globalValue: unknown = { overrides: {}, groups: [], enabled: true, enabledBaseIds: [] }
  return {
    name: 'knowledge',
    global: {
      get: () => globalValue,
      set: async (value: unknown) => { globalValue = value },
    },
    table: (name: string) => tables[name as keyof typeof tables] as unknown,
    close: async () => {},
  } as unknown as Domain<typeof knowledgeDomainSpec>
}

function chunk(id: string, docId: string, baseId: string, index: number, text: string): KnowledgeChunk {
  return { id, docId, baseId, index, text }
}

async function tempDir(): Promise<string> {
  return mkdtemp(join(tmpdir(), 'dsh-kb-chunkdb-'))
}

describe('ChunkDatabase (per-chunk SQL layout)', () => {
  it('keeps account controls readable at the integer boundary and clears legacy oversized ceilings', async () => {
    const dir = await tempDir()
    const path = join(dir, 'quota.sqlite')
    try {
      const db = new ChunkDatabase(path)
      try {
        db.setManagedUser('user', { storageLimitBytes: Number.MAX_SAFE_INTEGER })
        expect(() => db.setManagedUser('user', { storageLimitBytes: 1e16, disabled: true })).toThrow('storageLimitBytes')
        expect(db.managedUser('user')).toMatchObject({ disabled: false, storageLimitBytes: Number.MAX_SAFE_INTEGER })
      } finally { db.close() }
      const { DatabaseSync } = await import('node:sqlite')
      const legacy = new DatabaseSync(path)
      try { legacy.exec('UPDATE managed_user SET storage_limit_bytes = 10000000000000000') }
      finally { legacy.close() }
      const reopened = new ChunkDatabase(path)
      try {
        const account = { userId: 'user', disabled: false, storageLimitBytes: Number.MAX_SAFE_INTEGER }
        expect(reopened.managedUser('user')).toEqual(account)
        expect(reopened.listManagedUsers()).toEqual([account])
        reopened.setManagedUser('user', { storageLimitBytes: null })
        expect(reopened.managedUser('user')).toEqual({ userId: 'user', disabled: false })
      } finally { reopened.close() }
    } finally { await rm(dir, { recursive: true, force: true }) }
  })

  it('stores one row per chunk, lists by doc/base, and deletes in one op', async () => {
    const dir = await tempDir()
    try {
      const path = join(dir, 'chunks.sqlite')
      const db = new ChunkDatabase(path)
      db.putChunks([chunk('c1', 'd1', 'b1', 0, 'alpha'), chunk('c2', 'd1', 'b1', 1, 'beta'), chunk('c3', 'd2', 'b1', 0, 'gamma')])
      expect(db.size).toBe(3)
      expect(db.listChunksByDoc('d1').map(c => c.id).sort()).toEqual(['c1', 'c2'])
      expect(db.listChunks('b1')).toHaveLength(3)
      await db.deleteChunks('d1')
      expect(db.listChunksByDoc('d1')).toHaveLength(0)
      expect(db.listChunks('b1')).toHaveLength(1)
      db.close()

      const reopened = new ChunkDatabase(path)
      expect(reopened.listChunks('b1')).toHaveLength(1)
      reopened.close()
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('deletes every chunk of a base in one sweep', async () => {
    const dir = await tempDir()
    try {
      const db = new ChunkDatabase(join(dir, 'chunks.sqlite'))
      db.putChunks([chunk('c1', 'd1', 'b1', 0, 'a'), chunk('c2', 'd2', 'b1', 0, 'b')])
      db.putChunks([chunk('c3', 'd3', 'b2', 0, 'c')])
      await db.deleteChunksByBase('b1')
      expect(db.listChunks('b1')).toHaveLength(0)
      expect(db.listChunks('b2')).toHaveLength(1)
      db.close()
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('runs the FTS5 lexical lane over CJK and latin text', async () => {
    const dir = await tempDir()
    try {
      const db = new ChunkDatabase(join(dir, 'chunks.sqlite'))
      db.putChunks([
        chunk('c1', 'd1', 'b1', 0, '公司的报销流程是提交发票后审批'),
        chunk('c2', 'd1', 'b1', 1, '年假申请需要提前三天'),
        chunk('c3', 'd2', 'b1', 0, 'the quick brown fox jumps over the lazy dog'),
        chunk('c4', 'd2', 'b1', 1, 'unrelated filler content here'),
      ])
      const zh = await db.lexical('报销流程', ['b1'], 10)
      expect(zh.total).toBe(4)
      expect(zh.hits[0].id).toBe('c1')
      const en = await db.lexical('brown fox', ['b1'], 10)
      expect(en.hits[0].id).toBe('c3')
      // Two-character CJK term → trigram has nothing to index → LIKE fallback.
      const short = await db.lexical('年假', ['b1'], 10)
      expect(short.hits[0].id).toBe('c2')
      // Scope filtering: another base is invisible.
      const other = await db.lexical('报销流程', ['b9'], 10)
      expect(other.total).toBe(0)
      db.close()
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('ranks the vector lane by cosine similarity', async () => {
    const dir = await tempDir()
    try {
      const db = new ChunkDatabase(join(dir, 'chunks.sqlite'))
      const base = (label: string, vector: number[]): KnowledgeChunk => ({
        ...chunk(`c-${label}`, `d-${label}`, 'b1', 0, `text ${label}`),
        embedding: vector,
      })
      const near = base('near', [1, 0, 0])
      const far = base('far', [0, 1, 0])
      const mid = base('mid', [0.8, 0.6, 0])
      db.putChunks([near, far, mid])
      const result = await db.vector([1, 0.1, 0], ['b1'], 10)
      expect(result.total).toBe(3)
      expect(result.hits.map(h => h.id)).toEqual(['c-near', 'c-mid', 'c-far'])
      expect(result.hits[0].score).toBeGreaterThan(result.hits[1].score)
      // Embeddings round-trip through the BLOB codec.
      expect(result.hits[0].embedding).toEqual([1, 0, 0])
      db.close()
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('migrates the previous bundle layout into per-chunk rows on open', async () => {
    const dir = await tempDir()
    try {
      const path = join(dir, 'chunks.sqlite')
      // Create the OLD layout by hand.
      const { DatabaseSync } = await import('node:sqlite')
      const seed = new DatabaseSync(path)
      seed.exec('CREATE TABLE chunk_bundles (doc_id TEXT PRIMARY KEY, base_id TEXT NOT NULL, chunks_json TEXT NOT NULL)')
      seed.prepare('INSERT INTO chunk_bundles (doc_id, base_id, chunks_json) VALUES (?, ?, ?)').run(
        'd1', 'b1', JSON.stringify([{ id: 'c1', docId: 'd1', baseId: 'b1', index: 0, text: 'alpha' }, { id: 'c2', docId: 'd1', baseId: 'b1', index: 1, text: 'beta' }]),
      )
      seed.close()

      const db = new ChunkDatabase(path)
      expect(db.size).toBe(2)
      expect(db.listChunksByDoc('d1').map(c => c.id).sort()).toEqual(['c1', 'c2'])
      // Legacy table is gone.
      const { DatabaseSync: Sync } = await import('node:sqlite')
      const check = new Sync(path)
      const leftover = check.prepare("SELECT name FROM sqlite_master WHERE name = 'chunk_bundles'").get()
      expect(leftover).toBeUndefined()
      check.close()
      db.close()
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('migrates legacy per-chunk rows and bundles from a unit file', async () => {
    const dir = await tempDir()
    try {
      const legacy = {
        unit: { name: 'knowledge', version: 0 },
        global: null,
        tables: {
          bases: {},
          documents: {},
          chunks: {
            'c1': { id: 'c1', docId: 'd1', baseId: 'b1', index: 0, text: 'a' },
            'c2': { id: 'c2', docId: 'd1', baseId: 'b1', index: 1, text: 'b' },
            'd2': [{ id: 'c3', docId: 'd2', baseId: 'b1', index: 0, text: 'c' }],
          },
        },
      }
      const jsonPath = join(dir, 'knowledge.json')
      await writeFile(jsonPath, JSON.stringify(legacy))

      const db = new ChunkDatabase(join(dir, 'chunks.sqlite'))
      const migrated = await migrateLegacyChunkFile(jsonPath, db, () => {})
      expect(migrated).toBe(2)
      expect(db.listChunksByDoc('d1').map(c => c.id).sort()).toEqual(['c1', 'c2'])
      expect(db.listChunksByDoc('d2').map(c => c.id)).toEqual(['c3'])
      db.close()
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('stops before startup recovery when a legacy file is unreadable or malformed and accepts the current unit', async () => {
    const dir = await tempDir(), file = join(dir, 'knowledge.json')
    const db = new ChunkDatabase(join(dir, 'chunks.sqlite'))
    try {
      expect(await migrateLegacyChunkFile(file, db, () => {})).toBe(0)
      await expect(migrateLegacyChunkFile(dir, db, () => {})).rejects.toThrow()
      for (const bytes of ['{', 'null', '{}', '{"tables":{"chunks":null}}', '{"tables":{"chunks":{"doc":[null]}}}']) {
        await writeFile(file, bytes)
        await expect(migrateLegacyChunkFile(file, db, () => {})).rejects.toThrow(/legacy knowledge file/)
        expect(db.size).toBe(0)
      }
      await writeFile(file, JSON.stringify({ unit: { name: 'knowledge', version: 0 }, tables: { bases: {}, documents: {} } }))
      expect(await migrateLegacyChunkFile(file, db, () => {})).toBe(0)
    } finally { db.close(); await rm(dir, { recursive: true, force: true }) }
  })

  it('resumes the unit-file migration per document instead of skipping it wholesale', async () => {
    const dir = await tempDir()
    try {
      const legacy = {
        unit: { name: 'knowledge', version: 0 },
        global: null,
        tables: {
          bases: {},
          documents: {},
          chunks: {
            c1: { id: 'c1', docId: 'd1', baseId: 'b1', index: 0, text: 'never migrated' },
            c2: { id: 'c2', docId: 'd9', baseId: 'b9', index: 0, text: 'already stored' },
          },
        },
      }
      const jsonPath = join(dir, 'knowledge.json')
      await writeFile(jsonPath, JSON.stringify(legacy))

      const db = new ChunkDatabase(join(dir, 'chunks.sqlite'))
      // d9 was reached by a previous run; d1 was never reached because that run
      // stopped early. A whole-store guard would strand d1 forever.
      db.putChunks([chunk('x1', 'd9', 'b9', 0, 'x')])
      const migrated = await migrateLegacyChunkFile(jsonPath, db, () => {})
      expect(migrated).toBe(1)
      expect(db.listChunksByDoc('d1')).toHaveLength(1)
      // The document already in the store keeps its stored version.
      expect(db.listChunksByDoc('d9').map(entry => entry.id)).toEqual(['x1'])

      await db.deleteChunks('d1', 'b1')
      await db.deleteChunks('d9', 'b9')
      db.close()
      const reopened = new ChunkDatabase(join(dir, 'chunks.sqlite'))
      try {
        expect(await migrateLegacyChunkFile(jsonPath, reopened, () => {})).toBe(0)
        expect(reopened.listChunksByDoc('d1')).toEqual([])
        expect(reopened.listChunksByDoc('d9')).toEqual([])
      } finally { reopened.close() }
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('accounts for legacy untagged vectors in whole-base and restricted statistics', async () => {
    const dir = await tempDir()
    const db = new ChunkDatabase(join(dir, 'chunks.sqlite'))
    try {
      db.putChunks([{ ...chunk('c1', 'd1', 'b1', 0, 'legacy'), embedding: [1, 0] }, chunk('c2', 'd2', 'b1', 0, 'lexical')])
      const stale = [{ baseId: 'b1', model: '', count: 1 }]
      expect(db.chunkStats(['b1'])).toEqual({ count: 2, embedded: true, dimensions: 2, embeddingModelCounts: stale })
      expect(db.chunkStats(['b1'], ['d1']).embeddingModelCounts).toEqual(stale)
      expect(db.chunkStats(['b1'], ['d2']).embeddingModelCounts).toEqual([])
    } finally { db.close(); await rm(dir, { recursive: true, force: true }) }
  })

  it('reuses stored vectors by embedding-text hash + model, across documents', async () => {
    const dir = await tempDir()
    try {
      const db = new ChunkDatabase(join(dir, 'chunks.sqlite'))
      // All embedded chunks share context 'doc d1' — the embedding input is
      // context + text, so reuse only holds between chunks whose full search
      // text (hash key) is identical.
      const embedded = (id: string, docId: string, baseId: string, index: number, text: string, model: string, vector: number[]): KnowledgeChunk => ({
        ...chunk(id, docId, baseId, index, text),
        context: 'doc d1',
        embedding: vector,
        embeddingModel: model,
      })
      db.putChunks([
        embedded('c1', 'd1', 'b1', 0, 'alpha text', 'openai:m1', [1, 0, 0]),
        embedded('c2', 'd1', 'b1', 1, 'beta text', 'openai:m1', [0, 1, 0]),
        // Same chunk text under a different model must NOT be reusable.
        embedded('c3', 'd2', 'b2', 0, 'alpha text', 'openai:m2', [0.5, 0.5, 0]),
        // A lexical-only chunk (no vector) must never match.
        chunk('c4', 'd3', 'b1', 0, 'alpha text'),
      ])

      // Another document embedding the same text under the same model reuses.
      const alphaHash = hashEmbeddingText('doc d1\nalpha text')
      const betaHash = hashEmbeddingText('doc d1\nbeta text')
      const missingHash = hashEmbeddingText('doc d1\nnever seen')
      const reused = db.listEmbeddingVectorsByHashes([alphaHash, betaHash, missingHash], 'openai:m1')
      expect(reused.get(alphaHash)).toEqual([1, 0, 0])
      expect(reused.get(betaHash)).toEqual([0, 1, 0])
      expect(reused.has(missingHash)).toBe(false)
      // Another model sees only its own vectors.
      const m2 = db.listEmbeddingVectorsByHashes([alphaHash], 'openai:m2')
      expect(m2.get(alphaHash)).toEqual([0.5, 0.5, 0])
      db.close()
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('backfills the embedding_text_hash column on a store created by an older version', async () => {
    const dir = await tempDir()
    try {
      const path = join(dir, 'chunks.sqlite')
      // Create the OLD schema by hand (no embedding_text_hash column) with a stored vector.
      const { DatabaseSync } = await import('node:sqlite')
      const seed = new DatabaseSync(path)
      seed.exec(`
        CREATE TABLE chunk (
          chunk_id TEXT PRIMARY KEY, doc_id TEXT NOT NULL, base_id TEXT NOT NULL, idx INTEGER NOT NULL,
          text TEXT NOT NULL, search_text TEXT NOT NULL, heading TEXT, context TEXT,
          embedding BLOB, embedding_model TEXT
        )
      `)
      const blob = Buffer.from(new Float32Array([1, 0, 0]).buffer)
      seed.prepare('INSERT INTO chunk (chunk_id, doc_id, base_id, idx, text, search_text, context, embedding, embedding_model) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
        .run('c1', 'd1', 'b1', 0, 'alpha text', 'doc d1\nalpha text', 'doc d1', blob, 'openai:m1')
      seed.prepare('INSERT INTO chunk (chunk_id, doc_id, base_id, idx, text, search_text) VALUES (?, ?, ?, ?, ?, ?)')
        .run('c2', 'd1', 'b1', 1, 'lexical only', 'doc d1\nlexical only')
      seed.close()

      const db = new ChunkDatabase(path)
      const hash = hashEmbeddingText('doc d1\nalpha text')
      const reused = db.listEmbeddingVectorsByHashes([hash], 'openai:m1')
      expect(reused.get(hash)).toEqual([1, 0, 0])
      // The lexical-only row still has no vector and no hash.
      const { DatabaseSync: Sync } = await import('node:sqlite')
      const check = new Sync(path)
      const row = check.prepare('SELECT embedding_text_hash FROM chunk WHERE chunk_id = ?').get('c2') as { embedding_text_hash: string | null }
      expect(row.embedding_text_hash).toBeNull()
      check.close()
      db.close()
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('re-embeds after a delete removes the reuse source', async () => {
    const dir = await tempDir()
    try {
      const db = new ChunkDatabase(join(dir, 'chunks.sqlite'))
      const embedded = (id: string, docId: string, text: string, vector: number[]): KnowledgeChunk => ({
        ...chunk(id, docId, 'b1', 0, text),
        context: 'doc',
        embedding: vector,
        embeddingModel: 'openai:m1',
      })
      db.putChunks([embedded('c1', 'd1', 'alpha text', [1, 0, 0])])
      const hash = hashEmbeddingText('doc\nalpha text')
      expect(db.listEmbeddingVectorsByHashes([hash], 'openai:m1').has(hash)).toBe(true)
      await db.deleteChunksByBase('b1')
      expect(db.listEmbeddingVectorsByHashes([hash], 'openai:m1').has(hash)).toBe(false)
      db.close()
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('persists embedded batches incrementally without clearing the document', async () => {
    const dir = await tempDir()
    try {
      const db = new ChunkDatabase(join(dir, 'chunks.sqlite'))
      const embedded = (id: string, docId: string, index: number, text: string, vector: number[]): KnowledgeChunk => ({
        ...chunk(id, docId, 'b1', index, text),
        context: 'doc',
        embedding: vector,
        embeddingModel: 'openai:m1',
      })
      // Two batches land over time (as if embedding ran in two chunks of work).
      db.putChunkBatch([embedded('c1', 'd1', 0, 'alpha text', [1, 0, 0])])
      db.putChunkBatch([embedded('c2', 'd1', 1, 'beta text', [0, 1, 0])])
      // Both batches survive; no DELETE-then-INSERT wipe happened.
      expect(db.listChunksByDoc('d1').map(c => c.id).sort()).toEqual(['c1', 'c2'])
      // A later full replace still works after incremental batches.
      db.putChunks([embedded('c9', 'd1', 0, 'gamma text', [0, 0, 1])])
      expect(db.listChunksByDoc('d1').map(c => c.id)).toEqual(['c9'])
      db.close()
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('fetches a bounded index range around a hit (sibling context)', async () => {
    const dir = await tempDir()
    try {
      const db = new ChunkDatabase(join(dir, 'chunks.sqlite'))
      db.putChunks([
        chunk('c0', 'd1', 'b1', 0, 'zero'),
        chunk('c1', 'd1', 'b1', 1, 'one'),
        chunk('c2', 'd1', 'b1', 2, 'two'),
        chunk('c3', 'd1', 'b1', 3, 'three'),
        chunk('c4', 'd2', 'b1', 0, 'other doc'),
      ])
      // Radius 1 around index 2 → [1..3], reading order, other docs excluded.
      const around = db.listChunksByIndexRange('d1', 1, 3)
      expect(around.map(c => c.id)).toEqual(['c1', 'c2', 'c3'])
      // Range clamps to the document's edges (no neighbours at index 0 radius 0).
      expect(db.listChunksByIndexRange('d1', 0, 0).map(c => c.id)).toEqual(['c0'])
      expect(db.listChunksByIndexRange('d1', 0, 1).map(c => c.id)).toEqual(['c0', 'c1'])
      db.close()
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('narrows both lanes to a document subset (metadata filter)', async () => {
    const dir = await tempDir()
    try {
      const db = new ChunkDatabase(join(dir, 'chunks.sqlite'))
      const embedded = (id: string, docId: string, text: string, vector: number[]): KnowledgeChunk => ({
        ...chunk(id, docId, 'b1', 0, text),
        embedding: vector,
        embeddingModel: 'm1',
      })
      db.putChunks([
        embedded('c1', 'd1', 'alpha queuing theory text', [1, 0, 0]),
        embedded('c2', 'd2', 'beta queuing theory text', [0.9, 0.1, 0]),
        embedded('c3', 'd3', 'gamma queuing theory text', [0.8, 0.2, 0]),
      ])
      // Lexical lane with docIds: only d2's chunk is visible.
      const lex = await db.lexical('queuing', ['b1'], 10, { docIds: ['d2'] })
      expect(lex.total).toBe(1)
      expect(lex.hits[0].id).toBe('c2')
      // Vector lane with docIds: only d1 + d3 are scanned.
      const vec = await db.vector([1, 0, 0], ['b1'], 10, { docIds: ['d1', 'd3'] })
      expect(vec.hits.map(h => h.id)).toEqual(['c1', 'c3'])
      // No docIds = unrestricted (existing behavior).
      const all = await db.lexical('queuing', ['b1'], 10)
      expect(all.total).toBe(3)
      db.close()
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('reports interrupted documents for resume instead of dropping them', async () => {
    const dir = await tempDir()
    try {
      // Seed a crashed state: an incomplete document with rawText + one landed
      // chunk batch, an incomplete document with no chunks yet, and a pure
      // placeholder with neither text nor chunks.
      const domain = fakeDomain()
      {
        const bases = domain.table('bases') as unknown as FakeTable<string, unknown>
        const documents = domain.table('documents') as unknown as FakeTable<string, unknown>
        await bases.put('b1', { id: 'b1', name: 'b1', description: '', createdAt: 1, updatedAt: 1 })
        await documents.put('partial', { id: 'partial', baseId: 'b1', title: 'mid-embed', sourceType: 'file', rawText: 'full source text', charCount: 15, chunkCount: 0, incomplete: true, createdAt: 100, updatedAt: 100 })
        await documents.put('rawonly', { id: 'rawonly', baseId: 'b1', title: 'text-ok', sourceType: 'file', rawText: 'text but no chunks yet', charCount: 23, chunkCount: 0, incomplete: true, createdAt: 200, updatedAt: 200 })
        await documents.put('pure', { id: 'pure', baseId: 'b1', title: 'placeholder', sourceType: 'file', charCount: 0, chunkCount: 0, createdAt: 300, updatedAt: 300 })
        const pending = { baseId: 'b1', title: 'unfinished', sourceType: 'file', incomplete: true, charCount: 0, chunkCount: 0, createdAt: 300 }
        await documents.put('empty', { ...pending, id: 'empty' })
        await documents.put('bound', { ...pending, id: 'bound', sourcePath: join(dir, 'external.txt') })
        const store = await openStore({ open: async () => domain } as unknown as StorageDomainFacility, {
          chunkStorePath: join(dir, 'chunks.sqlite'),
          legacyJsonPath: join(dir, 'missing.json'),
        })
        await store.putChunkBatch([{ ...chunk('c1', 'partial', 'b1', 0, 'first batch'), context: 'partial', embedding: [1, 0, 0], embeddingModel: 'openai:m1' }])
        await store.close()
      }
      // Reopen at a later "process start": incomplete documents are reported
      // for resume (kept, not dropped); the pure placeholder was already
      // removed by openStore's own recovery pass (so a second pass reports
      // zero removed and the same resume list).
      const store = await openStore({ open: async () => domain } as unknown as StorageDomainFacility, {
        chunkStorePath: join(dir, 'chunks.sqlite'),
        legacyJsonPath: join(dir, 'missing.json'),
      })
      expect(store.getDocument('empty')).toBeUndefined()
      expect(store.getDocument('bound')?.sourcePath).toBe(join(dir, 'external.txt'))
      // openStore's recovery pass already dropped the pure placeholder.
      expect(store.getDocument('pure')).toBeUndefined()
      const recovery = await store.recoverInterruptedImports(Date.now())
      expect(recovery.resume.sort()).toEqual(['partial', 'rawonly'])
      expect(recovery.removed).toBe(0)
      expect(store.getDocument('partial')).toBeDefined()
      await store.close()
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('keeps explicitly failed parser imports out of automatic recovery', async () => {
    const store = await openStore(undefined, { allowMemory: true })
    // Documents belong to an existing base; a base-less row is collected by
    // recovery, which is not what this test is about.
    await store.putBase({ id: 'b1', name: 'b1', description: '', createdAt: 1, updatedAt: 1 })
    const failed: KnowledgeDocument = {
      id: 'failed', baseId: 'b1', title: 'scan.pdf', sourceType: 'file',
      rawFilePath: 'b1/scan.pdf', errorCode: 'parse_failed',
      charCount: 0, chunkCount: 0, createdAt: 1, updatedAt: 1,
    }
    await store.putDocument(failed)
    const { errorCode: _failedCode, ...resumable } = failed
    await store.putDocument({ ...resumable, id: 'interrupted', incomplete: true })

    const recovery = await store.recoverInterruptedImports(Date.now())
    expect(recovery.resume).toEqual(['interrupted'])
    expect(store.getDocument('failed')).toBeDefined()
    await store.close()
  })
})

describe('DomainStore wiring', () => {
  it('backs chunks with the SQLite store and business state with the domain', async () => {
    const dir = await tempDir()
    try {
      const store = await openStore({ open: async () => fakeDomain() } as unknown as StorageDomainFacility, {
        chunkStorePath: join(dir, 'chunks.sqlite'),
        legacyJsonPath: join(dir, 'missing.json'),
      })
      await store.putChunks([chunk('c1', 'd1', 'b1', 0, 'a'), chunk('c2', 'd1', 'b1', 1, 'b')])
      expect(store.listChunksByDoc('d1')).toHaveLength(2)
      // Pagination is pushed into SQL.
      expect(store.listChunksByDoc('d1', 1, 1).map(c => c.id)).toEqual(['c2'])
      expect(store.chunkCountsByDoc(['b1']).get('d1')).toBe(2)
      const status = store.docChunkStatus('b1')
      expect(status.withChunks.has('d1')).toBe(true)
      expect(status.missingEmbedding.has('d1')).toBe(true)
      await store.deleteChunks('d1')
      expect(store.listChunksByDoc('d1')).toHaveLength(0)
      await store.close()
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('reconciles stale document chunkCount metadata against the chunk store', async () => {
    const dir = await tempDir()
    try {
      const db = new ChunkDatabase(join(dir, 'chunks.sqlite'))
      db.putChunks([chunk('c1', 'd1', 'b1', 0, 'a'), chunk('c2', 'd1', 'b1', 1, 'b'), chunk('c3', 'd2', 'b1', 0, 'c')])
      db.close()
      const domain = fakeDomain()
      const bases = domain.table('bases') as unknown as FakeTable<string, unknown>
      const documents = domain.table('documents') as unknown as FakeTable<string, unknown>
      await bases.put('b1', { id: 'b1', name: 'b1', description: '', createdAt: 1, updatedAt: 1 })
      await documents.put('d1', { id: 'd1', baseId: 'b1', title: 'stale', sourceType: 'text', rawText: 'intact raw', charCount: 10, chunkCount: 99, createdAt: 1 })
      await documents.put('d2', { id: 'd2', baseId: 'b1', title: 'fine', sourceType: 'text', charCount: 10, chunkCount: 1, createdAt: 1 })

      const store = await openStore({ open: async () => domain } as unknown as StorageDomainFacility, {
        chunkStorePath: join(dir, 'chunks.sqlite'),
        legacyJsonPath: join(dir, 'missing.json'),
      })
      expect(store.getDocument('d1')).toMatchObject({ chunkCount: 2, incomplete: true })
      expect((await store.recoverInterruptedImports(Date.now())).resume).toContain('d1')
      expect(store.getDocument('d2')?.chunkCount).toBe(1)
      await store.close()
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('cleans up documents an interrupted import left behind', async () => {
    const dir = await tempDir()
    try {
      // A crashed previous run leaves document rows (now in SQLite) behind:
      // a placeholder with no chunks, a document whose metadata claims chunks
      // it never landed, and one complete document that must survive.
      const db = new ChunkDatabase(join(dir, 'chunks.sqlite'))
      db.putDocumentRow({ id: 'ghost', baseId: 'b1', title: 'crash-placeholder', sourceType: 'file', fileName: 'a.pdf', charCount: 0, chunkCount: 0, createdAt: 100, updatedAt: 100 })
      db.putDocumentRow({ id: 'half', baseId: 'b1', title: 'crash-half', sourceType: 'file', charCount: 10, chunkCount: 5, createdAt: 200, updatedAt: 200 })
      db.putDocumentRow({ id: 'fine', baseId: 'b1', title: 'complete', sourceType: 'file', charCount: 10, chunkCount: 1, createdAt: 300, updatedAt: 300 })
      db.putChunks([chunk('c1', 'fine', 'b1', 0, 'x')])
      db.close()

      const domain = fakeDomain()
      await domain.table('bases').put('b1', { id: 'b1', name: 'b1', description: '', createdAt: 1, updatedAt: 1 })
      const store = await openStore({ open: async () => domain } as unknown as StorageDomainFacility, {
        chunkStorePath: join(dir, 'chunks.sqlite'),
        legacyJsonPath: join(dir, 'missing.json'),
      })
      expect(store.getDocument('ghost')).toBeUndefined()   // placeholder removed
      expect(store.getDocument('half')).toBeUndefined()     // no chunks → removed
      expect(store.getDocument('fine')).toBeDefined()       // has chunks → kept
      await store.close()
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('serves lexical search through the SQL lanes end to end', async () => {
    const dir = await tempDir()
    try {
      vi.stubEnv('DSH_HOME', dir)
      const ctx = new Context()
      ctx.provide('webServer', { routes: [], register: () => () => {} })
      ctx.provide('storageDomain', { open: async () => fakeDomain() })
      await ctx.plugin(KnowledgeService, { ...TEST_CONFIG, chunkStorePath: join(dir, 'chunks.sqlite') })
      const service = ctx.get('knowledge') as KnowledgeService

      const base = await service.createBase({ name: 'lanes' })
      await service.addTextDocument({ baseId: base.id, title: '报销', content: '公司的报销流程是提交发票后由财务审批。' })
      await service.addTextDocument({ baseId: base.id, title: '年假', content: '年假申请需要提前三天报备。' })

      const result = await service.search({ query: '报销流程', baseId: base.id })
      expect(result.hits.length).toBeGreaterThan(0)
      expect(result.hits[0].documentTitle).toBe('报销')
      const zh = await service.search({ query: '年假', baseId: base.id })
      expect(zh.hits[0].documentTitle).toBe('年假')
      // Release the SQLite handle so the temp dir can be removed.
      await (service as unknown as { store: { close(): Promise<void> } }).store.close()
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('excludes large ID and title sets before SQLite candidate pools in every mode (#39)', async () => {
    const dir = await tempDir()
    vi.stubEnv('DSH_HOME', dir)
    const ctx = new Context()
    ctx.provide('webServer', { routes: [], register: () => () => {} })
    ctx.provide('storageDomain', { open: async () => fakeDomain() })
    const fiber = await ctx.plugin(KnowledgeService, { ...TEST_CONFIG, chunkStorePath: join(dir, 'chunks.sqlite') })
    const service = ctx.get('knowledge') as KnowledgeService
    try {
      const base = await service.createBase({ name: 'exclusion-pool' })
      const foreignBase = await service.createBase({ name: 'foreign' })
      const store = (service as unknown as { store: Store }).store
      const catalogIds = Array.from({ length: 600 }, (_, index) => `catalog-${index}`)
      const bodyIds = ['body-0', 'body-1']
      const documents = [
        ...catalogIds.map(id => ({ id, title: `处理记录 ${id}`, baseId: base.id, text: 'needle needle needle 年假 appendixonlymarker', vector: [1, 0] })),
        ...bodyIds.map(id => ({ id, title: `正文 ${id}`, baseId: base.id, text: `needle 年假 ${'body evidence '.repeat(20)}`, vector: [0.9, 0.1] })),
        { id: 'foreign-body', title: 'foreign 正文', baseId: foreignBase.id, text: 'needle 年假', vector: [1, 0] },
      ]
      for (const doc of documents) {
        await store.putDocument({
          id: doc.id, baseId: doc.baseId, title: doc.title, sourceType: 'text',
          rawText: doc.text, charCount: doc.text.length, chunkCount: 1, createdAt: 10, updatedAt: 20,
        })
      }
      await store.setConfigOverrides({ embeddingProvider: 'openai', embeddingBaseUrl: 'https://embed.invalid', embeddingModel: 'test', mmrDiversity: 0.5 })
      await store.putChunkBatch(documents.map(doc => ({
        id: `${doc.id}-chunk`, docId: doc.id, baseId: doc.baseId, index: 0,
        text: doc.text, context: doc.title, embedding: doc.vector, embeddingModel: embeddingKey(service.getConfigFor(doc.baseId)),
      })))
      const httpFetch = fetch
      vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ data: [{ embedding: [1, 0] }] }))))

      for (const mode of ['lexical', 'vector', 'hybrid', 'auto'] as const) {
        const request = { query: 'needle', baseId: base.id, topK: 2, mode }
        const baseline = await service.search({ ...request, mmr: false })
        expect(baseline.hits).toHaveLength(2)
        expect(baseline.hits.every(hit => catalogIds.includes(hit.docId)), mode).toBe(true)
        for (const filter of [{ excludeDocIds: catalogIds }, { titleExcludes: [' 处理记录 ', '', '处理记录'] }]) {
          const result = await service.search({ ...request, filter })
          expect(new Set(result.hits.map(hit => hit.docId)), mode).toEqual(new Set(bodyIds))
          expect(result.total).toBe(2)
          if (mode !== 'vector') expect(result.retrieval?.lexical.succeeded).toBe(true)
          if (mode !== 'lexical') expect(result.retrieval?.vector.succeeded).toBe(true)
        }
      }

      const combined = await service.search({ query: 'needle', baseId: base.id, mode: 'hybrid', filter: {
        docIds: [...catalogIds, ...bodyIds, 'foreign-body'], excludeDocIds: ['body-0'], titleExcludes: ['处理记录'],
        titleIncludes: 'body', sourceTypes: ['text'], updatedAfter: 10, updatedBefore: 20,
      } })
      expect(combined.hits.map(hit => hit.docId)).toEqual(['body-1'])
      expect(combined.total).toBe(1)
      const appendix = await service.search({ query: 'appendixonlymarker', baseId: base.id, mode: 'lexical', filter: { excludeDocIds: catalogIds } })
      expect(appendix.hits).toEqual([])
      const multi = await service.search({ query: 'needle', queries: ['年假'], baseId: base.id, topK: 2, mode: 'hybrid', filter: { titleExcludes: ['处理记录'] } })
      expect(new Set(multi.hits.map(hit => hit.docId))).toEqual(new Set(bodyIds))
      expect(multi.total).toBe(2)
      const acrossBases = await service.search({ query: 'needle', baseIds: [base.id, foreignBase.id], topK: 3, mode: 'lexical', filter: { titleExcludes: ['处理记录'] } })
      expect(new Set(acrossBases.hits.map(hit => hit.docId))).toEqual(new Set([...bodyIds, 'foreign-body']))

      const route = knowledgeRoute(service)
      if (route.kind !== 'prefix') throw new Error('expected prefix route')
      const server = createServer((req, res) => { void route.handler(req, res) })
      await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
      try {
        const address = server.address()
        if (address === null || typeof address === 'string') throw new Error('missing server address')
        const post = async (query: string, filter?: { excludeDocIds?: string[]; titleExcludes?: string[] }) => {
          const response = await httpFetch(`http://127.0.0.1:${address.port}/knowledge/search`, {
            method: 'POST', headers: { 'content-type': 'application/json', 'x-dsh-knowledge-management': '1' },
            body: JSON.stringify({ query, baseId: base.id, topK: 2, mode: 'lexical', filter }),
          })
          expect(response.status).toBe(200)
          const envelope = await response.json() as { ok: boolean; value: SearchResult }
          expect(envelope.ok).toBe(true)
          return envelope.value
        }
        expect((await post('appendixonlymarker')).hits).toHaveLength(2)
        expect((await post('appendixonlymarker', { excludeDocIds: catalogIds })).hits).toEqual([])
        for (const filter of [{ excludeDocIds: catalogIds }, { titleExcludes: [' 处理记录 '] }]) {
          const result = await post('needle', filter)
          expect(new Set(result.hits.map(hit => hit.docId))).toEqual(new Set(bodyIds))
          expect(result.total).toBe(2)
        }
      } finally {
        await new Promise<void>((resolve, reject) => {
          server.close(error => error ? reject(error) : resolve())
          server.closeAllConnections()
        })
      }
    } finally {
      vi.unstubAllGlobals()
      await fiber.dispose()
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('releases the SQLite store when the plugin fiber is disposed, so the home can be removed', async () => {
    // The supported teardown path is fiber disposal, not reaching into the
    // private store: its effects must close the SQLite chunk store. On Windows
    // an open SQLite handle makes the unlink fail with EPERM and leaves the
    // directory behind, so this contract is what a temp-home cleanup (the
    // benchmark) relies on. Runs in the Native job on Windows/macOS/Linux.
    const dir = await tempDir()
    try {
      vi.stubEnv('DSH_HOME', dir)
      const ctx = new Context()
      ctx.provide('webServer', { routes: [], register: () => () => {} })
      ctx.provide('storageDomain', { open: async () => fakeDomain() })
      const fiber = await ctx.plugin(KnowledgeService, { ...TEST_CONFIG, chunkStorePath: join(dir, 'chunks.sqlite') })
      const service = ctx.get('knowledge') as KnowledgeService

      const base = await service.createBase({ name: 'lifecycle' })
      await service.addTextDocument({ baseId: base.id, title: 'notes', content: 'chunks land in the sqlite file' })
      expect(existsSync(join(dir, 'chunks.sqlite'))).toBe(true)

      await fiber.dispose()
      // Fails with EPERM on Windows if disposal left the SQLite handle open.
      await rm(dir, { recursive: true, force: false })
      expect(existsSync(dir)).toBe(false)
    } finally {
      await rm(dir, { recursive: true, force: true }).catch(() => {})
    }
  })

  it('persists raw source bytes, re-reads them on reindex, and cleans them on delete', async () => {
    const dir = await tempDir()
    try {
      const domain = fakeDomain()
      const store = await openStore({ open: async () => domain } as unknown as StorageDomainFacility, {
        chunkStorePath: join(dir, 'chunks.sqlite'),
        legacyJsonPath: join(dir, 'missing.json'),
      })
      expect(store.raw).toBeDefined()

      // Upload a text file: the raw copy must exist next to the chunk store.
      await store.putDocument({
        id: 'd1',
        baseId: 'b1',
        title: 'notes.txt',
        sourceType: 'file',
        fileName: 'notes.txt',
        rawFilePath: `${'b1'}/d1.txt`,
        charCount: 3,
        chunkCount: 1,
        createdAt: 1,
      })
      await store.raw!.write('b1', 'd1', '.txt', new TextEncoder().encode('abc'))
      await store.putChunks([{ id: 'c1', docId: 'd1', baseId: 'b1', index: 0, text: 'abc' }])

      const bytes = await store.raw!.read('b1/d1.txt')
      expect(new TextDecoder().decode(bytes!)).toBe('abc')

      // Delete removes the raw file.
      await store.raw!.delete('b1/d1.txt')
      expect(await store.raw!.read('b1/d1.txt')).toBeNull()

      // deleteBase removes the whole base's raw directory.
      await store.raw!.write('b1', 'd1', '.txt', new TextEncoder().encode('abc'))
      await store.raw!.deleteBase('b1')
      expect(await store.raw!.read('b1/d1.txt')).toBeNull()
      await store.close()
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('resumes a placeholder that only holds a raw source file (crash before parse)', async () => {
    const dir = await tempDir()
    try {
      // Seed a crashed state: a placeholder with rawFilePath + raw bytes but
      // no rawText and no chunks (crash between the raw write and parse).
      {
        const domain = fakeDomain()
        const bases = domain.table('bases') as unknown as FakeTable<string, unknown>
        const documents = domain.table('documents') as unknown as FakeTable<string, unknown>
        await bases.put('b1', { id: 'b1', name: 'b1', description: '', createdAt: 1, updatedAt: 1 })
        await documents.put('rawonly', { id: 'rawonly', baseId: 'b1', title: 'notes.txt', sourceType: 'file', fileName: 'notes.txt', rawFilePath: 'b1/rawonly.txt', charCount: 0, chunkCount: 0, createdAt: 100, updatedAt: 100 })
        const store = await openStore({ open: async () => domain } as unknown as StorageDomainFacility, {
          chunkStorePath: join(dir, 'chunks.sqlite'),
          legacyJsonPath: join(dir, 'missing.json'),
        })
        await store.raw!.write('b1', 'rawonly', '.txt', new TextEncoder().encode('hello from raw file'))
        await store.close()
      }
      // Reopen: the raw-only placeholder must be reported for resume, not removed.
      const domain = fakeDomain()
      const bases = domain.table('bases') as unknown as FakeTable<string, unknown>
      const documents = domain.table('documents') as unknown as FakeTable<string, unknown>
      await bases.put('b1', { id: 'b1', name: 'b1', description: '', createdAt: 1, updatedAt: 1 })
      await documents.put('rawonly', { id: 'rawonly', baseId: 'b1', title: 'notes.txt', sourceType: 'file', fileName: 'notes.txt', rawFilePath: 'b1/rawonly.txt', charCount: 0, chunkCount: 0, createdAt: 100, updatedAt: 100 })
      const store = await openStore({ open: async () => domain } as unknown as StorageDomainFacility, {
        chunkStorePath: join(dir, 'chunks.sqlite'),
        legacyJsonPath: join(dir, 'missing.json'),
      })
      const recovery = await store.recoverInterruptedImports(Date.now())
      expect(recovery.removed).toBe(0)
      expect(recovery.resume).toContain('rawonly')
      expect(store.getDocument('rawonly')).toBeDefined()
      // The raw bytes are still readable for the resume path.
      const bytes = await store.raw!.read('b1/rawonly.txt')
      expect(new TextDecoder().decode(bytes!)).toBe('hello from raw file')
      await store.close()
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  // FTS population plus VACUUM is intentionally I/O-heavy and can exceed the
  // 5 s unit-test budget on a contended Windows runner.
  it('reclaims space after a large delete and keeps FTS search working', async () => {
    const dir = await tempDir()
    try {
      const db = new ChunkDatabase(join(dir, 'chunks.sqlite'))
      // Fill with enough real text so the file grows past the 8 MB VACUUM
      // threshold, then delete most of it.
      const big = 'reclaimable paragraph content '.repeat(900)
      const docs: KnowledgeChunk[] = []
      for (let d = 0; d < 30; d += 1) {
        for (let i = 0; i < 20; i += 1) {
          docs.push(chunk(`c${d}-${i}`, `d${d}`, 'b1', i, `${big} doc ${d} chunk ${i}`))
        }
      }
      db.putChunks(docs)
      // Small delete: below the threshold → no VACUUM, cheap no-op.
      await db.deleteChunks('d0')
      const small = db.reclaimSpace()
      expect(small.vacuumed).toBe(false)

      // Large delete: most documents go → the threshold is crossed.
      for (let d = 1; d < 28; d += 1) await db.deleteChunks(`d${d}`)
      const outcome = db.reclaimSpace()
      expect(outcome.vacuumed).toBe(true)
      expect(outcome.reclaimedBytes).toBeGreaterThan(0)

      // FTS still answers after the optimize + VACUUM — and EVERY remaining
      // row is reachable through the stable fts_rowid surrogate (a rowid-keyed
      // FTS would silently drop rows once VACUUM renumbers the table).
      const result = await db.lexical('reclaimable', ['b1'], 100)
      expect(result.total).toBe(40) // d28 + d29 remain (d0..d27 deleted)
      expect(result.hits.length).toBe(40)
      expect(result.hits.every(hit => hit.docId === 'd28' || hit.docId === 'd29')).toBe(true)

      // Writes after the rebuild keep the trigger-assigned surrogate unique.
      db.putChunks([
        chunk('c-new', 'd30', 'b1', 0, `${big} doc 30`),
        chunk('c-new2', 'd30', 'b1', 1, `${big} doc 30 again`),
      ])
      const after = await db.lexical('doc 30', ['b1'], 10)
      expect(after.hits.length).toBeGreaterThan(0)
      await db.deleteChunks('d30')
      // '30' is a 2-char short term: its LIKE filter is relaxed when it
      // eliminates every candidate (Cherry's semantics), so other docs' hits
      // may appear — but the deleted doc's chunks must be gone from both paths.
      const gone = await db.lexical('doc 30', ['b1'], 10)
      expect(gone.hits.some(hit => hit.docId === 'd30')).toBe(false)
      const exact = await db.lexical('reclaimable', ['b1'], 100)
      expect(exact.hits.some(hit => hit.docId === 'd30')).toBe(false)
      db.close()
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  }, 30_000)
})

describe('shared input memory during upload', () => {
  it('admits stored sources across two bases against one byte budget', async () => {
    const dir = await tempDir(), ctx = new Context()
    ctx.provide('webServer', { register: () => () => {} })
    ctx.provide('storageDomain', { open: async () => fakeDomain() })
    const fiber = await ctx.plugin(KnowledgeService, { ...TEST_CONFIG, chunkStorePath: join(dir, 'chunks.sqlite') })
    const service = ctx.get('knowledge') as KnowledgeService
    const { sourceBufferBudget } = await import('../src/knowledge/source-files.js')
    const text = 'a small upload for the read gate'
    const hold = await sourceBufferBudget.acquire(sourceBufferBudget.limit - Buffer.byteLength(text))
    let allow!: () => void
    const gate = new Promise<void>(resolve => { allow = resolve })
    try {
      const store = (service as unknown as { requireStore(): import('../src/knowledge/store.js').Store }).requireStore()
      const read = store.raw!.read.bind(store.raw!)
      let active = 0, peak = 0
      const reads = vi.spyOn(store.raw!, 'read').mockImplementation(async (...args) => {
        peak = Math.max(peak, ++active)
        try { await gate; return await read(...args) } finally { active-- }
      })
      for (const name of ['first', 'second']) {
        const base = await service.createBase({ name })
        await service.addFileDocument({ baseId: base.id, fileName: name + '.md', contentBase64: Buffer.from(text).toString('base64') })
      }
      await vi.waitFor(() => expect(active).toBe(1))
      allow()
      await service.waitForIdle()
      expect(reads).toHaveBeenCalledTimes(2)
      expect(peak).toBe(1)
    } finally {
      hold(); allow()
      await fiber.dispose()
      await rm(dir, { recursive: true, force: true })
    }
  })
})

describe('KnowledgeService restart', () => {
  it('reapplies persisted runtime overrides (cache dir + HF mirror) on a fresh start without an explicit save', async () => {
    const dir = await tempDir()
    try {
      vi.stubEnv('DSH_HOME', dir)
      const domain = fakeDomain()
      const facility = { open: async () => domain }
      const mount = async () => {
        const ctx = new Context()
        ctx.provide('webServer', { routes: [], register: () => () => {} })
        ctx.provide('storageDomain', facility)
        const fiber = await ctx.plugin(KnowledgeService, { ...TEST_CONFIG, chunkStorePath: join(dir, 'chunks.sqlite') })
        return { service: ctx.get('knowledge') as KnowledgeService, fiber }
      }

      // First "run": mount, save runtime overrides, tear down.
      const first = await mount()
      const modelsDir = join(dir, 'models')
      await first.service.setConfig({ localModelCacheDir: modelsDir, hfEndpoint: 'https://hf-mirror.com' })
      await first.fiber.dispose()

      // Second "run" on the same domain — the restart scenario. The saved
      // overrides must be live again from the first request: model checks use
      // the restored cache dir, downloads use the restored mirror.
      const { localModelCacheDir, getHfEndpoint } = await import('../src/knowledge/embed.js')
      const second = await mount()
      try {
        expect(withNativeOwner(second.service[nativeOwner], localModelCacheDir)).toBe(resolve(modelsDir))
        expect(withNativeOwner(second.service[nativeOwner], getHfEndpoint)).toBe('https://hf-mirror.com')
        expect(second.service.getConfig().localModelCacheDir).toBe(resolve(modelsDir))
      } finally {
        await second.fiber.dispose()
      }
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
})

describe('directory sync lifecycle', () => {
  it.each(['source', 'base'] as const)('persists the interval across restart and stops its timer on %s deletion', async target => {
    const dir = await tempDir()
    const source = join(dir, 'published')
    await mkdir(source)
    const domain = fakeDomain()
    const mount = async () => {
      const ctx = new Context()
      ctx.provide('webServer', { register: () => () => {} })
      ctx.provide('storageDomain', { open: async () => domain })
      const fiber = await ctx.plugin(KnowledgeService, { ...TEST_CONFIG, chunkStorePath: join(dir, 'chunks.sqlite'), localModelCacheDir: join(dir, 'models') })
      return { fiber, service: ctx.get('knowledge') as KnowledgeService }
    }
    let current = await mount()
    try {
      const base = await current.service.createBase({ name: 'scheduled wiki' })
      const imported = await current.service.importDirectoryTree(base.id, source)
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
      await current.service.setDirectorySyncInterval(imported.sourceId, 5)
      const oldScan = vi.spyOn(current.service, 'reindexDocument').mockResolvedValue(current.service.getDocument(imported.sourceId) as KnowledgeDocument)
      await current.fiber.dispose()
      current = await mount()
      expect(current.service.getDocument(imported.sourceId).syncIntervalMinutes).toBe(5)
      const scan = vi.spyOn(current.service, 'reindexDocument').mockResolvedValue(current.service.getDocument(imported.sourceId) as KnowledgeDocument)
      await vi.advanceTimersByTimeAsync(300_000)
      expect(oldScan).not.toHaveBeenCalled()
      expect(scan).toHaveBeenCalledExactlyOnceWith(imported.sourceId, { scheduleCurrent: expect.any(Function) })
      if (target === 'source') {
        const store = (current.service as unknown as { store: Store }).store
        vi.spyOn(store, 'deleteDocument').mockRejectedValueOnce(new Error('row rejected'))
        await expect(current.service.deleteDocument(imported.sourceId)).rejects.toThrow('row rejected')
        await vi.advanceTimersByTimeAsync(300_000)
        expect(scan).toHaveBeenCalledTimes(2)
        await current.service.deleteDocument(imported.sourceId)
      } else {
        vi.spyOn(domain.table('bases'), 'delete').mockRejectedValueOnce(new Error('catalog rejected'))
        await expect(current.service.deleteBase(base.id)).rejects.toThrow('catalog rejected')
        expect(current.service.getDefaultBaseId()).toBe(base.id)
        await vi.advanceTimersByTimeAsync(300_000)
        expect(scan).toHaveBeenCalledTimes(2)
        await current.service.deleteBase(base.id)
      }
      scan.mockClear()
      await vi.advanceTimersByTimeAsync(600_000)
      expect(scan).not.toHaveBeenCalled()
    } finally {
      vi.useRealTimers()
      await current.fiber.dispose()
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('validates sync settings through the real HTTP route', async () => {
    const dir = await tempDir()
    const ctx = new Context()
    ctx.provide('webServer', { register: () => () => {} })
    const fiber = await ctx.plugin(KnowledgeService, TEST_CONFIG)
    const service = ctx.get('knowledge') as KnowledgeService
    const route = knowledgeRoute(service)
    const server = createServer((request, response) => { void route.handler(request, response) })
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    const port = (server.address() as { port: number }).port
    try {
      const base = await service.createBase({ name: 'settings' })
      const source = await service.createDirectory(base.id, 'uploaded')
      const url = `http://127.0.0.1:${port}/knowledge/documents/${source.id}/sync-settings`
      const put = (intervalMinutes: unknown) => fetch(url, { method: 'PUT', headers: { 'content-type': 'application/json', 'x-dsh-knowledge-management': '1' }, body: JSON.stringify({ intervalMinutes }) })
      expect((await put(1)).status).toBe(400)
      expect((await put('5')).status).toBe(400)
      expect((await put(5)).status).toBe(409)
      await service.setBaseSourcePath(base.id, source.id, dir)
      expect(await (await put(15)).json()).toEqual({ ok: true, value: { intervalMinutes: 15 } })
      expect(service.getDocument(source.id).syncIntervalMinutes).toBe(15)
      expect(await (await put(0)).json()).toEqual({ ok: true, value: { intervalMinutes: 0 } })
    } finally {
      await new Promise<void>(resolve => server.close(() => resolve()))
      await fiber.dispose()
      await rm(dir, { recursive: true, force: true })
    }
  })
})

describe('local-path import source tracking', () => {
  const decode = (bytes: Uint8Array | null): string => bytes !== null ? new TextDecoder().decode(bytes) : ''
  const teardowns = new WeakMap<KnowledgeService, () => Promise<void>>()
  const mount = async (dir: string, domain = fakeDomain()): Promise<KnowledgeService> => {
    const ctx = new Context()
    ctx.provide('webServer', { routes: [], register: () => () => {} })
    ctx.provide('storageDomain', { open: async () => domain })
    const fiber = await ctx.plugin(KnowledgeService, { ...TEST_CONFIG, chunkStorePath: join(dir, 'chunks.sqlite') })
    const service = ctx.get('knowledge') as KnowledgeService
    teardowns.set(service, async () => { await fiber.dispose() })
    return service
  }
  const closeStore = async (service: KnowledgeService): Promise<void> => {
    await teardowns.get(service)?.()
    teardowns.delete(service)
  }
  const storeOf = (service: KnowledgeService): Store =>
    (service as unknown as { store: Store }).store

  it.each(['rename', 'delete'])('finishes interrupted group %s after reopening the store', async mode => {
    const dir = await tempDir()
    const domain = fakeDomain()
    let service = await mount(dir, domain)
    try {
      await service.createBase({ name: 'one', group: 'old' })
      await service.createBase({ name: 'two', group: 'old' })
      const store = storeOf(service)
      const patch = store.patchBase.bind(store)
      vi.spyOn(store, 'patchBase').mockImplementationOnce(patch).mockRejectedValueOnce(new Error('interrupted'))
      const move = mode === 'rename' ? service.renameGroup('old', 'new') : service.deleteGroup('old')
      await expect(move).rejects.toThrow('interrupted')
      for (const base of store.listBases()) if (base.group) expect(store.getGroups()).toContain(base.group)
      await closeStore(service)
      service = await mount(dir, domain)
      const target = mode === 'rename' ? 'new' : undefined
      expect(service.listGroups()).toEqual(target ? [target] : [])
      expect(service.listBases().map(base => base.group)).toEqual([target, target])
    } finally { await closeStore(service); await rm(dir, { recursive: true, force: true }) }
  })

  it.each([0, 1])('reopens despite locked private material with %i other documents', async remaining => {
    const dir = await tempDir()
    const domain = fakeDomain()
    let service = await mount(dir, domain)
    const locked = vi.spyOn(RawFileStorage.prototype, 'delete')
    try {
      const { id: baseId } = await service.createBase({ name: 'cleanup' })
      const upload = await service.addFileDocument({ baseId, fileName: 'a.txt', contentBase64: Buffer.from('original').toString('base64') })
      await service.waitForIdle()
      const store = storeOf(service)
      const path = store.getDocument(upload.id)!.rawFilePath!
      const unrelated = await store.raw!.write(baseId, 'unrelated', '.txt', Buffer.from('other'))
      if (remaining) await service.addTextDocument({ baseId, title: 'keep', content: 'still searchable' })
      locked.mockRejectedValue(Object.assign(new Error('file locked'), { code: 'EBUSY' }))
      await service.deleteDocument(upload.id)
      expect(await store.raw!.read(path)).toBeTruthy()
      await closeStore(service)
      service = await mount(dir, domain)
      expect(service.listDocuments(baseId)).toHaveLength(remaining)
      if (remaining) expect((await service.search({ baseId, query: 'searchable' })).hits).toHaveLength(1)
      expect(await storeOf(service).raw!.read(path)).toBeTruthy()
      await closeStore(service)
      locked.mockRestore()
      service = await mount(dir, domain)
      expect(await storeOf(service).raw!.read(path)).toBeNull()
      if (!remaining) expect(await storeOf(service).raw!.read(unrelated)).toBeTruthy()
      expect((storeOf(service) as unknown as { chunkDb: ChunkDatabase }).chunkDb.documentRemovals()).toEqual([])
    } finally { locked.mockRestore(); await closeStore(service); await rm(dir, { recursive: true, force: true }) }
  })

  it('credits a removed base once even if its second row batch fails', async () => {
    const dir = await tempDir()
    const domain = fakeDomain()
    let service = await mount(dir, domain)
    try {
      const { id: baseId } = await service.createBase({ name: 'partial cleanup' })
      const store = storeOf(service)
      const ledger = (await service.beginStorageQuota('alice'))!
      await service.addTextDocument({ baseId, title: 'charged', content: 'charged document' }, ledger)
      for (let i = 0; i < 128; i++) await service.createDirectory(baseId, 'folder ' + i)
      expect(ledger.usedBytes).toBeGreaterThan(0)
      const db = (store as unknown as { chunkDb: ChunkDatabase }).chunkDb
      vi.spyOn(db, 'deleteDocumentRows').mockImplementationOnce(db.deleteDocumentRows.bind(db))
        .mockImplementationOnce(() => { throw new Error('second row batch') })
      await expect(service.deleteBase(baseId)).rejects.toThrow('second row batch')
      expect(service.getDefaultBaseId()).toBeUndefined()
      expect(store.getBase(baseId)).toBeUndefined()
      expect(ledger.usedBytes).toBe(0)
      await closeStore(service)
      service = await mount(dir, domain)
      expect(storeOf(service).listDocuments(baseId)).toEqual([])
      expect((await service.beginStorageQuota('alice'))!.usedBytes).toBe(0)
    } finally { await closeStore(service); await rm(dir, { recursive: true, force: true }) }
  })

  it('uses the target format through reparse and preserves the chosen link title', async () => {
    const dir = await tempDir()
    const service = await mount(dir)
    try {
      const base = await service.createBase({ name: 'alias' })
      const target = join(dir, 'page.html'), alias = join(dir, 'notes.txt')
      await writeFile(target, '<h1>Heading</h1><p>Original content</p>')
      await symlink(target, alias)
      await service.importFileFromPath(base.id, alias)
      const id = service.listDocuments(base.id)[0]!.id
      const original = storeOf(service).getDocument(id)!
      expect(original).toMatchObject({ title: 'notes.txt', fileName: 'page.html', sourcePath: await realpath(target) })
      expect(original.rawText).toContain('Heading')
      expect(original.rawText).not.toContain('<h1>')
      await service.reindexDocument(id, { mode: 'reparse' })
      expect(storeOf(service).getDocument(id)).toMatchObject({
        title: original.title, fileName: original.fileName, rawText: original.rawText, sourceHash: original.sourceHash,
      })
      const binary = join(dir, 'archive.zip'), disguised = join(dir, 'archive.txt')
      await writeFile(binary, 'unsupported')
      await symlink(binary, disguised)
      await expect(service.importFileFromPath(base.id, disguised)).rejects.toThrow('Unsupported knowledge file type')
      expect(service.listDocuments(base.id)).toHaveLength(1)
    } finally { await closeStore(service); await rm(dir, { recursive: true, force: true }) }
  })

  it('keeps the path placeholder charge when extracted metadata fails to persist', async () => {
    const dir = await tempDir()
    const service = await mount(dir)
    try {
      const base = await service.createBase({ name: 'retained' })
      const ledger = (await service.beginStorageQuota('alice'))!
      const source = join(dir, 'notes.txt'), bytes = Buffer.from('Retained source bytes.')
      await writeFile(source, bytes)
      const store = storeOf(service), put = store.putDocument.bind(store)
      vi.spyOn(store, 'putDocument').mockImplementation(async row => {
        if (row.rawText !== undefined) throw new MetadataWriteError(new Error('disk busy'))
        await put(row)
      })
      await expect(service.importFileFromPath(base.id, source, 'alice')).rejects.toMatchObject({ name: 'MetadataWriteError' })
      const [doc] = store.listDocuments(base.id)
      expect(doc).toMatchObject({ incomplete: true, quotaUserId: 'alice', quotaChargedBytes: 512 + bytes.length })
      expect(ledger.usedBytes).toBe(512 + bytes.length)
      await service.deleteDocument(doc!.id)
      expect(ledger.usedBytes).toBe(0)
    } finally { await closeStore(service); await rm(dir, { recursive: true, force: true }) }
  })

  it.each(['path', 'upload'])('reports a failed explicit %s reparse and preserves the published evidence', async kind => {
    const dir = await tempDir()
    const service = await mount(dir, fakeDomain())
    try {
      const { id: baseId } = await service.createBase({ name: 'strict reparse' })
      const path = join(dir, 'evidence.txt')
      const content = 'The previous evidence'
      await writeFile(path, content)
      if (kind === 'path') await service.importFileFromPath(baseId, path)
      else await service.addFileDocument({ baseId, fileName: 'evidence.txt', contentBase64: Buffer.from(content).toString('base64') })
      await service.waitForIdle()
      const id = service.listDocuments(baseId)[0]!.id
      const old = storeOf(service).getDocument(id)!
      if (kind === 'path') await writeFile(path, 'changed evidence')
      const parser = vi.spyOn(service as unknown as { extractDocumentText(): Promise<unknown> }, 'extractDocumentText')
        .mockRejectedValueOnce(new Error('unreadable source'))
      await expect(service.reindexDocument(id, { mode: 'reparse' })).rejects.toThrow('unreadable source')
      expect(parser).toHaveBeenCalledTimes(1)
      expect(storeOf(service).getDocument(id)).toEqual(old)
      expect(service.listChunks(id)[0]?.text).toContain(content)
      await expect(service.reindexDocument(id, { mode: 'rechunk' })).resolves.toMatchObject({ rawText: content })
    } finally { await closeStore(service); await rm(dir, { recursive: true, force: true }) }
  })

  it.each([true, false])('preserves simultaneous folder edits (rename first %s)', async renameFirst => {
    const dir = await tempDir()
    const service = await mount(dir, fakeDomain())
    try {
      const path = join(dir, 'schedule-rename')
      await mkdir(path)
      const base = await service.createBase({ name: 'scheduled' })
      const { sourceId } = await service.importDirectoryTree(base.id, path)
      const rename = () => service.renameDocument(sourceId, 'Changed')
      const schedule = () => service.setDirectorySyncInterval(sourceId, 5)
      await Promise.all(renameFirst ? [rename(), schedule()] : [schedule(), rename()])
      expect(storeOf(service).getDocument(sourceId)).toMatchObject({ title: 'Changed', syncIntervalMinutes: 5, syncApproved: true })
    } finally {
      await closeStore(service)
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('rejects a schedule edit during a paused scan without applying it on resume', async () => {
    const dir = await tempDir()
    const service = await mount(dir, fakeDomain())
    let release!: () => void
    const hold = new Promise<void>(resolve => { release = resolve })
    try {
      const path = join(dir, 'schedule-edit')
      await mkdir(path)
      const base = await service.createBase({ name: 'scheduled' })
      const root = await service.importDirectoryTree(base.id, path)
      const internal = service as unknown as { withDirectorySyncLock(id: string, fn: () => Promise<void>): Promise<void> }
      const scan = internal.withDirectorySyncLock(base.id, () => hold)
      await service.pauseAllProcessing()
      await expect(service.setDirectorySyncInterval(root.sourceId, 15)).rejects.toThrow(/folder operation/)
      release()
      await scan
      await service.resumeAllProcessing()
      expect(service.getDocument(root.sourceId).syncIntervalMinutes ?? 0).toBe(0)
      await service.setDirectorySyncInterval(root.sourceId, 5)
      expect(service.getDocument(root.sourceId).syncIntervalMinutes).toBe(5)
    } finally {
      release()
      await closeStore(service)
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('drops a scheduled scan disabled while processing was paused, even after re-enabling', async () => {
    const dir = await tempDir()
    const service = await mount(dir, fakeDomain())
    try {
      const path = join(dir, 'scheduled')
      await mkdir(path)
      await writeFile(join(path, 'keep.txt'), 'retained')
      const base = await service.createBase({ name: 'scheduled' })
      const root = await service.importDirectoryTree(base.id, path)
      await rm(join(path, 'keep.txt'))
      await service.pauseAllProcessing()
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
      await service.setDirectorySyncInterval(root.sourceId, 5)
      const scan = vi.spyOn(service, 'reindexDocument')
      await vi.advanceTimersByTimeAsync(300_000)
      await service.setDirectorySyncInterval(root.sourceId, 0)
      await service.setDirectorySyncInterval(root.sourceId, 5)
      await service.resumeAllProcessing()
      await new Promise(resolve => setImmediate(resolve))
      expect(scan).not.toHaveBeenCalled()
      expect(service.listDocuments(base.id).some(row => row.fileName === 'keep.txt')).toBe(true)
    } finally {
      vi.useRealTimers()
      await closeStore(service)
      await rm(dir, { recursive: true, force: true })
    }
  })

  it.each(['manual', 'scheduled', 'bulk'])('checks owner quota for new files on a %s scan of a manually bound folder', async mode => {
    const dir = await tempDir()
    const service = await mount(dir, fakeDomain())
    try {
      const path = join(dir, 'manual-root')
      await mkdir(path)
      const base = await service.createBase({ name: 'manual', config: { ownerId: 'alice' } })
      const root = await service.createDirectory(base.id, 'manual')
      await service.setBaseSourcePath(base.id, root.id, path)
      await writeFile(join(path, 'extra.txt'), 'new subscription')
      service.setUserControls('alice', { storageLimitBytes: 513 })
      if (mode === 'manual') await service.reindexDocument(root.id)
      else if (mode === 'bulk') await service.reindexDocuments([root.id])
      else {
        await service.setDirectorySyncInterval(root.id, 5)
        await (service as unknown as { directorySyncScheduler: { sync(id: string, current: () => boolean): Promise<unknown> } }).directorySyncScheduler.sync(root.id, () => true)
      }
      expect(service.listDocuments(base.id)).toHaveLength(1)
      expect(storeOf(service).getDocument(root.id)?.lastDirectorySync?.failed).toBe(1)
      service.setUserControls('alice', { storageLimitBytes: 100_000 })
      expect((await service.reindexDocument(root.id)).sync?.created).toBe(1)
      const file = service.listDocuments(base.id).find(doc => doc.sourceType === 'file')!
      expect(storeOf(service).getDocument(file.id)?.quotaUserId).toBe('alice')
    } finally { await closeStore(service); await rm(dir, { recursive: true, force: true }) }
  })

  it('charges new files to the original directory operator after restore and restart', async () => {
    const dir = await tempDir(), domain = fakeDomain()
    let service = await mount(dir, domain)
    try {
      const path = join(dir, 'source')
      await mkdir(path)
      await writeFile(join(path, 'first.txt'), 'first article')
      const source = await service.createBase({ name: 'original', config: { ownerId: 'alice' } })
      await service.importDirectoryTree(source.id, path, undefined, 'bob')
      const initial = (await service.beginStorageQuota('bob'))!.usedBytes
      const copy = await service.restoreBase(source.id, 'copy')
      const root = service.listDocuments(copy.id).find(doc => doc.sourceType === 'directory')!
      await closeStore(service)
      service = await mount(dir, domain)
      expect((await service.beginStorageQuota('bob'))!.usedBytes).toBe(initial)
      await writeFile(join(path, 'second.txt'), 'new article')
      service.setUserControls('bob', { storageLimitBytes: initial })
      const denied = await service.reindexDocument(root.id)
      expect(denied.sync!.failed).toBeGreaterThan(0)
      expect(service.listDocuments(copy.id)).toHaveLength(2)
      service.setUserControls('bob', { storageLimitBytes: initial + 100_000 })
      const accepted = await service.reindexDocument(root.id)
      expect(accepted.sync!.created).toBe(1)
      const second = service.listDocuments(copy.id).find(doc => doc.title === 'second.txt')!
      expect(storeOf(service).getDocument(second.id)).toMatchObject({ importedBy: 'bob', quotaUserId: 'bob' })
    } finally { await closeStore(service); await rm(dir, { recursive: true, force: true }) }
  })

  it('restores converged paths and retains the owner charge through another importer and restart', async () => {
    const dir = await tempDir(), domain = fakeDomain()
    let service = await mount(dir, domain)
    try {
      const source = await service.createBase({ name: 'original', config: { ownerId: 'alice' } })
      const a = join(dir, 'a.txt'), b = join(dir, 'b.txt')
      await writeFile(a, 'same bytes')
      await writeFile(b, 'different')
      for (const path of [a, b]) await service.importFileFromPath(source.id, path)
      await writeFile(b, 'same bytes')
      await service.importFileFromPath(source.id, b)
      const store = storeOf(service)
      const commit = store.commitDocumentGeneration.bind(store)
      let ledger: Awaited<ReturnType<typeof service.beginStorageQuota>>
      vi.spyOn(store, 'commitDocumentGeneration').mockImplementation(async (...args) => {
        await commit(...args)
        ledger ??= await service.beginStorageQuota('alice')
      })
      const copy = await service.restoreBase(source.id, 'copy')
      expect(service.listDocuments(copy.id)).toHaveLength(2)
      const actual = async () => (await service.usageOverview()).users.find(user => user.userId === 'alice')!.storageBytes
      expect(ledger!.usedBytes).toBe(await actual())
      await writeFile(a, 'expanded article '.repeat(150))
      await service.importFileFromPath(copy.id, a, 'bob')
      const total = await actual()
      expect(ledger!.usedBytes).toBe(total)
      expect((await service.beginStorageQuota('bob'))!.usedBytes).toBe(0)
      await closeStore(service)
      service = await mount(dir, domain)
      expect((await service.beginStorageQuota('alice'))!.usedBytes).toBe(total)
      expect((await service.beginStorageQuota('bob'))!.usedBytes).toBe(0)
    } finally { await closeStore(service); await rm(dir, { recursive: true, force: true }) }
  })

  it('retries a failed original-file measurement without caching a smaller quota baseline', async () => {
    const dir = await tempDir(), domain = fakeDomain()
    let service = await mount(dir, domain)
    try {
      const { id: baseId } = await service.createBase({ name: 'measurement', config: { ownerId: 'alice' } })
      const bytes = Buffer.from('原始资料内容'.repeat(100))
      await service.addFileDocument({ baseId, fileName: 'notes.txt', contentBase64: bytes.toString('base64') },
        await service.beginStorageQuota('alice'))
      await service.waitForIdle()
      const charged = (await service.beginStorageQuota('alice'))!.usedBytes
      await closeStore(service)
      service = await mount(dir, domain)
      const stat = vi.spyOn(storeOf(service).raw!, 'size')
      const fault = Object.assign(new Error('disk busy'), { code: 'EIO' })
      stat.mockRejectedValueOnce(fault)
      await expect(service.beginStorageQuota('alice')).rejects.toThrow(StorageUnavailableError)
      stat.mockRejectedValueOnce(fault)
      await expect(service.usageOverview()).rejects.toThrow(StorageUnavailableError)
      expect((await service.beginStorageQuota('alice'))!.usedBytes).toBe(charged)
      expect((await service.usageOverview()).users.find(u => u.userId === 'alice')!.storageBytes).toBe(charged)
    } finally { await closeStore(service); await rm(dir, { recursive: true, force: true }) }
  })

  it.each([true, false])('settles restored multibyte originals even if later publication fails (paid %s)', async paid => {
    const dir = await tempDir()
    const domain = fakeDomain()
    let service = await mount(dir, domain)
    try {
      const { id: baseId } = await service.createBase({ name: 'restored size', config: { ownerId: 'alice' } })
      const bytes = Buffer.from('原始资料内容'.repeat(30))
      const { id } = await service.addFileDocument({ baseId, fileName: 'notes.txt', contentBase64: bytes.toString('base64') },
        paid ? await service.beginStorageQuota('alice') : undefined)
      await service.waitForIdle()
      const first = storeOf(service)
      await first.raw!.delete(first.getDocument(id)!.rawFilePath!)
      await closeStore(service)
      service = await mount(dir, domain)
      const ledger = (await service.beginStorageQuota('alice'))!
      const before = ledger.usedBytes
      const store = storeOf(service)
      vi.spyOn(store, 'commitDocumentGeneration').mockRejectedValueOnce(new Error('disk busy'))
      await expect(service.reindexDocument(id)).rejects.toThrow('disk busy')
      expect(ledger.usedBytes).toBe(before + bytes.length - bytes.toString().length)
      expect(ledger.usedBytes).toBe((await service.usageOverview()).users.find(user => user.userId === 'alice')!.storageBytes)
      await service.deleteDocument(id)
      expect(ledger.usedBytes).toBe(0)
    } finally { await closeStore(service); await rm(dir, { recursive: true, force: true }) }
  })

  it.each(['text', 'chunks'])('credits a smaller %s marker when the sidecar stat stops working', async stage => {
    const dir = await tempDir()
    const service = await mount(dir)
    try {
      const { id: baseId } = await service.createBase({ name: 'quota', config: { ownerId: 'alice' } })
      const store = storeOf(service)
      const ledger = (await service.beginStorageQuota('alice'))!
      const bytes = Buffer.alloc(1024 * 1024, 65)
      vi.spyOn(service as unknown as { extractDocumentText(): Promise<unknown> }, 'extractDocumentText')
        .mockImplementationOnce(async () => {
          const stat = vi.spyOn(store.raw!, 'size').mockResolvedValue(null)
          if (stage === 'chunks') stat.mockResolvedValueOnce(bytes.length)
          return { text: 'saved text', parsed: { blocks: [] } }
        })
      const { id } = await service.addFileDocument({ baseId, fileName: 'tiny.pdf', contentBase64: bytes.toString('base64') }, ledger)
      await service.waitForIdle()
      const doc = store.getDocument(id)!
      expect(doc.chunkCount, doc.embeddingError).toBe(1)
      expect(ledger.usedBytes).toBe(doc.quotaChargedBytes)
      expect(ledger.usedBytes).toBeLessThan(bytes.length)
      await service.deleteDocument(id)
      expect(ledger.usedBytes).toBe(0)
    } finally { await closeStore(service); await rm(dir, { recursive: true, force: true }) }
  })

  it('accounts for an exempt folder and retained failed upload through manual recovery and deletion', async () => {
    const dir = await tempDir()
    const service = await mount(dir)
    try {
      const { id: baseId } = await service.createBase({ name: 'admin', config: { ownerId: 'alice' } })
      service.setUserControls('alice', { storageLimitBytes: 1 })
      const ledger = (await service.beginStorageQuota('alice'))!
      const usage = async () => (await service.usageOverview()).users.find(u => u.userId === 'alice')!.storageBytes
      const folder = await service.createDirectory(baseId, 'manual')
      expect(ledger.usedBytes).toBe(512)
      vi.spyOn(service as unknown as { extractDocumentText(): Promise<unknown> }, 'extractDocumentText')
        .mockRejectedValueOnce(new Error('temporary failure'))
      const upload = await service.addFileDocument({ baseId, parentDirectoryId: folder.id, fileName: 'notes.txt',
        contentBase64: Buffer.from('retry this please').toString('base64') })
      await service.waitForIdle()
      expect(storeOf(service).getDocument(upload.id)?.errorCode).toBe('parse_failed')
      expect(ledger.usedBytes).toBeGreaterThan(1024)
      expect(ledger.usedBytes).toBe(await usage())
      await service.reindexDocument(upload.id)
      expect(ledger.usedBytes).toBe(await usage())
      await service.deleteDocument(folder.id, { recursive: true })
      expect(ledger.usedBytes).toBe(0)
      expect(await usage()).toBe(0)
    } finally { await closeStore(service); await rm(dir, { recursive: true, force: true }) }
  })

  it('keeps the requested record in hybrid results when other records have the exact action wording', async () => {
    const dir = await tempDir()
    const service = await mount(dir)
    onTestFinished(async () => { await closeStore(service); await rm(dir, { recursive: true, force: true }) })
    // The receipt uses different words. A vector search alone prefers the other policies.
    vi.stubGlobal('fetch', vi.fn(async (_url, init) => {
      const { input } = JSON.parse(init.body)
      return Response.json({ data: input.map((line: string, index: number) => ({
        index, embedding: line.includes('handed over') ? [0, 1] : [1, 0],
      })) })
    }))
    onTestFinished(() => { vi.unstubAllGlobals() })
    const { id: baseId } = await service.createBase({ name: 'Facilities', config: { embeddingProvider: 'openai',
      embeddingBaseUrl: 'https://fixture.test', embeddingModel: 'fixture' } })
    const target = await service.addTextDocument({ baseId, title: 'Receipt', content: 'XR-540 was handed over on June 5.' })
    for (let i = 0; i < 9; i++) {
      await service.addTextDocument({ baseId, title: 'Schedule ' + i, content: 'XR-' + (5400 + i) + ' handover date.' })
    }
    const query = 'XR-540 handover date'
    const result = await service.search({ query, baseId, mode: 'hybrid', topK: 3 }, { focus: false })
    expect(result.retrieval?.vector.succeeded).toBe(true)
    expect(result.hits[0]?.docId).toBe(target.id)
    expect(result.hits).toHaveLength(3)
  })

  it('drops retired lexical passages while a hybrid query is waiting for its vector', async () => {
    const dir = await tempDir()
    const service = await mount(dir)
    onTestFinished(async () => { await closeStore(service); await rm(dir, { recursive: true, force: true }) })
    const send = vi.fn(async () => Response.json({ data: [{ embedding: [1, 0] }] }))
    vi.stubGlobal('fetch', send)
    onTestFinished(() => { vi.unstubAllGlobals() })
    const { id: baseId } = await service.createBase({ name: 'revision race', config: { embeddingProvider: 'openai',
      embeddingBaseUrl: 'https://revision.test', embeddingModel: 'fixture' } })
    const { id } = await service.addTextDocument({ baseId, title: 'policy', content: 'retired passage with an amount' })
    const old = service.listChunks(id)[0]!
    let release!: () => void
    const pending = new Promise<void>(resolve => { release = resolve })
    send.mockImplementationOnce(async () => { await pending; return Response.json({ data: [{ embedding: [1, 0] }] }) })
    const search = service.search({ baseId, mode: 'hybrid', query: 'retired' })
    try {
      await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(2))
      const store = (service as unknown as { store: Store }).store
      const doc = store.getDocument(id)!
      await store.commitDocumentGeneration({ ...doc, rawText: 'current text', updatedAt: Date.now() + 1 },
        [{ ...old, id: 'new-chunk', text: 'current text' }])
    } finally { release() }
    const hits = (await search).hits
    expect(hits.map(hit => hit.chunkId)).toEqual(['new-chunk'])
    expect(hits[0]?.text).toBe('current text')
  })

  it('resumes the accepted processor job for a withheld first Graph item after shutdown', async () => {
    const dir = await tempDir()
    const domain = fakeDomain()
    let service = await mount(dir, domain)
    const remote = vi.spyOn(await import('../src/knowledge/mineru-local.js'), 'extractWithMineruLocal')
      .mockImplementationOnce(async (_bytes, _name, _settings, options) => {
        options?.onProgress?.({ stage: 'queued', jobId: 'job-1' })
        ;(service as unknown as { shutdown: AbortController }).shutdown.abort()
        throw new DOMException('stopped', 'AbortError')
      })
      .mockRejectedValueOnce(Object.assign(new Error('fixture finished'), { code: 'job_lost' }))
    try {
      const { id: baseId } = await service.createBase({ name: 'drive' })
      await service.renameBase(baseId, { config: { documentProcessorProvider: 'mineru-local', sharepoint: { target: 'drive', driveId: 'drive' } } })
      const sync = () => (service as unknown as { sharePointHost(id: string, drive: string): import('../src/knowledge/sharepoint.js').SharePointSyncHost })
        .sharePointHost(baseId, 'drive').ingest({ baseId, driveId: 'drive', itemId: 'doc', name: 'a.pdf', relPath: 'a.pdf', bytes: Buffer.from('fixture'), acl: [] })
      await expect(sync()).rejects.toThrow()
      expect(storeOf(service).listDocuments(baseId)).toMatchObject([{ sharePointWithheld: true }])
      await closeStore(service)
      service = await mount(dir, domain)
      await expect(sync()).rejects.toThrow()
      expect(remote).toHaveBeenCalledTimes(2)
      expect(remote.mock.calls[1]![3]?.resumeJobId).toBe('job-1')
      expect(storeOf(service).listDocuments(baseId)).toMatchObject([{ sharePointWithheld: true }])
      await expect(sync()).rejects.toMatchObject({ code: 'job_lost' })
      expect(remote).toHaveBeenCalledTimes(2)
    } finally { remote.mockRestore(); await closeStore(service); await rm(dir, { recursive: true, force: true }) }
  })

  it('accounts for exempt Graph writes and repairs missing or corrupt originals without rebuilding chunks', async () => {
    const dir = await tempDir()
    const service = await mount(dir)
    const store = storeOf(service)
    try {
      const { id: baseId } = await service.createBase({ name: 'drive', config: { ownerId: 'alice' } })
      await service.renameBase(baseId, { config: { sharepoint: { target: 'drive', driveId: 'drive' } } })
      service.setUserControls('alice', { storageLimitBytes: 1 })
      const ledger = (await service.beginStorageQuota('alice'))!
      const host = (service as unknown as { sharePointHost(id: string, drive: string): import('../src/knowledge/sharepoint.js').SharePointSyncHost }).sharePointHost(baseId, 'drive')
      const ingest = (text = 'original') => host.ingest({
        baseId, driveId: 'drive', itemId: 'A', name: 'manual.txt', relPath: 'manual.txt', bytes: Buffer.from(text),
        acl: [{ kind: 'user', principal: 'alice', permission: 'read' }],
      })
      const size = vi.spyOn(store.raw!, 'size')
        .mockRejectedValueOnce(Object.assign(new Error('temporary read failure'), { code: 'EIO' }))
        .mockRejectedValueOnce(Object.assign(new Error('still unavailable'), { code: 'EIO' }))
      const { documentId } = await ingest()
      await expect(service.beginStorageQuota('alice')).rejects.toThrow(/Cannot measure original/)
      size.mockRestore()
      await service.beginStorageQuota('alice')
      const usage = async () => (await service.usageOverview()).users.find(u => u.userId === 'alice')!.storageBytes
      expect(ledger.usedBytes).toBeGreaterThan(1)
      expect(ledger.usedBytes).toBe(await usage())
      const chunks = service.listChunks(documentId)
      for (const mode of ['missing', 'corrupt']) {
        const path = store.getDocument(documentId)!.rawFilePath!
        if (mode === 'missing') await store.raw!.delete(path)
        else await store.raw!.write(baseId, path.slice(baseId.length + 1, -4), '.txt', Buffer.from('bad'))
        expect((await ingest()).action).toBe('unchanged')
        expect(decode((await service.getRawFile(documentId))!.bytes)).toBe('original')
        expect(service.listChunks(documentId)).toEqual(chunks)
        expect(await store.raw!.read(path)).toBeNull()
      }
      await ingest('updated longer document. '.repeat(180))
      expect(ledger.usedBytes).toBe(await usage())
      await store.setConfigOverrides({ chunkSize: 100, chunkOverlap: 10 })
      await service.reindexDocument(documentId, { mode: 'rechunk' })
      expect(store.getDocument(documentId)?.quotaUserId).toBe('alice')
      expect(ledger.usedBytes).toBe(await usage())
      for (const text of ['small', 'updated longer document. '.repeat(240)]) {
        await ingest(text)
        expect(ledger.usedBytes).toBe(await usage())
        expect(store.getDocument(documentId)?.quotaChargedBytes).toBe(ledger.usedBytes)
      }
    } finally {
      await closeStore(service)
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('keeps URL snapshots and chunks together across concurrent refresh, duplicate content, and a write failure', async () => {
    const dir = await tempDir()
    const service = await mount(dir)
    const store = storeOf(service)
    let markdown = '# Notes\n\n`<tag>` and $f(x)$ in the original.'
    const fetchMock = vi.fn(async () => new Response(markdown, { headers: { 'content-type': 'text/plain; charset=utf-8' } }))
    vi.stubGlobal('fetch', fetchMock)
    try {
      const base = await service.createBase({ name: 'URL snapshots' })
      const folder = await service.createDirectory(base.id, 'References')
      const request = { baseId: base.id, parentDirectoryId: folder.id, title: 'Guide.pdf', url: 'https://example.com/wiki.md' }
      const imported = await service.addUrlDocument(request)
      expect(imported.rawText).toBe(markdown)
      const metadata = { fileName: 'Guide.pdf.md', mimeType: 'text/markdown; charset=utf-8' }
      expect(await service.getRawFile(imported.id)).toMatchObject(metadata)
      const download = await service.openRawDownload(imported.id)
      try { expect(download).toMatchObject(metadata) } finally { download?.release() }
      const originalChunks = service.listChunks(imported.id)
      for (const status of [206, 200]) {
        fetchMock.mockResolvedValueOnce(new Response('prefix', { status, headers: {
          'content-type': 'text/markdown', 'content-range': 'bytes 0-5/100',
        } }))
        await expect(service.refreshUrlDocument(imported.id)).rejects.toThrow(/complete document/)
        expect(store.getDocument(imported.id)).toEqual(imported)
        expect(service.listChunks(imported.id)).toEqual(originalChunks)
      }
      const raw = store.raw!
      expect(await raw.listAll()).toEqual([imported.rawFilePath])
      await expect(service.addUrlDocument(request)).rejects.toThrow(/duplicate/)
      expect(await raw.listAll()).toEqual([imported.rawFilePath])

      await service.addTextDocument({ baseId: base.id, title: 'existing', content: 'existing material' })
      markdown = 'existing material'
      await expect(service.refreshUrlDocument(imported.id)).rejects.toThrow(/duplicate/)
      expect(decode(await raw.read(imported.rawFilePath!))).toBe(imported.rawText)
      expect(service.listChunks(imported.id)).toEqual(originalChunks)
      markdown = '# Revised\n\n`<tag>` and $f(y)$.'
      vi.spyOn(store, 'commitDocumentGeneration').mockRejectedValueOnce(new Error('simulated failed commit'))
      await expect(service.refreshUrlDocument(imported.id)).rejects.toThrow('simulated failed commit')
      expect(store.getDocument(imported.id)).toEqual(imported)
      expect(await raw.listAll()).toEqual([imported.rawFilePath])

      fetchMock.mockClear()
      const [a, b] = await Promise.all([service.refreshUrlDocument(imported.id), service.refreshUrlDocument(imported.id)])
      expect(b).toEqual(a)
      expect(a).toMatchObject({ changed: true, title: 'Guide.pdf' })
      expect(fetchMock).toHaveBeenCalledTimes(1)
      const current = store.getDocument(imported.id)!
      expect(current.parentDirectoryId).toBe(folder.id)
      expect(knowledgeDomainSpec.tables.documents.valueSchema.parse(current)).toMatchObject({
        urlTitleOverride: true, urlCheckedAt: expect.any(Number),
      })
      expect(current.rawText).toBe(markdown)
      expect(decode(await raw.read(current.rawFilePath!))).toBe(markdown)
      expect(await raw.listAll()).toEqual([current.rawFilePath])
      expect(service.listChunks(imported.id).some(chunk => chunk.text.includes('f(y)'))).toBe(true)
      markdown = '# Third revision\n\nUpdated again — café.'
      await service.refreshUrlDocument(imported.id)
      expect(decode((await service.getRawFile(imported.id))!.bytes)).toBe(markdown)
      await service.reindexDocument(imported.id)
      expect(decode((await service.getRawFile(imported.id))!.bytes)).toBe(markdown)
      expect(store.getDocument(imported.id)?.rawText).toBe(markdown)
    } finally {
      vi.unstubAllGlobals()
      await closeStore(service)
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('keeps live and staged raw files without loading staged vectors', async () => {
    const dir = await tempDir()
    const service = await mount(dir)
    const store = storeOf(service)
    try {
      const base = await service.createBase({ name: 'snapshot pins' })
      const doc = await service.addTextDocument({ baseId: base.id, title: 'Notes', content: 'snapshot content' })
      const raw = store.raw!
      const bytes = new TextEncoder().encode('saved source')
      const live = await raw.write(base.id, doc.id, '.md', bytes)
      const staged = await raw.write(base.id, 'candidate', '.md', bytes)
      const orphan = await raw.write(base.id, 'unused', '.md', bytes)
      await store.putDocument({ ...doc, rawFilePath: live })
      await store.stageDocumentGeneration({ ...doc, rawFilePath: staged }, store.listChunksByDoc(doc.id))
      const reads = vi.spyOn(store, 'getStagedDocumentGeneration')
      expect(await store.reconcileOrphanRaws()).toBe(1)
      expect(reads).not.toHaveBeenCalled()
      expect(await raw.read(orphan)).toBeNull()
      await expect(raw.deleteBase('')).rejects.toThrow(/base id/)
      expect((await raw.listAll()).sort()).toEqual([live, staged].sort())
    } finally {
      await closeStore(service)
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('rolls back the marker when a newer candidate cannot replace the staged source', async () => {
    const dir = await tempDir()
    const service = await mount(dir)
    try {
      const base = await service.createBase({ name: 'atomic rebuild' })
      const source = join(dir, 'original.md')
      await writeFile(source, 'original file')
      await service.importFromPath(base.id, source)
      const store = storeOf(service)
      const doc = store.listDocuments(base.id)[0]!
      const candidate = (name: string) => ({ ...doc, sourcePath: join(dir, name), fileName: name, rawText: name })
      const marker = { ...doc, incomplete: true, updatedAt: 100 }
      await store.putDocument(marker, candidate('B.md'))
      const { DatabaseSync } = await import('node:sqlite')
      const disk = new DatabaseSync(join(dir, 'chunks.sqlite'))
      try {
        disk.exec("CREATE TRIGGER interrupt_stage BEFORE INSERT ON document_generation_stage BEGIN SELECT RAISE(ABORT, 'stage interrupted'); END")
        const next = { ...marker, updatedAt: 200 }
        await expect(store.putDocument(next, candidate('C.md'))).rejects.toThrow(/stage interrupted/)
        expect(store.getDocument(doc.id)?.updatedAt).toBe(100)
        expect(store.getStagedDocument(doc.id)?.fileName).toBe('B.md')
        disk.exec('DROP TRIGGER interrupt_stage')
        await store.putDocument(next, candidate('C.md'))
        expect(store.getDocument(doc.id)?.updatedAt).toBe(200)
        expect(store.getStagedDocument(doc.id)?.fileName).toBe('C.md')
        disk.exec("CREATE TRIGGER reject_cleanup BEFORE DELETE ON document_generation_stage BEGIN SELECT RAISE(ABORT, 'cannot discard'); END")
        await expect(store.putDocument(doc, null)).rejects.toThrow(/cannot discard/)
        expect(store.getDocument(doc.id)?.updatedAt).toBe(200)
        expect(store.getStagedDocument(doc.id)?.fileName).toBe('C.md')
        disk.exec('DROP TRIGGER reject_cleanup')
        await store.putDocument(doc, null)
        expect(store.getDocument(doc.id)?.incomplete).toBeFalsy()
        expect(store.getStagedDocument(doc.id)).toBeUndefined()
      } finally { disk.close() }
    } finally {
      await closeStore(service)
      await rm(dir, { recursive: true, force: true })
    }
  })

  it.each(['cancel', 'metadata'] as const)('preserves the previous generation when %s interrupts a rebuild before staging', async failure => {
    const dir = await tempDir()
    const service = await mount(dir)
    try {
      const base = await service.createBase({ name: 'interrupted rebuild' })
      const source = join(dir, 'notes.txt')
      await writeFile(source, 'original notes')
      await service.importFromPath(base.id, source)
      const store = storeOf(service)
      const doc = store.listDocuments(base.id)[0]!
      await store.stageDocumentGeneration(doc, store.listChunksByDoc(doc.id))
      const staged = store.getStagedDocumentGeneration(doc.id)
      expect(staged).toBeDefined()
      await writeFile(source, 'updated notes')
      const raw = store.raw!
      if (failure === 'cancel') {
        const write = raw.write.bind(raw)
        vi.spyOn(raw, 'write').mockImplementationOnce(async (...args) => {
          const path = await write(...args)
          await service.cancelProcessing(doc.id)
          return path
        })
      } else {
        vi.spyOn(store, 'putDocument').mockRejectedValueOnce(new MetadataWriteError(new Error('failed metadata write')))
      }
      await expect(service.reindexDocument(doc.id)).rejects.toThrow(failure === 'cancel' ? /abort/i : /failed metadata write/)
      expect(store.getDocument(doc.id)).toEqual(doc)
      expect(store.getStagedDocumentGeneration(doc.id)).toEqual(staged)
      expect(await raw.listAll()).toEqual([doc.rawFilePath])
    } finally {
      await closeStore(service)
      await rm(dir, { recursive: true, force: true })
    }
  })

  it.each(['source', 'base', 'bulk'] as const)('serializes %s deletion with an active directory scan', async target => {
    const dir = await tempDir()
    const source = join(dir, 'wiki')
    await mkdir(source)
    const service = await mount(dir)
    let release: () => void = () => {}
    try {
      const base = await service.createBase({ name: 'deleted during scan' })
      const imported = await service.importDirectoryTree(base.id, source)
      await writeFile(join(source, 'added.md'), 'new evidence during scan')
      let entered: () => void = () => {}
      const pending = new Promise<void>(resolve => { entered = resolve })
      const gate = new Promise<void>(resolve => { release = resolve })
      const store = storeOf(service)
      const put = store.putDocument.bind(store)
      vi.spyOn(store, 'putDocument').mockImplementation(async doc => {
        if (doc.fileName === 'added.md' && doc.incomplete && doc.chunkCount === 0) { entered(); await gate }
        return put(doc)
      })
      const scan = service.reindexDocument(imported.sourceId)
      await pending
      const deletion = target === 'base' ? service.deleteBase(base.id)
        : target === 'bulk' ? service.deleteDocuments([imported.sourceId], { recursive: true })
          : service.deleteDocument(imported.sourceId, { recursive: true })
      release()
      const [scanned] = await Promise.all([scan, deletion])
      expect(scanned.sync).toMatchObject({ failed: 0, created: 1 })
      if (target === 'base') expect(store.getBase(base.id)).toBeUndefined()
      else expect(store.listDocuments(base.id)).toEqual([])
      expect(store.listChunks(base.id)).toEqual([])
    } finally { release(); await closeStore(service); await rm(dir, { recursive: true, force: true }) }
  })

  it('runs both packaged evaluators against the real trusted-local search route', async () => {
    const dir = await tempDir()
    const service = await mount(dir)
    const route = knowledgeRoute(service)
    const server = createServer((req, res) => { void route.handler(req, res) })
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    try {
      const { port } = server.address() as { port: number }
      const { promisify } = await import('node:util')
      const run = promisify((await import('node:child_process')).execFile)
      const base = await service.createBase({ name: 'evaluation' })
      await service.addTextDocument({ baseId: base.id, title: 'Atlas', content: 'Galvanometer calibration' })
      const file = join(dir, 'evaluation.json')
      await writeFile(file, JSON.stringify({ questions: [{ query: 'Galvanometer', expect: ['Atlas'] }] }))
      for (const name of ['retrieval', 'rag']) {
        const { stdout } = await run(process.execPath, [`scripts/eval-${name}.mjs`, '--base', base.id, '--file', file], {
          env: { ...process.env, DSH_URL: `http://127.0.0.1:${port}/` }, timeout: 10_000,
        })
        expect(stdout).toMatch(/MRR.*1\.000/)
      }
    } finally {
      server.close()
      await closeStore(service)
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('reconnects to the same directory scan after a long HTTP request disconnects (#84)', async () => {
    const dir = await tempDir()
    const source = join(dir, 'wiki')
    await mkdir(source)
    const domain = fakeDomain()
    let service = await mount(dir, domain)
    // This HTTP contract checks a specific cursor while the second file is
    // held. A concurrent rescan is free to start that file before the first.
    await service.setConfig({ importConcurrency: 1 })
    const route = knowledgeRoute(service)
    if (route.kind !== 'prefix') throw new Error('expected knowledge route')
    const server = createServer((req, res) => { void route.handler(req, res) })
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('missing address')
    let release!: () => void
    const gate = new Promise<void>(resolve => { release = resolve })
    try {
      const base = await service.createBase({ name: 'reconnect' })
      const { sourceId } = await service.importDirectoryTree(base.id, source)
      await writeFile(join(source, 'a.md'), 'first example')
      await writeFile(join(source, 'b.md'), 'second example')
      const store = storeOf(service)
      const put = store.putDocument.bind(store)
      let paused = false
      vi.spyOn(store, 'putDocument').mockImplementation(async doc => {
        if (doc.fileName === 'b.md' && doc.incomplete) { paused = true; await gate }
        return put(doc)
      })
      const url = `http://127.0.0.1:${address.port}/knowledge/documents/${sourceId}`
      const runId = crypto.randomUUID()
      const start = () => fetch(url + '/rescan', { method: 'POST', headers: { 'content-type': 'application/json', 'x-dsh-knowledge-management': '1' }, body: JSON.stringify({ runId }) })
      const started = await start()
      expect(started.status).toBe(200)
      expect((await started.json()).value.active).toMatchObject({ runId, sourceId })
      await vi.waitFor(() => expect(paused).toBe(true))
      const controller = new AbortController()
      const legacyReceived = new Promise<void>(resolve => server.once('request', () => resolve()))
      const legacy = fetch(url + '/reindex', { method: 'POST', headers: { 'x-dsh-knowledge-management': '1' }, signal: controller.signal }).then(() => 'finished', () => 'disconnected')
      await legacyReceived
      const status = async () => (await (await fetch(url + '/rescan')).json()).value
      expect((await status()).active).toMatchObject({ runId, lastPath: 'a.md' })
      controller.abort()
      expect(await legacy).toBe('disconnected')
      expect((await (await start()).json()).value.active.runId).toBe(runId)
      expect(service.listDocuments(base.id).find(doc => doc.id === sourceId)?.directoryScan?.runId).toBe(runId)
      release()
      await vi.waitFor(async () => expect((await status()).last).toMatchObject({ runId, status: 'synced', created: 2, failed: 0 }))
      const replay = (await (await start()).json()).value
      expect(replay.active).toBeUndefined()
      expect(replay.last.runId).toBe(runId)
      expect(service.listDocuments(base.id)).toHaveLength(3)
      await closeStore(service)
      service = await mount(dir, domain)
      expect(service.getDirectoryRescan(sourceId).last?.runId).toBe(runId)
    } finally {
      release()
      server.closeAllConnections()
      await new Promise<void>(resolve => server.close(() => resolve()))
      await closeStore(service)
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('serializes initial imports and coalesces simultaneous rescans of one source', async () => {
    const dir = await tempDir()
    const source = join(dir, 'wiki')
    await mkdir(source)
    await writeFile(join(source, 'note.md'), 'original research evidence')
    const service = await mount(dir)
    try {
      const base = await service.createBase({ name: 'concurrent wiki' })
      const imported = await Promise.all([service.importDirectoryTree(base.id, source), service.importDirectoryTree(base.id, source)])
      expect(imported[0].sourceId).toBe(imported[1].sourceId)
      expect(service.listDocuments(base.id).filter(doc => doc.sourceType === 'directory')).toHaveLength(1)
      await writeFile(join(source, 'note.md'), 'updated unique quasar evidence')
      const results = await Promise.all([service.reindexDocument(imported[0].sourceId), service.reindexDocument(imported[0].sourceId)])
      expect(results[0].sync).toBe(results[1].sync)
      expect(results[0].sync).toMatchObject({ status: 'synced', updated: 1, failed: 0 })
      expect((await service.search({ baseId: base.id, query: 'quasar' })).hits).toHaveLength(1)
    } finally { await closeStore(service); await rm(dir, { recursive: true, force: true }) }
  })

  it('explains the exact-copy requirement when binding a differently named file', async () => {
    const dir = await tempDir()
    const service = await mount(dir)
    try {
      const base = await service.createBase({ name: 'binding' })
      const doc = await service.addFileDocument({ baseId: base.id, fileName: 'a.txt', contentBase64: Buffer.from('original').toString('base64') })
      await service.waitForIdle()
      const path = join(dir, 'b.txt')
      await writeFile(path, 'edited')
      await expect(service.setBaseSourcePath(base.id, doc.id, path)).rejects.toThrow('same bytes as the original upload')
      expect(service.getDocumentHeader(doc.id).sourcePath).toBeUndefined()
      await writeFile(path, 'original')
      await service.setBaseSourcePath(base.id, doc.id, path)
      expect(service.getDocumentHeader(doc.id)).toMatchObject({ fileName: 'b.txt', sourcePath: path })
    } finally {
      await closeStore(service)
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('binds an uploaded tree to disk and updates its unique existing files in place', async () => {
    const dir = await tempDir()
    const source = join(dir, 'published')
    await mkdir(source)
    await writeFile(join(source, 'note.md'), 'old uploaded snapshot')
    await writeFile(join(source, 'added.md'), 'additional published evidence')
    const service = await mount(dir)
    try {
      const base = await service.createBase({ name: 'uploaded wiki' })
      const root = await service.createDirectory(base.id, 'published')
      const old = await service.addFileDocument({ baseId: base.id, parentDirectoryId: root.id, fileName: 'note.md', contentBase64: Buffer.from('old uploaded snapshot').toString('base64') })
      await service.waitForIdle()
      await service.setBaseSourcePath(base.id, root.id, source)
      const synced = await service.reindexDocument(root.id)
      expect(synced.sync).toMatchObject({ updated: 1, created: 1, failed: 0 })
      expect(service.getDocument(old.id).sourcePath).toBe(join(source, 'note.md'))
      await writeFile(join(source, 'note.md'), 'new publication with $E=mc^2$')
      expect((await service.reindexDocument(root.id)).sync).toMatchObject({ updated: 1, failed: 0 })
      expect(service.getDocument(old.id).rawText).toContain('$E=mc^2$')
      expect(service.listDocuments(base.id).filter(doc => doc.sourceType === 'file')).toHaveLength(2)
      expect(service.listBases().find(item => item.id === base.id)?.sourceInfo?.[0].lastDirectorySync).toMatchObject({ status: 'synced' })
    } finally { await closeStore(service); await rm(dir, { recursive: true, force: true }) }
  })

  it('records an unavailable root without deleting the indexed documents', async () => {
    const dir = await tempDir()
    const source = join(dir, 'wiki')
    await mkdir(source)
    await writeFile(join(source, 'note.md'), 'evidence retained while source is unavailable')
    const service = await mount(dir)
    try {
      const base = await service.createBase({ name: 'unavailable wiki' })
      const imported = await service.importDirectoryTree(base.id, source)
      await rm(source, { recursive: true })
      await expect(service.reindexDocument(imported.sourceId)).rejects.toThrow('path not found')
      expect(service.listDocuments(base.id)).toHaveLength(2)
      expect(service.getDocument(imported.sourceId).lastDirectorySync).toMatchObject({ status: 'failed', failed: 1 })
      expect((await service.search({ baseId: base.id, query: 'retained' })).hits).toHaveLength(1)
    } finally { await closeStore(service); await rm(dir, { recursive: true, force: true }) }
  })

  it('keeps the original file owner when a moved tree collides with a separate import', async () => {
    const dir = await tempDir()
    const service = await mount(dir)
    try {
      const a = join(dir, 'before'), b = join(dir, 'after')
      for (const folder of [a, b]) await mkdir(folder)
      const old = join(a, 'x.txt'), target = join(b, 'x.txt')
      await writeFile(old, 'original in the tree')
      await writeFile(target, 'separately managed document')
      const base = await service.createBase({ name: 'ownership' })
      const tree = await service.importFromPath(base.id, a)
      await service.importFromPath(base.id, target)
      const store = storeOf(service)
      const owner = store.findDocumentBySourcePath(base.id, await realpath(target))!
      const child = store.findDocumentBySourcePath(base.id, await realpath(old))!
      await writeFile(target, 'new unique content after initial import')
      await expect(service.setBaseSourcePath(base.id, tree.sourceId!, b)).rejects.toThrow(/unresolved/)
      const retry = await service.reindexDocument(tree.sourceId!)
      expect(retry.sync?.items).toContainEqual(expect.objectContaining({ action: 'failed',
        error: expect.objectContaining({ code: 'source_path_conflict' }) }))
      expect(store.findDocumentBySourcePath(base.id, await realpath(target))?.id).toBe(owner.id)
      expect(store.getDocument(child.id)?.sourcePath).toBe(child.sourcePath)
      await service.importFromPath(base.id, target)
      expect(store.getDocument(owner.id)?.rawText).toContain('new unique content')
    } finally { await closeStore(service); await rm(dir, { recursive: true, force: true }) }
  })

  it('reconciles a moved tree by relative path, including nested deletions and retries', async () => {
    const dir = await tempDir()
    const service = await mount(dir)
    try {
      const a = join(dir, 'before'), b = join(dir, 'after')
      for (const root of [a, b]) await mkdir(join(root, 'folder'), { recursive: true })
      await writeFile(join(a, 'folder', 'private.txt'), 'old sensitive evidence')
      await writeFile(join(a, 'gone.txt'), 'obsolete evidence')
      await writeFile(join(b, 'folder', 'private.txt'), 'replacement evidence')
      const base = await service.createBase({ name: 'relocation' })
      const result = await service.importFromPath(base.id, a)
      const store = storeOf(service)
      const old = store.listDocuments(base.id).find(d => d.fileName === 'private.txt')!
      const fail = vi.spyOn(store, 'commitDocumentGeneration').mockRejectedValueOnce(new Error('test interruption'))
      await expect(service.setBaseSourcePath(base.id, result.sourceId!, b)).rejects.toThrow(/Source path saved.*unresolved/)
      fail.mockRestore()
      expect(store.getDocument(old.id)?.sourcePath).toBe(old.sourcePath)
      expect(store.getDocument(old.id)?.rawText).toContain('old sensitive')
      await expect(service.restoreBase(base.id, 'mixed tree')).rejects.toThrow(/Finish moving the source folder/)
      expect(store.listBases().some(row => row.name === 'mixed tree')).toBe(false)
      await service.setBaseSourcePath(base.id, result.sourceId!, b)
      expect(store.getDocument(old.id)?.sourcePath).toBe(await realpath(join(b, 'folder', 'private.txt')))
      expect(store.getDocument(old.id)?.rawText).toContain('replacement evidence')
      expect(store.listDocuments(base.id).filter(d => d.sourceType === 'file')).toHaveLength(1)
      expect(store.listDocuments(base.id).some(d => d.relocatingSource)).toBe(false)
      const rebuilt = await service.restoreBase(base.id, 'settled tree')
      const files = store.listDocuments(rebuilt.id).filter(d => d.sourceType === 'file')
      expect(files).toHaveLength(1)
      expect(files[0]?.rawText).toContain('replacement evidence')
    } finally { await closeStore(service); await rm(dir, { recursive: true, force: true }) }
  })

  it('reindexes a single-file path import from the repointed sourcePath', async () => {
    const dir = await tempDir()
    try {
      vi.stubEnv('DSH_HOME', dir)
      const src1 = join(dir, 'a.txt')
      const src2 = join(dir, 'b.txt')
      await writeFile(src1, 'alpha content', 'utf8')
      await writeFile(src2, 'beta content', 'utf8')

      const service = await mount(dir)
      try {
        const base = await service.createBase({ name: 'src' })
        await service.importFromPath(base.id, src1)
        const store = storeOf(service)
        const doc = store.listDocuments(base.id).find(d => d.sourceType === 'file')
        expect(doc).toBeDefined()
        expect(doc!.rawText).toContain('alpha')
        expect(doc!.sourcePath).toBe(await realpath(src1))
        const beforeHash = doc!.contentHash

        // Repoint the source to a different file and reindex: the reindex must
        // rebuild from the NEW path (previously it re-read the old raw copy).
        await service.setBaseSourcePath(base.id, doc!.id, src2)
        await service.reindexDocument(doc!.id)
        const reindexed = store.getDocument(doc!.id)
        expect(reindexed).toBeDefined()
        expect(reindexed!.rawText).toContain('beta')
        expect(reindexed!.contentHash).not.toBe(beforeHash)
        expect(reindexed!.sourcePath).toBe(await realpath(src2))
        // The persisted raw copy was refreshed to the new file's bytes.
        expect(decode(await store.raw!.read(reindexed!.rawFilePath!))).toContain('beta')

        // Mixed-base repoint: with a directory root present, a FILE repoint must
        // still select the top-level files (not the directories).
        const mixed = join(dir, 'mixed')
        await mkdir(join(mixed, 'sub'), { recursive: true })
        await writeFile(join(mixed, 'sub', 'c.txt'), 'c content', 'utf8')
        await writeFile(join(dir, 'd.txt'), 'delta content', 'utf8')
        await service.importFromPath(base.id, mixed)      // adds a directory root
        await service.importFromPath(base.id, join(dir, 'd.txt')) // adds a top-level file
        const dDoc = store.listDocuments(base.id).find(d => d.sourceType === 'file' && d.fileName === 'd.txt')
        expect(dDoc).toBeDefined()
        const src3 = join(dir, 'e.txt')
        await writeFile(src3, 'epsilon content', 'utf8')
        await service.setBaseSourcePath(base.id, dDoc!.id, src3)
        await service.reindexDocument(dDoc!.id)
        expect(store.getDocument(dDoc!.id)!.rawText).toContain('epsilon')
        // The directory root was NOT touched by the file repoint.
        const dirRoot = store.listDocuments(base.id).find(d => d.sourceType === 'directory')
        expect(dirRoot).toBeDefined()
        expect(dirRoot!.sourcePath).toBe(await realpath(mixed))
      } finally {
        await closeStore(service)
      }
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('keeps raw copies distinct when two directory roots share a relative path', async () => {
    const dir = await tempDir()
    try {
      vi.stubEnv('DSH_HOME', dir)
      const rootA = join(dir, 'rootA')
      const rootB = join(dir, 'rootB')
      await mkdir(join(rootA, 'docs'), { recursive: true })
      await mkdir(join(rootB, 'docs'), { recursive: true })
      await writeFile(join(rootA, 'docs', 'report.txt'), 'report from A', 'utf8')
      await writeFile(join(rootB, 'docs', 'report.txt'), 'report from B', 'utf8')

      const service = await mount(dir)
      try {
        const base = await service.createBase({ name: 'collide' })
        await service.importFromPath(base.id, rootA)
        await service.importFromPath(base.id, rootB)
        const store = storeOf(service)
        const docs = store.listDocuments(base.id).filter(d => d.sourceType === 'file')
        expect(docs).toHaveLength(2)

        // Both files share the relative path docs/report.txt, but each must own
        // a distinct raw copy whose bytes match its own source (no collision).
        const raws = new Set<string>()
        const contents: string[] = []
        for (const doc of docs) {
          expect(doc.rawFilePath).toBeDefined()
          raws.add(doc.rawFilePath!)
          contents.push(decode(await store.raw!.read(doc.rawFilePath!)))
        }
        expect(raws.size).toBe(2)
        expect(contents).toEqual(expect.arrayContaining(['report from A', 'report from B']))

        // Removing report.txt from rootA and rescanning rootA must delete A's
        // doc and its raw copy, but leave rootB's cached raw untouched.
        await rm(join(rootA, 'docs', 'report.txt'))
        const rootAId = store.listDocuments(base.id)
          .find(d => d.sourceType === 'directory' && d.title === 'rootA')!.id
        await service.reindexDocument(rootAId)
        const remaining = store.listDocuments(base.id).filter(d => d.sourceType === 'file')
        expect(remaining).toHaveLength(1)
        const survivor = store.listDocuments(base.id).filter(d => d.sourceType === 'file')[0]
        expect(decode(await store.raw!.read(survivor.rawFilePath!))).toContain('B')
      } finally {
        await closeStore(service)
      }
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('repoints exactly one selected top-level source', async () => {
    const dir = await tempDir()
    try {
      vi.stubEnv('DSH_HOME', dir)
      const first = join(dir, 'first.txt')
      const second = join(dir, 'second.txt')
      const replacement = join(dir, 'replacement.txt')
      await writeFile(first, 'first source', 'utf8')
      await writeFile(second, 'second source', 'utf8')
      await writeFile(replacement, 'replacement source', 'utf8')
      // A stored local source path is the resolved real path (macOS reaches its
      // temp directory through the /var symlink), so expectations resolve too.
      const [firstPath, secondPath, replacementPath] =
        await Promise.all([realpath(first), realpath(second), realpath(replacement)])

      const service = await mount(dir)
      try {
        const base = await service.createBase({ name: 'targeted' })
        await service.importFromPath(base.id, first)
        await service.importFromPath(base.id, second)
        const store = storeOf(service)
        const firstDoc = store.listDocuments(base.id).find(doc => doc.sourcePath === firstPath)!
        const secondDoc = store.listDocuments(base.id).find(doc => doc.sourcePath === secondPath)!

        await expect(service.setBaseSourcePath(base.id, firstDoc.id, replacement))
          .resolves.toEqual({ set: 1 })
        expect(store.getDocument(firstDoc.id)?.sourcePath).toBe(replacementPath)
        expect(store.getDocument(secondDoc.id)?.sourcePath).toBe(secondPath)
        expect(service.listBases().find(row => row.id === base.id)?.sourceInfo).toEqual([
          expect.objectContaining({ sourceId: firstDoc.id, sourcePath: replacementPath }),
          expect.objectContaining({ sourceId: secondDoc.id, sourcePath: secondPath }),
        ])
      } finally {
        await closeStore(service)
      }
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('validates source identity, top-level ownership, path kind, and absolute paths', async () => {
    const dir = await tempDir()
    try {
      vi.stubEnv('DSH_HOME', dir)
      const root = join(dir, 'root')
      const file = join(dir, 'file.txt')
      await mkdir(root, { recursive: true })
      await writeFile(join(root, 'child.txt'), 'nested child', 'utf8')
      await writeFile(file, 'top level file', 'utf8')

      const service = await mount(dir)
      try {
        const base = await service.createBase({ name: 'validation' })
        const other = await service.createBase({ name: 'other' })
        await service.importFromPath(base.id, root)
        await service.importFromPath(other.id, file)
        const textDoc = await service.addTextDocument({ baseId: base.id, title: 'note', content: 'manual note' })
        const store = storeOf(service)
        const directoryRoot = store.listDocuments(base.id).find(doc => doc.sourceType === 'directory' && doc.parentDirectoryId === undefined)!
        const nestedFile = store.listDocuments(base.id).find(doc => doc.sourceType === 'file')!
        const otherFile = store.listDocuments(other.id).find(doc => doc.sourceType === 'file')!

        await expect(service.importFromPath(base.id, '.')).rejects.toThrow(/absolute/i)
        await expect(service.setBaseSourcePath(base.id, directoryRoot.id, '.')).rejects.toThrow(/absolute/i)
        await expect(service.setBaseSourcePath(base.id, directoryRoot.id, file)).rejects.toThrow(/directory/i)
        await expect(service.setBaseSourcePath(base.id, nestedFile.id, file)).rejects.toThrow(/top-level/i)
        await expect(service.setBaseSourcePath(base.id, otherFile.id, file)).rejects.toThrow(/does not belong/i)
        await expect(service.setBaseSourcePath(base.id, textDoc.id, file)).rejects.toThrow(/file or directory source/i)
      } finally {
        await closeStore(service)
      }
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('uses the new file identity when a source is repointed across extensions', async () => {
    const dir = await tempDir()
    try {
      vi.stubEnv('DSH_HOME', dir)
      const original = join(dir, 'original.txt')
      const replacement = join(dir, 'replacement.html')
      await writeFile(original, 'plain original', 'utf8')
      await writeFile(replacement, '<html><body><h1>Replacement</h1><p>HTML body</p></body></html>', 'utf8')

      const service = await mount(dir)
      try {
        const base = await service.createBase({ name: 'parser identity' })
        await service.importFromPath(base.id, original)
        const store = storeOf(service)
        const doc = store.listDocuments(base.id).find(row => row.sourceType === 'file')!

        await service.setBaseSourcePath(base.id, doc.id, replacement)
        await service.reindexDocument(doc.id)

        const updated = store.getDocument(doc.id)!
        expect(updated.fileName).toBe('replacement.html')
        expect(updated.rawText).toContain('Replacement')
        expect(updated.rawText).not.toContain('<h1>')
        expect(updated.mimeType).toBeUndefined()
      } finally {
        await closeStore(service)
      }
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('does not queue a failed reindex rollback behind deletion of the same row', async () => {
    const dir = await tempDir()
    const service = await mount(dir)
    let resumeCleanup!: () => void
    const holdCleanup = new Promise<void>(resolve => { resumeCleanup = resolve })
    let resumeDelete!: () => void
    const holdDelete = new Promise<void>(resolve => { resumeDelete = resolve })
    try {
      const { id: baseId } = await service.createBase({ name: 'delete while rolling back' })
      const { id } = await service.addTextDocument({ baseId, title: 'old', content: 'old evidence' })
      await service.waitForIdle()
      const store = storeOf(service)
      const remove = store.deleteDocument.bind(store)
      const put = store.putDocument.bind(store)
      const committing = vi.spyOn(store, 'commitDocumentGeneration').mockImplementationOnce(async () => {
        await holdCleanup
        throw new Error('commit failed')
      })
      const failed = service.reindexDocument(id).catch(error => error)
      await vi.waitFor(() => expect(committing).toHaveBeenCalledOnce())
      // Queue deletion before rollback can acquire the same publication lock.
      const lock = vi.spyOn(service as unknown as { withBaseWriteLock(id: string, work: () => Promise<unknown>): Promise<unknown> }, 'withBaseWriteLock')
      const deletion = vi.spyOn(store, 'deleteDocument').mockImplementationOnce(async target => {
        await holdDelete
        return remove(target)
      })
      const deleting = service.deleteDocument(id)
      await vi.waitFor(() => expect(lock).toHaveBeenCalled())
      resumeCleanup()
      await vi.waitFor(() => expect(deletion).toHaveBeenCalledWith(id))
      // A store write submitted now would follow the delete in the FIFO.
      const late = vi.spyOn(store, 'putDocument').mockImplementation(async row => {
        await deleting
        return put(row)
      })
      await new Promise(resolve => setImmediate(resolve))
      resumeDelete()
      await deleting
      expect(await failed).toMatchObject({ message: 'commit failed' })
      expect(late).not.toHaveBeenCalled()
      expect(store.getDocument(id)).toBeUndefined()
    } finally {
      resumeCleanup()
      resumeDelete()
      await closeStore(service)
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('keeps the previous raw copy when reindex fails before the new document commits', async () => {
    const dir = await tempDir()
    try {
      vi.stubEnv('DSH_HOME', dir)
      const original = join(dir, 'original.txt')
      const replacement = join(dir, 'replacement.txt')
      await writeFile(original, 'stable original bytes', 'utf8')
      await writeFile(replacement, 'candidate replacement bytes', 'utf8')

      const service = await mount(dir)
      try {
        const base = await service.createBase({ name: 'failure safe' })
        await service.importFromPath(base.id, original)
        const store = storeOf(service)
        const doc = store.listDocuments(base.id).find(row => row.sourceType === 'file')!
        const previousRaw = doc.rawFilePath!
        const putChunks = vi.spyOn(store, 'commitDocumentGeneration').mockRejectedValueOnce(new Error('simulated chunk commit failure'))
        await expect(service.setBaseSourcePath(base.id, doc.id, replacement)).rejects.toThrow('simulated chunk commit failure')
        expect(store.getDocument(doc.id)?.sourcePath).toBe(await realpath(original))
        putChunks.mockRestore()

        const failed = store.getDocument(doc.id)!
        expect(store.getStagedDocumentGeneration(doc.id)).toBeUndefined()
        expect(failed.rawFilePath).toBe(previousRaw)
        expect(decode(await store.raw!.read(previousRaw))).toContain('stable original bytes')
        expect(await store.raw!.listAll()).toEqual([previousRaw])
      } finally {
        await closeStore(service)
      }
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('returns per-file errors from a partial directory path import', async () => {
    const dir = await tempDir()
    try {
      vi.stubEnv('DSH_HOME', dir)
      const source = join(dir, 'partial')
      await mkdir(source, { recursive: true })
      await writeFile(join(source, 'good.txt'), 'readable content', 'utf8')
      await writeFile(join(source, 'broken.pptx'), new Uint8Array([1, 2, 3, 4]))

      const service = await mount(dir)
      try {
        const base = await service.createBase({ name: 'partial import' })
        const result = await service.importFromPath(base.id, source)
        expect(result.kind).toBe('directory')
        expect(result.imported).toBe(1)
        expect(result.errors).toHaveLength(1)
        expect(result.errors[0]?.file).toContain('broken.pptx')
      } finally {
        await closeStore(service)
      }
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('retains a tracked file restored after enumeration without pausing', async () => {
    const dir = await tempDir()
    try {
      vi.stubEnv('DSH_HOME', dir)
      const source = join(dir, 'tracked')
      const path = join(source, 'alpha.txt')
      await mkdir(source)
      await writeFile(path, 'original')
      const service = await mount(dir)
      try {
        const base = await service.createBase({ name: 'restore' })
        await service.importFromPath(base.id, source)
        const store = storeOf(service)
        const doc = store.listDocuments(base.id).find(d => d.sourceType === 'file')!
        await rm(path)
        const internal = service as unknown as { sourceEntries(id: string, path: string): Promise<unknown> }
        const list = internal.sourceEntries.bind(internal)
        vi.spyOn(internal, 'sourceEntries').mockImplementationOnce(async (...args) => {
          const result = await list(...args)
          await writeFile(path, 'restored')
          return result
        })
        const sync = await service.importFromPath(base.id, source)
        expect(sync.sync?.failed).toBe(1)
        expect(store.getDocument(doc.id)?.rawText).toContain('original')
      } finally { await closeStore(service) }
    } finally { await rm(dir, { recursive: true, force: true }) }
  })

  it('reuses one canonical directory source, reports a truthful diff, and refreshes live leaf paths', async () => {
    const dir = await tempDir()
    try {
      vi.stubEnv('DSH_HOME', dir)
      const source = join(dir, 'tracked')
      const nested = join(source, 'nested')
      const alpha = join(source, 'alpha.txt')
      const beta = join(nested, 'beta.txt')
      await mkdir(nested, { recursive: true })
      await writeFile(alpha, 'alpha original', 'utf8')
      await writeFile(beta, 'beta original', 'utf8')

      const service = await mount(dir)
      try {
        const base = await service.createBase({ name: 'tracked source' })
        const first = await service.importFromPath(base.id, source)
        expect(first.kind).toBe('directory')
        expect(first.mode).toBe('created')
        expect(first.sync?.status).toBe('synced')
        const store = storeOf(service)
        // Stored local paths are resolved real paths, so the expectation is
        // built from realpath too: macOS reaches its temp directory through the
        // /var symlink, and only the resolved form is a stable identity.
        const canonicalSource = await realpath(source)
        const canonicalAlpha = join(canonicalSource, 'alpha.txt')
        const canonicalBeta = join(canonicalSource, 'nested', 'beta.txt')
        const root = store.listDocuments(base.id).find(doc => doc.sourceType === 'directory' && doc.parentDirectoryId === undefined)!
        const alphaDoc = store.listDocuments(base.id).find(doc => doc.sourcePath === canonicalAlpha)!
        expect(root).toBeDefined()
        expect(alphaDoc).toBeDefined()

        const repeated = await service.importFromPath(base.id, source)
        expect(repeated.mode).toBe('synced')
        expect(repeated.sourceId).toBe(root.id)
        expect(repeated.sync?.status).toBe('unchanged')
        expect(store.listDocuments(base.id).filter(doc => doc.sourceType === 'directory' && doc.parentDirectoryId === undefined)).toHaveLength(1)
        expect(store.getDocument(alphaDoc.id)?.id).toBe(alphaDoc.id)

        await writeFile(alpha, 'alpha changed from disk', 'utf8')
        await writeFile(join(source, 'gamma.txt'), 'gamma new file', 'utf8')
        await rm(beta)
        const synced = await service.importFromPath(base.id, source)
        expect(synced.sync?.status).toBe('synced')
        expect(synced.sync?.created).toBeGreaterThanOrEqual(1)
        expect(synced.sync?.updated).toBeGreaterThanOrEqual(1)
        expect(synced.sync?.deleted).toBeGreaterThanOrEqual(1)
        expect(store.getDocument(alphaDoc.id)?.rawText).toContain('alpha changed from disk')
        expect(store.getDocument(alphaDoc.id)?.sourcePath).toBe(canonicalAlpha)
        expect(store.listDocuments(base.id).find(doc => doc.sourcePath === canonicalBeta)).toBeUndefined()

        // A direct file reindex now reads its live path too, not merely the
        // stored snapshot left by the original directory import.
        await writeFile(alpha, 'alpha direct reindex', 'utf8')
        await service.reindexDocument(alphaDoc.id)
        expect(store.getDocument(alphaDoc.id)?.rawText).toContain('alpha direct reindex')

        // Base-wide background reindex processes the tracked root once rather
        // than skipping every directory container.
        await writeFile(alpha, 'alpha background reindex', 'utf8')
        const started = await service.startReindexBase(base.id)
        // Wall-clock deadline rather than a fixed iteration budget: this waits on
        // a real background job, and a contended runner can need far more
        // event-loop turns than any small constant allows.
        let status = service.reindexJobStatus(started.jobId)
        const deadline = process.hrtime.bigint() + 10_000_000_000n
        while ((status === undefined || !status.done) && process.hrtime.bigint() < deadline) {
          await new Promise(resolve => setTimeout(resolve, 10))
          status = service.reindexJobStatus(started.jobId)
        }
        expect(status?.done).toBe(true)
        expect(status?.errors).toEqual([])
        expect(store.getDocument(alphaDoc.id)?.rawText).toContain('alpha background reindex')
      } finally {
        await closeStore(service)
      }
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('rejects ambiguous historical directory roots and requires an explicit recursive delete', async () => {
    const dir = await tempDir()
    try {
      vi.stubEnv('DSH_HOME', dir)
      const source = join(dir, 'guarded')
      await mkdir(source, { recursive: true })
      await writeFile(join(source, 'note.txt'), 'guarded source text', 'utf8')

      const service = await mount(dir)
      try {
        const base = await service.createBase({ name: 'guarded source' })
        await service.importFromPath(base.id, source)
        const store = storeOf(service)
        const root = store.listDocuments(base.id).find(doc => doc.sourceType === 'directory' && doc.parentDirectoryId === undefined)!
        const impact = service.getDeleteImpact(root.id)
        expect(impact.requiresRecursive).toBe(true)
        expect(impact.directories).toBeGreaterThanOrEqual(1)
        expect(impact.files).toBe(1)
        expect(impact.rawSnapshots).toBe(1)

        await expect(service.deleteDocument(root.id)).rejects.toMatchObject({ code: 'recursive_confirmation_required' })
        expect(store.getDocument(root.id)).toBeDefined()
        expect(store.listDocuments(base.id).filter(doc => doc.sourceType === 'file')).toHaveLength(1)

        // Simulate an old dirty base that already contains two roots attached
        // to the same canonical source. A re-import must refuse to choose one.
        const duplicate = { ...root, id: crypto.randomUUID(), title: 'legacy duplicate source', createdAt: Date.now(), updatedAt: Date.now() }
        await store.putDocument(duplicate)
        await expect(service.importFromPath(base.id, source)).rejects.toMatchObject({ code: 'ambiguous_source' })
        expect(store.getDocument(root.id)).toBeDefined()
        expect(store.getDocument(duplicate.id)).toBeDefined()

        await service.deleteDocuments([root.id], { recursive: true })
        expect(store.getDocument(root.id)).toBeUndefined()
        // The deliberately ambiguous historical root remains for explicit
        // user review; the sync engine never auto-cleans it.
        expect(store.getDocument(duplicate.id)).toBeDefined()
      } finally {
        await closeStore(service)
      }
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('clears the crash-resumable marker when an import completes', async () => {
    const dir = await tempDir()
    try {
      vi.stubEnv('DSH_HOME', dir)
      const service = await mount(dir)
      try {
        const store = storeOf(service)
        const base = await service.createBase({ name: 'completed import' })
        const created = await service.addTextDocument({ baseId: base.id, title: 'note', content: 'a completed import body' })

        // The pre-embedding write marks the row resumable; the completing write
        // must drop the marker, or startup recovery treats every imported
        // document as an interrupted import.
        expect(store.getDocument(created.id)?.incomplete).toBeUndefined()

        // The observable consequence: recovery finds nothing to resume.
        const recovery = await store.recoverInterruptedImports(Date.now() + 1)
        expect(recovery.resume).toEqual([])
        expect(recovery.removed).toBe(0)
      } finally {
        await closeStore(service)
      }
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('reuses one chunk count pass for durable startup and keeps completed empty documents completed', async () => {
    const dir = await tempDir()
    vi.stubEnv('DSH_HOME', dir)
    const domain = fakeDomain()
    const counts = vi.spyOn(ChunkDatabase.prototype, 'chunkCountsByDoc')
    const coverage = vi.spyOn(ChunkDatabase.prototype, 'docChunkStatus')
    let service: KnowledgeService | undefined
    try {
      service = await mount(dir, domain)
      await service.setConfig({ resumeInterruptedOnStartup: false })
      const base = await service.createBase({ name: 'Startup recovery' })
      const imported = await service.addTextDocument({ baseId: base.id, title: 'Indexed', content: 'Already indexed content' })
      const store = storeOf(service)
      const indexed = store.getDocument(imported.id)!
      expect(indexed.chunkCount).toBeGreaterThan(0)
      await store.putDocument({ ...indexed, chunkCount: 0 })

      const interrupted: KnowledgeDocument = {
        id: 'interrupted', baseId: base.id, title: 'Interrupted import', sourceType: 'text',
        rawText: 'Recoverable text', charCount: 16, chunkCount: 0, incomplete: true, createdAt: 1, updatedAt: 1,
      }
      await store.putDocument(interrupted)
      await store.putDocument({
        ...interrupted, id: 'empty', title: 'Completed empty import',
        rawText: '', charCount: 0, chunkCount: 1, incomplete: false,
      })

      await closeStore(service)
      service = undefined
      counts.mockClear()
      coverage.mockClear()
      const reopened = await mount(dir, domain)
      service = reopened
      await vi.waitFor(() => {
        expect(storeOf(reopened).getDocument('interrupted')?.errorCode).toBe('interrupted')
      })
      expect(storeOf(reopened).getDocument(indexed.id)?.chunkCount).toBe(indexed.chunkCount)
      expect(storeOf(reopened).getDocument('empty')).toMatchObject({ chunkCount: 0, incomplete: false })
      expect(storeOf(reopened).getDocument('empty')?.errorCode).toBeUndefined()
      expect(counts).toHaveBeenCalledTimes(1)
      expect(coverage).not.toHaveBeenCalled()
    } finally {
      counts.mockRestore()
      coverage.mockRestore()
      if (service !== undefined) await closeStore(service)
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('keeps a completed zero-passage publication on failed replacement and restart', async () => {
    const dir = await tempDir()
    vi.stubEnv('DSH_HOME', dir)
    const domain = fakeDomain()
    let service = await mount(dir, domain)
    try {
      const failure = vi.spyOn(KnowledgeService.prototype as unknown as { embedWithRetry(): Promise<number[][]> }, 'embedWithRetry')
        .mockRejectedValue(new Error('provider unavailable'))
      onTestFinished(() => { failure.mockRestore() })
      const base = await service.createBase({ name: 'rules', config: {
        embeddingProvider: 'openai', embeddingBaseUrl: 'https://revision.test', embeddingModel: 'test',
      } })
      const root = join(dir, 'files')
      const path = join(root, 'rules.md')
      await mkdir(root)
      await writeFile(path, '---')
      await service.importDirectoryTree(base.id, root)
      const store = storeOf(service)
      const id = service.listDocuments(base.id).find(d => d.fileName === 'rules.md')!.id
      const prior = store.getDocument(id)!
      expect(prior).toMatchObject({ incomplete: false, chunkCount: 0 })
      const text = 'This new content needs an embedding.'
      await writeFile(path, text)
      expect((await service.importDirectoryTree(base.id, root)).sync.failed).toBe(1)
      expect(store.getDocument(id)).toMatchObject({ rawFilePath: prior.rawFilePath, rawText: prior.rawText, incomplete: false })
      const rawFilePath = await store.raw!.write(base.id, 'replacement', '.md', Buffer.from(text))
      await store.putDocument({ ...prior, reindexPrior: 'empty', incomplete: true },
        { ...prior, rawText: text, rawFilePath, processing: undefined, sourceHash: undefined })
      await closeStore(service)
      service = await mount(dir, domain)
      await service.waitForIdle()
      const reopened = storeOf(service)
      expect(reopened.getDocument(id)).toMatchObject({ rawFilePath: prior.rawFilePath, rawText: prior.rawText, incomplete: false })
      expect(reopened.getDocument(id)?.embeddingError).toBeUndefined()
      expect(decode(await reopened.raw!.read(prior.rawFilePath!))).toBe('---')
      expect(reopened.getStagedHeader(id)).toBeUndefined()
      expect(await reopened.raw!.read(rawFilePath)).toBeNull()
      expect(failure).toHaveBeenCalledTimes(2)
    } finally {
      await closeStore(service)
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('keeps an uploaded Markdown file containing only rules completed across a restart', async () => {
    const dir = await tempDir()
    vi.stubEnv('DSH_HOME', dir)
    const domain = fakeDomain()
    const content = Array(5).fill('---').join('\r\n')
    let service = await mount(dir, domain)
    try {
      await service.setConfig({ resumeInterruptedOnStartup: false })
      const base = await service.createBase({ name: 'rules' })
      const doc = await service.addFileDocument({
        baseId: base.id, fileName: 'rules.md', contentBase64: Buffer.from(content).toString('base64'),
      })
      await service.waitForIdle()
      const stored = storeOf(service).getDocument(doc.id)!
      expect(stored.rawText).toBe(content)
      expect(decode(await storeOf(service).raw!.read(stored.rawFilePath!))).toBe(content)
      expect(service.listDocuments(base.id)[0]).toMatchObject({ status: 'completed', chunkCount: 0, embedded: false })

      await closeStore(service)
      service = await mount(dir, domain)
      await service.waitForIdle()
      expect(storeOf(service).getDocument(doc.id)).toEqual(stored)
      expect(await storeOf(service).recoverInterruptedImports(Date.now() + 1)).toEqual({ removed: 0, resume: [] })
      expect((await service.search({ baseId: base.id, query: 'rules', mode: 'lexical' })).hits).toEqual([])
    } finally {
      await closeStore(service)
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('removes chunk rows left behind when a document row is already gone', async () => {
    const dir = await tempDir()
    try {
      vi.stubEnv('DSH_HOME', dir)
      const service = await mount(dir)
      try {
        const store = storeOf(service)
        const base = await service.createBase({ name: 'orphans' })
        const document = await service.addTextDocument({ baseId: base.id, title: 'orphan', content: 'orphan chunk body' })
        // Keep one live document so cleanup is not refusing on empty metadata.
        await service.addTextDocument({ baseId: base.id, title: 'keeper', content: 'keeper chunk body' })
        expect(store.listChunks(base.id).length).toBeGreaterThan(0)

        // A pre-upgrade snapshot could lose only its document row. The public
        // deletion now removes passages and journals in the same transaction.
        const { chunkDb } = store as unknown as { chunkDb: ChunkDatabase }
        chunkDb.deleteDocumentRow(document.id)
        expect(store.listChunks(base.id).length).toBeGreaterThan(0)

        expect(await store.reconcileOrphanChunks()).toBe(1)
        expect(store.listChunksByDoc(document.id)).toHaveLength(0)
        expect(store.listChunks(base.id).length).toBeGreaterThan(0)
        // A second pass has nothing left to do.
        expect(await store.reconcileOrphanChunks()).toBe(0)
      } finally {
        await closeStore(service)
      }
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
})

describe('empty base metadata guard', () => {
  it('leaves documents and chunk rows alone when the base table did not load', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'kb-empty-bases-'))
    try {
      const tables = {
        bases: new FakeTable<string, unknown>(),
        documents: new FakeTable<string, unknown>(),
      }
      const document = {
        id: 'doc-1', baseId: 'base-1', title: 'kept', sourceType: 'file',
        sourcePath: '/tmp/kept.md', charCount: 4, chunkCount: 0,
        rawText: 'kept', incomplete: true, createdAt: 1, updatedAt: 1,
      }
      await tables.documents.put(document.id, document)
      const domain = {
        name: 'knowledge',
        global: { get: () => ({ overrides: {}, groups: [], enabled: true, enabledBaseIds: [] }) },
        table: (name: keyof typeof tables) => tables[name],
        close: async () => undefined,
      } as unknown as Domain<typeof knowledgeDomainSpec>
      const store = await openStore({ open: async () => domain } as unknown as StorageDomainFacility, { chunkStorePath: join(dir, 'chunks.sqlite') })
      try {
        expect(store.listBases()).toEqual([])
        expect(store.startupGuard).toMatch(/metadata is empty/)
        expect(tables.documents.get('doc-1')).toMatchObject({ title: 'kept', rawText: 'kept' })
      } finally {
        await store.close()
      }
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
})

describe('storage failure reporting', () => {
  const locked = () => Object.assign(new Error('EPERM: rename knowledge.json'), { code: 'EPERM', syscall: 'rename' })

  it.each([
    ['path', locked()], ['upload', locked()],
    ['path', new Error('timestamp unavailable')], ['upload', new Error('timestamp unavailable')],
  ] as const)('retains a completed %s import when the base timestamp cannot be saved (%s)', async (mode, failure) => {
    const dir = await tempDir()
    const domain = fakeDomain()
    const ctx = new Context()
    ctx.provide('webServer', { register: () => () => {} })
    ctx.provide('storageDomain', { open: async () => domain })
    const fiber = await ctx.plugin(KnowledgeService, { ...TEST_CONFIG, chunkStorePath: join(dir, 'chunks.sqlite') })
    const service = ctx.get('knowledge') as KnowledgeService
    try {
      const base = await service.createBase({ name: 'imports' })
      vi.spyOn(domain.table('bases'), 'put').mockRejectedValue(failure)
      if (mode === 'path') {
        const source = join(dir, 'notes.txt')
        await writeFile(source, 'Saved searchable evidence.')
        await expect(service.importFromPath(base.id, source)).rejects.toMatchObject({ name: 'MetadataWriteError', published: true })
      } else {
        await service.addFileDocument({ baseId: base.id, fileName: 'notes.txt', contentBase64: Buffer.from('Saved searchable evidence.').toString('base64') })
        await service.waitForIdle()
      }
      const store = (service as unknown as { store: Store }).store
      const docs = store.listDocuments(base.id)
      expect(docs).toHaveLength(1)
      expect(docs[0].errorCode).toBeUndefined()
      expect(docs[0].incomplete).toBeUndefined()
      expect(store.listChunksByDoc(docs[0].id)[0].text).toContain('Saved searchable evidence.')
      expect(Buffer.from((await store.raw!.read(docs[0].rawFilePath!))!).toString()).toBe('Saved searchable evidence.')
      expect((await service.search({ baseId: base.id, query: 'searchable evidence' })).hits).toHaveLength(1)
    } finally {
      await fiber.dispose()
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('retries base/document/global primitives and merges concurrent settings after retry', async () => {
    const dir = await tempDir()
    const domain = fakeDomain()
    const store = await openStore({ open: async () => domain } as unknown as StorageDomainFacility, {
      chunkStorePath: join(dir, 'chunks.sqlite'), legacyJsonPath: join(dir, 'missing.json'),
    })
    try {
      const bases = domain.table('bases')
      const chunkDb = (store as unknown as { chunkDb: ChunkDatabase }).chunkDb
      const putBase = vi.spyOn(bases, 'put').mockRejectedValueOnce(locked())
      await store.putBase({ id: 'b1', name: 'original', description: '', createdAt: 1, updatedAt: 1 })
      expect(putBase).toHaveBeenCalledTimes(2)
      const doc: KnowledgeDocument = { id: 'd1', baseId: 'b1', title: 'original', sourceType: 'text', rawText: 'text', charCount: 4, chunkCount: 0, createdAt: 1 }
      const putDoc = vi.spyOn(chunkDb, 'putDocumentRow').mockRejectedValueOnce(locked())
      await store.putDocument(doc)
      expect(putDoc).toHaveBeenCalledTimes(2)
      const setGlobal = vi.spyOn(domain.global, 'set').mockRejectedValueOnce(locked())
      await Promise.all([store.setConfigOverrides({ topK: 5 }), store.setConfigOverrides({ chunkSize: 100 }), store.setGroups(['group'])])
      expect(setGlobal).toHaveBeenCalledTimes(4)
      expect(store.getConfigOverrides()).toMatchObject({ topK: 5, chunkSize: 100 })
      expect(store.getGroups()).toEqual(['group'])
      const deleteDoc = vi.spyOn(chunkDb, 'deleteDocumentRow').mockRejectedValueOnce(locked())
      await store.deleteDocument(doc.id)
      expect(deleteDoc).toHaveBeenCalledTimes(2)
      expect(store.getDocument(doc.id)).toBeUndefined()
      const deleteBase = vi.spyOn(bases, 'delete').mockRejectedValueOnce(locked())
      await store.deleteBase('b1')
      expect(deleteBase).toHaveBeenCalledTimes(2)
    } finally {
      await store.close()
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('rejects an exhausted write without changing the document or poisoning later writes', async () => {
    const dir = await tempDir()
    const domain = fakeDomain()
    const store = await openStore({ open: async () => domain } as unknown as StorageDomainFacility, {
      chunkStorePath: join(dir, 'chunks.sqlite'), legacyJsonPath: join(dir, 'missing.json'),
    })
    try {
      const doc: KnowledgeDocument = { id: 'd1', baseId: 'b1', title: 'original', sourceType: 'text', rawText: 'text', charCount: 4, chunkCount: 0, incomplete: true, createdAt: 1 }
      await store.putDocument(doc)
      // Documents are SQLite rows now; a locked document write must surface the
      // same "previous metadata retained" contract.
      const chunkDb = (store as unknown as { chunkDb: ChunkDatabase }).chunkDb
      const put = vi.spyOn(chunkDb, 'putDocumentRow').mockRejectedValue(locked())
      await expect(store.putDocument({ ...doc, title: 'unsaved' })).rejects.toMatchObject({ name: 'MetadataWriteError' })
      expect(put).toHaveBeenCalledTimes(6)
      expect(store.getDocument(doc.id)).toEqual(doc)
      put.mockRestore()
      await store.putDocument({ ...doc, title: 'saved' })
      expect(store.getDocument(doc.id)?.title).toBe('saved')
    } finally {
      await store.close()
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('keeps the durable library readable and defers cleanup when startup metadata repair stays locked', async () => {
    const dir = await tempDir()
    const domain = fakeDomain()
    const path = join(dir, 'chunks.sqlite')
    const db = new ChunkDatabase(path)
    db.putChunks([chunk('c1', 'd1', 'b1', 0, 'searchable evidence'), chunk('orphan', 'missing', 'b1', 0, 'retained until repair')])
    db.close()
    await domain.table('bases').put('b1', { id: 'b1', name: 'existing library', description: '', createdAt: 1, updatedAt: 1 })
    await domain.table('documents').put('d1', { id: 'd1', baseId: 'b1', title: 'existing document', sourceType: 'text', charCount: 19, chunkCount: 99, createdAt: 1 })
    const orphanPath = join(dir, 'knowledge-raw', 'b1', 'orphan.txt')
    await mkdir(join(dir, 'knowledge-raw', 'b1'), { recursive: true })
    await writeFile(orphanPath, 'keep until metadata recovery succeeds')
    // Migration copies the legacy row first; the repair pass that follows must
    // fail on the document-row write (injected at the class so it also covers
    // the connection openStore creates).
    const put = vi.spyOn(ChunkDatabase.prototype, 'putDocumentRow').mockRejectedValue(locked())
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    let store: Store | undefined
    try {
      store = await openStore({ open: async () => domain } as unknown as StorageDomainFacility, { chunkStorePath: path, legacyJsonPath: join(dir, 'missing.json') })
      expect(put).toHaveBeenCalledTimes(6)
      expect(store.listBases()[0].name).toBe('existing library')
      expect(store.getDocument('d1')?.chunkCount).toBe(99)
      expect(store.listChunksByDoc('d1')[0].text).toBe('searchable evidence')
      expect(store.getChunk('orphan')).toBeDefined()
      expect(existsSync(orphanPath)).toBe(true)
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('startup metadata repair deferred'))
      put.mockRestore()
      await store.putDocument({ ...store.getDocument('d1')!, chunkCount: 1 })
      expect(store.getDocument('d1')?.chunkCount).toBe(1)
    } finally {
      put.mockRestore()
      warn.mockRestore()
      await store?.close()
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('reports storage unavailable instead of substituting an empty in-memory store', async () => {
    const dir = await tempDir()
    try {
      // A plain file where the chunk-store directory must go makes the open fail
      // AFTER the domain facility has already succeeded. Degrading to memory
      // here would show an empty library while the data is intact on disk.
      const blocker = join(dir, 'not-a-directory')
      await writeFile(blocker, 'x', 'utf8')
      const facility = { open: async () => fakeDomain() } as unknown as StorageDomainFacility
      await expect(openStore(facility, { chunkStorePath: join(blocker, 'chunks.sqlite') }))
        .rejects.toBeInstanceOf(StorageUnavailableError)

      // The documented degradation still applies when there is no backend at all.
      const memory = await openStore(undefined, { allowMemory: true })
      expect(memory.listBases()).toHaveLength(0)
      await memory.close()
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
})
