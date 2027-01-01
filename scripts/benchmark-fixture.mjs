import { createRequire } from 'node:module'

// Count with the implementation installed by the checkout under test. A
// historical --root may predate the direct dependency. Never fall back to
// another implementation when a current checkout is missing its dependency.
export function benchmarkTokenizer(require) {
  try {
    const load = require('./package.json').dependencies?.['@huggingface/tokenizers']
      ? require : createRequire(require.resolve('@huggingface/transformers'))
    return load('@huggingface/tokenizers').Tokenizer
  } catch (error) {
    if (error.code !== 'MODULE_NOT_FOUND') throw error
    throw new Error('Check --root and install the dependencies of that checkout before measuring token counts. ' + error.message)
  }
}

export const CONFIG = {
  embeddingProvider: 'none', embeddingBaseUrl: '', embeddingModel: '', embeddingApiKey: '',
  rerankModel: '', rerankBaseUrl: '', rerankApiKey: '', smartChunk: true,
  chunkSeparator: '\n\n', chunkSize: 800, chunkOverlap: 100, topK: 3,
  searchMode: 'lexical', similarityThreshold: 0, mmrDiversity: 0,
  rrfVectorWeight: 1, embeddingBatchSize: 32, siblingChunks: 1,
  localModelCacheDir: '', hfEndpoint: '', chunkStorePath: '',
  documentProcessorProvider: 'builtin', mineruApiKey: '', mineruApiHost: '',
  semanticChunk: false, semanticChunkThreshold: 0.75, chunkTokenLimit: 0,
  conflictStrategy: 'rename', urlRefreshHours: 0, imageCaptionProvider: 'off',
  imageCaptionModel: '', imageCaptionBaseUrl: '', imageCaptionApiKey: '',
  resumeInterruptedOnStartup: false, autoRetrieve: true, autoRetrieveWeight: 3,
  localWorkerIdleTimeoutMs: 60_000,
}

export function fakeWebServer() {
  return { register: () => () => {} }
}

// Supply only the host's metadata facility. The plugin then opens the real
// SQLite chunk store, including FTS5, triggers, joins and context windows.
export function metadataDomain(onEntries = () => {}) {
  let global = { overrides: {}, groups: [], enabled: true, enabledBaseIds: [] }
  const tables = new Map()
  return {
    name: 'knowledge',
    global: { get: () => global, set: async value => { global = value } },
    table(name) {
      if (!tables.has(name)) {
        const data = new Map()
        tables.set(name, {
          get size() { return data.size },
          get: key => data.get(key), keys: () => data.keys(), entries: () => {
            onEntries(name, data.size)
            // DSH DomainKV returns a snapshot, including its allocation cost.
            return Array.from(data.entries())
          },
          put: async (key, value) => { data.set(key, value) },
          delete: async key => data.delete(key),
          deleteMany: async keys => keys.filter(key => data.delete(key)).length,
          update: async (key, fn) => {
            if (!data.has(key)) throw new Error('missing metadata key')
            const value = fn(data.get(key))
            data.set(key, value)
            return value
          },
        })
      }
      return tables.get(name)
    },
    close: async () => {},
  }
}

function normalize(text) {
  return text.replace(/[\s\p{P}\p{S}]/gu, '').toLowerCase()
}

function sentences(text) {
  return text.split(/[。！？!?\n]+/).map(value => value.trim()).filter(Boolean)
}

export function recallFromText(groundTruth, text) {
  const context = normalize(text)
  const expected = sentences(groundTruth).map(normalize).filter(value => value.length >= 4)
  if (expected.length === 0) return 0
  return expected.filter(value => context.includes(value)).length / expected.length
}
