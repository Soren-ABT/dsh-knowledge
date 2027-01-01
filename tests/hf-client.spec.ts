import { afterEach, describe, expect, it, vi } from 'vitest'
import { KnowledgeApi } from '../src/ui/client/api.js'
import { en, zh } from '../src/ui/client/locales.js'

afterEach(() => { vi.unstubAllGlobals() })

describe('direct Hugging Face client', () => {
  function setup() {
    const requests: Array<{ path: string; method: string; body?: unknown; signal?: AbortSignal | null }> = []
    vi.stubGlobal('fetch', async (path: string, init: RequestInit) => {
      requests.push({
        path,
        method: init.method ?? 'GET',
        body: init.body === undefined ? undefined : JSON.parse(String(init.body)),
        signal: init.signal,
      })
      return Response.json({ ok: true, value: {} })
    })
    return { api: new KnowledgeApi(), requests }
  }

  it('keeps a task discriminator for every action on the same repository', async () => {
    const { api, requests } = setup()
    const id = 'owner/model'
    for (const kind of ['embedding', 'reranking', 'tokenizer'] as const) {
      const offset = requests.length
      await api.registerCustomLocalModel(id, kind)
      await api.downloadLocalModel(id, kind)
      await api.cancelLocalModel(id, kind)
      await api.selfTestLocalModel(id, kind)
      await api.removeLocalModel(id, kind)
      const query = `?model=owner%2Fmodel&kind=${kind}`
      expect(requests.slice(offset)).toMatchObject([
        { method: 'POST', path: '/knowledge/local-models/custom', body: { id, kind } },
        { method: 'POST', path: '/knowledge/local-models/download' + query },
        { method: 'POST', path: '/knowledge/local-models/cancel' + query },
        { method: 'POST', path: '/knowledge/local-models/self-test', body: { id, kind } },
        { method: 'DELETE', path: '/knowledge/local-models/remove' + query },
      ])
    }
  })

  it('preserves the legacy custom reranker wire format when the kind is omitted', async () => {
    const { api, requests } = setup()
    const id = 'owner/reranker'
    await api.registerCustomLocalReranker(id)
    await api.selfTestLocalModel(id)
    await api.downloadLocalModel(id)
    expect(requests.map(request => request.body)).toStrictEqual([{ id }, { id }, undefined])
    expect(requests[2].path).toBe('/knowledge/local-models/download?model=owner%2Freranker')
  })

  it('sends the exact preview text in a cancellable POST body only to the DSH host', async () => {
    const { api, requests } = setup()
    const controller = new AbortController()
    const text = '  中文  #?🪷\n'
    const id = 'owner/model'
    await api.tokenizeLocalText(id, text, controller.signal)
    expect(requests).toMatchObject([
      { method: 'POST', path: '/knowledge/local-models/tokenize', body: { id, text } },
    ])
    controller.abort()
    expect(requests[0].signal?.aborted).toBe(true)
  })

  it('explains ONNX compatibility, tokenizer files and optional external services in both locales', () => {
    for (const copy of [en, zh]) {
      expect(copy.localModelsDesc).toContain('Hugging Face')
      expect(copy.localModelsDesc).toContain('Ollama')
      expect(copy.customEmbeddingHint).toContain('q8 ONNX')
      expect(copy.customRerankHint).toContain('logit')
      expect(copy.customTokenizerHint).toContain('tokenizer.json')
      expect(copy.customTokenizerHint).toContain('tokenizer_config.json')
      expect(copy.tokenizerPathHint).toContain('DSH_KNOWLEDGE_TOKENIZER_DIR')
      expect(copy.tokenizerCount).toContain('{count}')
    }
  })
})
