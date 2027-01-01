import { Context } from '@deepseek-ai/cordis'
import { cp, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { buildCases } from './cases.mjs'
import { verifyArticles } from './topics.mjs'

// The plugin itself uses SQLite for documents and chunks. This fixture
// supplies only the host metadata tables for isolated benchmark processes.
class MetadataTable {
  constructor() { this.map = new Map() }
  get(key) { return this.map.get(key) }
  entries() { return this.map.entries() }
  keys() { return this.map.keys() }
  get size() { return this.map.size }
  async put(key, value) { this.map.set(key, value) }
  async delete(key) { return this.map.delete(key) }
  async deleteMany(keys) { let removed = 0; for (const key of keys) if (this.map.delete(key)) removed += 1; return removed }
  async update(key, fn) { const value = fn(this.map.get(key)); this.map.set(key, value); return value }
}

function fakeDomain() {
  const tables = { bases: new MetadataTable(), documents: new MetadataTable() }
  let globalValue = { overrides: {}, groups: [], enabled: true, enabledBaseIds: [] }
  return {
    name: 'knowledge',
    global: { get: () => globalValue, set: async value => { globalValue = value } },
    table: name => tables[name],
    close: async () => {},
  }
}

// Use a process of its own. No library, model or chat settings are shared
// with a running Harness. Keep the development corpora independent.
export async function withLibrary(root, run, reader, { topics = false, inventory, plugin } = {}) {
  const KnowledgeService = plugin ?? (await import('../../lib/knowledge/index.js')).KnowledgeService
  const modelCache = process.env.KB_GROUNDING_MODEL_CACHE
  const mode = modelCache ? 'hybrid' : 'lexical'
  const model = 'onnx-community/Qwen3-Embedding-0.6B-ONNX'
  // Authorized indexer research uses hybrid retrieval without a second
  // ranking pass. Exercise that path independently of the plugin default.
  const reranker = modelCache && !reader ? 'Xenova/bge-reranker-base' : null
  const home = await mkdtemp(join(tmpdir(), 'kb-evidence-'))
  process.env.DSH_HOME = home
  process.env.DSH_KNOWLEDGE_IDLE_OCR = '0'
  process.env.DSH_KNOWLEDGE_SKIP_STARTUP_DOWNLOADS = '1'
  const ctx = new Context()
  ctx.provide('webServer', { register: () => () => {}, getOrigin: () => 'http://127.0.0.1:3097' })
  ctx.provide('storageDomain', { open: async () => fakeDomain() })
  let fiber
  try {
    if (modelCache) {
      // A fresh profile may otherwise start trials while the default local
      // reranker is still installing, changing retrieval partway through.
      await Promise.all([model, reranker].filter(Boolean).map(id => cp(join(modelCache, id),
        join(home, 'cache/dsh-knowledge/local-models', id), { recursive: true, preserveTimestamps: true })))
    }
    const library = inventory ?? (topics ? await verifyArticles(root) : undefined)
    const cases = library?.cases ?? await buildCases(root, home)
    fiber = await ctx.plugin(KnowledgeService, {
      embeddingProvider: modelCache ? 'local' : 'none', embeddingModel: modelCache ? model : '',
      authMode: reader ? 'local' : 'none', rerankModel: reranker ? 'local:' + reranker : '',
      localEmbeddingDevice: 'cpu', chunkStorePath: join(home, 'store.sqlite'), documentProcessorProvider: 'builtin',
      searchMode: mode, chunkSize: 1000, chunkOverlap: 120, smartChunk: true, chunkSeparator: '\n\n',
      imageCaptionProvider: 'off', semanticChunk: false, siblingChunks: 1,
    })
    const service = ctx.get('knowledge')
    await service.whenReady()
    const base = await service.createBase({ name: 'Reader test' })
    const pdfs = new Set(cases.flatMap(c => c.sources.map(s => s.file)).filter(f => f.endsWith('.pdf')))
    if (library) {
      for (const { file } of library.articles) await service.importFileFromPath(base.id, join(root, file))
    } else {
      for (const file of pdfs) await service.importFileFromPath(base.id, join(root, file))
      await service.importDirectory({ baseId: base.id, path: join(home, 'drive') })
    }
    await service.waitForIdle()
    const docs = service.listDocuments(base.id).filter(doc => doc.chunkCount)
    console.error('Indexed documents', docs.length, 'passages', docs.reduce((n,d) => n + d.chunkCount, 0))
    if (docs.length !== (library?.articles.length ?? 96 + pdfs.size)) throw Error('Incomplete fixture import')
    if (modelCache) {
      const request = { query: library?.probe ?? (topics ? 'learning' : 'public access'), baseIds: [base.id], topK: 6, mode }
      const probe = reader
        ? await service.searchAuthorized(reader, request, { focus: false, freshPermissions: true, rerank: 'skip' })
        : await service.search(request, { focus: false })
      if (!probe.hits.length || !probe.retrieval?.lexical.succeeded || !probe.retrieval.vector.succeeded ||
          (reranker && !probe.rerank?.applied))
        throw Error('Hybrid preflight failed. Check the local encoder and reranker. ' + (probe.rerank?.error?.code ?? ''))
    }
    return await run({ service, docs, cases, base, home, mode, model: modelCache ? model : null, reranker })
  } finally {
    await fiber?.dispose()
    await rm(home, { recursive: true, force: true })
  }
}
