import { Context } from '@deepseek-ai/cordis'
import { cp, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fakeDomain } from '../../scripts/benchmark-domain.mjs'
import { KnowledgeService } from '../../lib/knowledge/index.js'
import { buildCases } from './cases.mjs'

// Use a process of its own. No library, model or chat settings are shared
// with a running Harness. Only the PDFs and synthetic drive are imported.
export async function withLibrary(root, run) {
  const modelCache = process.env.KB_GROUNDING_MODEL_CACHE
  const mode = modelCache ? 'hybrid' : 'lexical'
  const model = 'onnx-community/Qwen3-Embedding-0.6B-ONNX'
  const home = await mkdtemp(join(tmpdir(), 'kb-evidence-'))
  process.env.DSH_HOME = home
  process.env.DSH_KNOWLEDGE_IDLE_OCR = '0'
  const ctx = new Context()
  ctx.provide('webServer', { register: () => () => {}, getOrigin: () => 'http://127.0.0.1:3097' })
  ctx.provide('storageDomain', { open: async () => fakeDomain() })
  let fiber
  try {
    if (modelCache) {
      await cp(join(modelCache, model), join(home, 'cache/dsh-knowledge/local-models', model), { recursive: true })
    }
    const cases = await buildCases(root, home)
    fiber = await ctx.plugin(KnowledgeService, {
      embeddingProvider: modelCache ? 'local' : 'none', embeddingModel: modelCache ? model : '',
      localEmbeddingDevice: 'cpu', chunkStorePath: join(home, 'store.sqlite'), documentProcessorProvider: 'builtin',
      searchMode: mode, chunkSize: 1000, chunkOverlap: 120, smartChunk: true, chunkSeparator: '\n\n',
      imageCaptionProvider: 'off', semanticChunk: false, siblingChunks: 1,
    })
    const service = ctx.get('knowledge')
    await service.whenReady()
    const base = await service.createBase({ name: 'Reader test' })
    const pdfs = new Set(cases.flatMap(c => c.sources.map(s => s.file)).filter(f => f.endsWith('.pdf')))
    for (const file of pdfs) await service.importFileFromPath(base.id, join(root, file))
    await service.importDirectory({ baseId: base.id, path: join(home, 'drive') })
    await service.waitForIdle()
    const docs = service.listDocuments(base.id).filter(doc => doc.chunkCount)
    console.error('Indexed documents', docs.length, 'passages', docs.reduce((n,d) => n + d.chunkCount, 0))
    if (docs.length !== 96 + pdfs.size) throw Error('Incomplete fixture import')
    return await run({ service, docs, cases, base, home, mode, model: modelCache ? model : null })
  } finally {
    await fiber?.dispose()
    await rm(home, { recursive: true, force: true })
  }
}
