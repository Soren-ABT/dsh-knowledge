import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { KnowledgeApi } from '../src/ui/client/api.ts'
import { Config } from '../src/knowledge/config.ts'

const host = createRequire(new URL('../../dsh/package.json', import.meta.url))
const { JSDOM } = host('jsdom')
let fixture, win, doc

// Run the real panel, including portals, effects, controlled inputs and async
// state changes. Only replace the host service boundary.
beforeAll(async () => {
  const result = await build({
    stdin: {
      loader: 'tsx',
      resolveDir: fileURLToPath(new URL('../', import.meta.url)),
      contents: `
        import { createRoot } from 'react-dom/client'
        import { flushSync } from 'react-dom'
        import { KnowledgePanel } from './src/ui/client/KnowledgeSection'
        import { createKnowledgePanelStore } from './src/ui/client/panel-store'
        const store = createKnowledgePanelStore()
        store.toggle()
        const root = createRoot(document.getElementById('root'))
        flushSync(() => root.render(<KnowledgePanel store={store} api={window.api} t={key => key} />))
        window.unmount = () => root.unmount()
      `,
    },
    nodePaths: [fileURLToPath(new URL('../../dsh/packages/client/web/node_modules/', import.meta.url))],
    bundle: true, write: false, jsx: 'automatic', platform: 'browser',
    define: { 'process.env.NODE_ENV': '"production"' },
  })
  fixture = result.outputFiles[0].text
})

const totals = {documentCount: 1, storedDocCount: 1, charCount: 120, tokenCount: 30, chunkCount: 1}
const bases = ['A', 'B'].map(id => ({id, name: 'Library ' + id, updatedAt: 1, ...totals}))
const entry = id => ({id: 'doc-' + id, baseId: id, title: 'Manual ' + id,
  sourceType: 'text', status: 'pending', createdAt: 1, updatedAt: 1, ...totals})
const result = (text, overrides = {}) => ({
  mode: 'lexical', scoreKind: 'lexical_relevance', elapsedMs: 18, reranked: false, total: 1,
  hits: [{chunkId: 'chunk-1', docId: 'doc-A', index: 1, documentTitle: 'Policy',
    heading: 'Leave', baseId: 'A', score: 0.68, text, sourceSpans: [{pageIndex: 2, blockId: '11'}]}],
  ...overrides,
})
const until = assertion => vi.waitFor(assertion, {interval: 10, timeout: 3000})
const drawer = () => doc.querySelector('[role="dialog"][aria-label="recallTest"]')
const button = (label, root = doc) => Array.from(root.querySelectorAll('button')).find(b => b.textContent.includes(label))
const submit = () => button('searchButton', drawer()).click()
const queryInput = () => drawer().querySelector('input[placeholder="searchPlaceholder"]')

async function mount(patch = {}) {
  win = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
    runScripts: 'outside-only', url: 'http://localhost/', pretendToBeVisual: true,
  }).window
  doc = win.document
  win.api = {
    listBases: async () => bases, getConfig: async () => ({embeddingProvider: 'none'}),
    listGroups: async () => [], listLocalModels: async () => [],
    getKnowledgeToggle: async () => ({enabled: true, enabledBaseIds: null}),
    stats: async () => totals, listDocuments: async id => [entry(id)],
    getIndexingStatus: async () => [], ...patch,
  }
  win.eval(fixture)
  await until(() => expect(doc.querySelector('.kb-panel-header').textContent).toContain('kbInvocation'))
}

afterEach(() => {
  win?.unmount?.()
  win?.close()
})

async function select(index = 0) {
  doc.querySelectorAll('.kb-card')[index].click()
  await until(() => expect(doc.querySelector('main').textContent).toContain('Manual ' + bases[index].id))
}

async function recall() {
  button('recallTest').click()
  await until(() => expect(drawer()).toBeTruthy())
}

function type(input, text) {
  Object.getOwnPropertyDescriptor(win.HTMLInputElement.prototype, 'value').set.call(input, text)
  input.dispatchEvent(new win.Event('input', {bubbles: true}))
}

describe('recall test', () => {
  it('forwards grouping in JSON and cancellation only in the fetch options', async () => {
    const abort = new AbortController()
    const fetch = vi.fn(async () => Response.json({ok: true, value: result('Hello')}))
    vi.stubGlobal('fetch', fetch)
    try {
      const request = {query: 'hello', baseId: 'A', groupByDocument: true, exactVector: true}
      await new KnowledgeApi().search(request, abort.signal)
      const [url, options] = fetch.mock.calls[0]
      expect(url).toBe('/knowledge/search')
      expect(JSON.parse(options.body)).toEqual(request)
      expect(options.signal.aborted).toBe(false)
      abort.abort()
      expect(options.signal.aborted).toBe(true)
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it.each([
    ['lexical', {}],
    ['auto', {searchMode: 'lexical'}],
    ['auto', {embeddingProvider: 'none'}],
  ])('hides the vector override for lexical-only recall (%s, %o)', async (searchMode, config) => {
    await mount({
      getConfig: async () => ({...Config({}), embeddingProvider: 'openai', searchMode, vectorIndex: 'int8'}),
      listBases: async () => [{...bases[0], config}],
    })
    await select()
    await recall()
    expect(drawer().textContent).not.toContain('vectorForceExact')
  })

  it('uses the effective base mode and distinguishes actual rescoring from forced exact search', async () => {
    const search = vi.fn(async args => result('invoice', {retrieval: {
      requestedMode: 'vector', effectiveMode: 'vector',
      lexical: {attempted: false, succeeded: false, returnedCount: 0},
      vector: {attempted: true, succeeded: true, returnedCount: 1,
        ...(args.exactVector ? {vectorMode: 'exact'} : {vectorMode: 'int8', rescored: 64})},
    }}))
    await mount({
      search,
      getConfig: async () => ({...Config({}), embeddingProvider: 'openai', searchMode: 'lexical', vectorIndex: 'int8'}),
      listBases: async () => [{...bases[0], config: {searchMode: 'vector'}}],
    })
    await select()
    await recall()
    const force = [...drawer().querySelectorAll('label')].find(label => label.textContent.includes('vectorForceExact'))
      ?.querySelector('input')
    expect(force?.checked).toBe(false)
    type(queryInput(), 'invoice')
    submit()
    await until(() => expect(drawer().textContent).toContain('vectorInt8'))
    expect(drawer().textContent).toContain('vectorRescored')
    expect(search.mock.calls[0][0]).toEqual({query: 'invoice', baseId: 'A'})
    force.click()
    await until(() => expect(drawer().textContent).not.toContain('vectorInt8'))
    submit()
    await until(() => expect(drawer().textContent).toContain('vectorExact'))
    expect(drawer().textContent).not.toContain('vectorRescored')
    expect(search.mock.calls[1][0]).toEqual({query: 'invoice', baseId: 'A', exactVector: true})
  })

  it('replays history in the same base and clears private queries when changing bases', async () => {
    const search = vi.fn(async () => result('Answer'))
    await mount({search})
    await select()
    await recall()
    type(queryInput(), 'sensitive query')
    submit()
    await until(() => expect(drawer().querySelector('[aria-label="recallHistory"]')).toBeTruthy())
    drawer().querySelector('button[aria-label="close"]').click()
    await until(() => expect(drawer()).toBeNull())
    await recall()
    drawer().querySelector('[aria-label="recallHistory"]').click()
    await until(() => expect(button('sensitive query', drawer())).toBeTruthy())
    button('sensitive query', drawer()).click()
    await until(() => expect(search).toHaveBeenCalledTimes(2))
    expect(search.mock.calls[1][0].baseId).toBe('A')
    drawer().querySelector('button[aria-label="close"]').click()
    await select(1)
    await recall()
    expect(queryInput().value).toBe('')
    expect(drawer().querySelector('[aria-label="recallHistory"]')).toBeNull()
  })

  it('discards stale successes and failures on edit, close and base change', async () => {
    const first = Promise.withResolvers()
    const second = Promise.withResolvers()
    const search = vi.fn().mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise)
    await mount({search})
    await select()
    await recall()
    type(queryInput(), 'old')
    submit()
    await until(() => expect(drawer().textContent).toContain('recallSearching'))
    type(queryInput(), 'new')
    first.resolve(result('stale results'))
    await until(() => expect(button('searchButton', drawer()).disabled).toBe(false))
    expect(drawer().textContent).not.toContain('stale results')
    submit()
    await until(() => expect(search).toHaveBeenCalledTimes(2))
    drawer().querySelector('button[aria-label="close"]').click()
    await select(1)
    await recall()
    second.reject(new Error('expired request'))
    await until(() => expect(queryInput().value).toBe(''))
    expect(drawer().querySelector('[aria-label="recallHistory"]')).toBeNull()
    expect(doc.body.textContent).not.toContain('expired request')
    expect(search.mock.calls[1][1]?.aborted).toBe(true)
  })

  it('keeps grouping opt-in and reports the effective search, fallback and empty state', async () => {
    const search = vi.fn(async () => result('', {hits: [], retrieval: {
      requestedMode: 'hybrid', effectiveMode: 'lexical',
      lexical: {attempted: true, succeeded: true, returnedCount: 0},
      vector: {attempted: true, succeeded: false, returnedCount: 0, errorCode: 'vector_unavailable'},
    }}))
    await mount({search})
    await select()
    await recall()
    const grouped = drawer().querySelector('input[type=checkbox]')
    expect(grouped?.checked).toBe(false)
    type(queryInput(), '年假')
    queryInput().dispatchEvent(new win.KeyboardEvent('keydown', {key: 'Enter', isComposing: true, bubbles: true}))
    expect(search).not.toHaveBeenCalled()
    submit()
    await until(() => expect(drawer().textContent).toContain('recallNoMatches'))
    expect(search.mock.calls[0][0]).toEqual({query: '年假', baseId: 'A'})
    expect(drawer().textContent).toContain('modeLexical')
    expect(drawer().textContent).toContain('vector_unavailable')
    expect(drawer().textContent).not.toContain('recallTopScore')
    grouped.click()
    await until(() => expect(drawer().textContent).not.toContain('recallNoMatches'))
    submit()
    await until(() => expect(search.mock.calls[1][0]).toEqual({query: '年假', baseId: 'A', groupByDocument: true}))
  })

  it('labels reciprocal rank scores and copies a traceable page and chunk without implying a probability', async () => {
    await mount({search: async () => result('First line\nSecond line', {scoreKind: 'rrf'})})
    const writeText = vi.fn().mockRejectedValueOnce(new Error('denied')).mockResolvedValueOnce(undefined)
    Object.defineProperty(win.navigator, 'clipboard', {value: {writeText}})
    await select()
    await recall()
    type(queryInput(), 'policy')
    submit()
    await until(() => expect(drawer().querySelector('[aria-label="recallCopy"]')).toBeTruthy())
    expect(drawer().textContent).toContain('RRF')
    expect(drawer().textContent).not.toContain('%')
    const copy = drawer().querySelector('[aria-label="recallCopy"]')
    copy.click()
    await until(() => expect(drawer().textContent).toContain('recallCopyFailed'))
    copy.click()
    await until(() => expect(drawer().textContent).not.toContain('recallCopyFailed'))
    expect(writeText.mock.calls[1][0]).toContain('> First line\n> Second line')
    expect(writeText.mock.calls[1][0]).toContain('Policy / Leave')
    expect(writeText.mock.calls[1][0]).toContain('#2')
    expect(writeText.mock.calls[1][0]).toContain('sourcePage')
  })
})

describe('retrieval settings', () => {
  const toggle = () => doc.querySelector('[aria-label="baseRerankEnabled"]')
  const settings = () => doc.querySelector('[role="dialog"][aria-label="baseSettings"]')
  const model = () => settings().querySelector('input[list^="kb-rerank-"]')
  async function mountSettings(config) {
    const updateBase = vi.fn(async () => ({}))
    const setConfig = vi.fn()
    await mount({
      updateBase, setConfig,
      listBases: async () => [{...bases[0], config}],
      getConfig: async () => ({...Config({}), rerankModel: 'shared', searchMode: 'lexical'}),
      getModelSuggestions: async () => ({embedding: [], local: [], rerank: []}),
    })
    await select()
    doc.querySelector('main button[aria-label="settings"]').click()
    await until(() => expect(toggle()).toBeTruthy())
    return {updateBase, setConfig}
  }

  it('saves the vector index only in global settings', async () => {
    const {updateBase, setConfig} = await mountSettings({})
    const selector = () => settings().querySelector('select[aria-label="vectorIndex"]')
    expect(selector()).toBeNull()
    button('scopeGlobal', settings()).click()
    await until(() => expect(selector()?.value).toBe('exact'))
    selector().value = 'int8'
    selector().dispatchEvent(new win.Event('change', {bubbles: true}))
    await until(() => expect(button('save', settings()).disabled).toBe(false))
    button('save', settings()).click()
    await until(() => expect(setConfig).toHaveBeenCalledExactlyOnceWith({vectorIndex: 'int8'}))
    expect(updateBase).not.toHaveBeenCalled()
  })

  it('defaults to inheritance, resets cleanly and disables only the chosen base', async () => {
    const {updateBase, setConfig} = await mountSettings({})
    expect(toggle().checked).toBe(true)
    expect(model().value).toBe('shared')
    expect(button('save', settings()).disabled).toBe(true)
    toggle().click()
    await until(() => expect(model().disabled).toBe(true))
    expect(settings().textContent).not.toContain('thresholdHint')
    button('reset', settings()).click()
    await until(() => expect(toggle().checked).toBe(true))
    button('scopeGlobal', settings()).click()
    await until(() => expect(toggle()).toBeNull())
    expect(model().disabled).toBe(false)
    button('scopeBase', settings()).click()
    await until(() => expect(toggle()).toBeTruthy())
    toggle().click()
    await until(() => expect(button('save', settings()).disabled).toBe(false))
    button('save', settings()).click()
    await until(() => expect(updateBase).toHaveBeenCalledExactlyOnceWith('A', {config: {rerankEnabled: false}}))
    expect(setConfig).not.toHaveBeenCalled()
  })

  it('restores a disabled pinned model without overwriting its credentials or vector threshold', async () => {
    const {updateBase} = await mountSettings({
      rerankEnabled: false, rerankModel: 'shared', rerankApiKey: 'keep', searchMode: 'vector',
    })
    expect(toggle().checked).toBe(false)
    expect(model().disabled).toBe(true)
    expect(settings().textContent).toContain('thresholdHint')
    toggle().click()
    await until(() => expect(model().disabled).toBe(false))
    expect(model().value).toBe('shared')
    button('save', settings()).click()
    await until(() => expect(updateBase).toHaveBeenCalledExactlyOnceWith('A', {config: {rerankEnabled: true}}))
  })
})

describe('knowledge panel lifecycle', () => {
  it('offers a first-use action when there are no bases', async () => {
    await mount({listBases: async () => []})
    const start = button('newBase', doc.querySelector('main'))
    expect(start).toBeTruthy()
    start.click()
    await until(() => expect(doc.querySelectorAll('[role="dialog"]').length).toBe(2))
  })

  it('does not label lexical-only documents pending or show stale rows when changing bases', async () => {
    const delayed = Promise.withResolvers()
    await mount({listDocuments: async id => id === 'A' ? [entry(id)] : delayed.promise})
    await select()
    expect(doc.querySelector('main').textContent).toContain('lexicalOnly')
    doc.querySelectorAll('.kb-card')[1].click()
    await until(() => expect(doc.querySelector('main').textContent).toContain('Library B'))
    expect(doc.querySelector('main').textContent).not.toContain('Manual A')
    delayed.resolve([entry('B')])
    await until(() => expect(doc.querySelector('main').textContent).toContain('Manual B'))
    type(doc.querySelector('input[placeholder="searchBases"]'), 'impossible')
    await until(() => expect(doc.querySelector('aside').textContent).toContain('noMatchingBases'))
  })

  it('distinguishes a failed list request from an empty base and retries in place', async () => {
    const listDocuments = vi.fn().mockRejectedValueOnce(new Error('snapshot unavailable')).mockResolvedValue([entry('A')])
    await mount({listDocuments})
    doc.querySelector('.kb-card').click()
    await until(() => expect(doc.querySelector('main').textContent).toContain('snapshot unavailable'))
    expect(doc.querySelector('main').textContent).not.toContain('firstUploadTitle')
    button('evidenceRetry', doc.querySelector('main')).click()
    await until(() => expect(doc.querySelector('main').textContent).toContain('Manual A'))
    expect(doc.querySelector('main').textContent).not.toContain('snapshot unavailable')
  })

  it('stops polling a durable indexing failure and keeps its error visible', async () => {
    const getIndexingStatus = vi.fn(async () => [{docId: 'doc-A', baseId: 'A', status: 'failed', phase: 'embedding', progress: 25}])
    const failed = {...entry('A'), status: 'failed', embeddingError: 'provider refused', embeddingProgress: {completed: 1, total: 4}}
    const listDocuments = vi.fn(async () => [failed])
    await mount({getIndexingStatus, listDocuments})
    await select()
    await until(() => expect(getIndexingStatus).toHaveBeenCalled())
    await new Promise(resolve => setTimeout(resolve, 950))
    expect(getIndexingStatus).toHaveBeenCalledOnce()
    expect(listDocuments).toHaveBeenCalledOnce()
    expect(doc.querySelector('main [role="img"][aria-label*="provider refused"]').title).toContain('1/4')
    expect(doc.querySelector('main .kb-spinner')).toBeNull()
  })

  it('reconciles a job that finishes between the initial snapshot and the first poll', async () => {
    const listDocuments = vi.fn().mockResolvedValueOnce([{...entry('A'), status: 'processing', indexingPhase: 'parsing'}])
      .mockResolvedValue([{...entry('A'), status: 'completed'}])
    await mount({listDocuments})
    await select()
    await until(() => expect(doc.querySelector('main').textContent).toContain('ready'))
    expect(listDocuments).toHaveBeenCalledTimes(2)
  })

  it('never moves a pending replacement dialog into another base', async () => {
    const pending = Promise.withResolvers()
    const addFiles = vi.fn(() => pending.promise)
    await mount({addFiles})
    await select()
    const input = doc.querySelector('input[type=file]')
    Object.defineProperty(input, 'files', {value: [new win.File(['x'], 'manual.txt')]})
    input.dispatchEvent(new win.Event('change', {bubbles: true}))
    await until(() => expect(addFiles).toHaveBeenCalledOnce())
    await select(1)
    pending.resolve({status: 'conflicts', conflicts: ['manual.txt']})
    await until(() => expect(doc.body.textContent).toContain('importTargetChanged'))
    expect(doc.querySelector('[aria-label="conflictDialogTitle"]')).toBeNull()
  })
})

describe('document navigation and request lifetimes', () => {
  const labelled = label => doc.querySelector('main [aria-label="' + label + '"]')
  const hide = hidden => {
    Object.defineProperty(doc, 'hidden', {configurable: true, value: hidden})
    doc.dispatchEvent(new win.Event('visibilitychange'))
  }

  it('aborts a replaced snapshot and ignores late data even on a host that cannot cancel', async () => {
    const slow = Promise.withResolvers()
    const listDocuments = vi.fn(id => id === 'A' ? slow.promise : [entry(id)])
    await mount({listDocuments})
    doc.querySelector('.kb-card').click()
    await until(() => expect(listDocuments).toHaveBeenCalledOnce())
    await select(1)
    expect(listDocuments.mock.calls[0][1].aborted).toBe(true)
    slow.resolve([entry('A')])
    await new Promise(resolve => setTimeout(resolve, 30))
    expect(doc.querySelector('main').textContent).not.toContain('Manual A')
    expect(doc.querySelector('main').textContent).toContain('Manual B')
  })

  it('pauses hidden indexing and local-model polling, resumes once, and releases requests on close', async () => {
    const first = Promise.withResolvers()
    const second = Promise.withResolvers()
    const getLocalModelStatus = vi.fn().mockReturnValueOnce(first.promise).mockReturnValue(second.promise)
    const getIndexingStatus = vi.fn(async () => [])
    await mount({
      getConfig: async () => ({embeddingProvider: 'local', embeddingModel: 'test/model'}),
      getLocalModelStatus, getIndexingStatus,
    })
    hide(true)
    await select()
    expect(getLocalModelStatus).not.toHaveBeenCalled()
    expect(getIndexingStatus).not.toHaveBeenCalled()
    hide(false)
    await until(() => expect(getLocalModelStatus).toHaveBeenCalledOnce())
    await until(() => expect(getIndexingStatus).toHaveBeenCalledOnce())
    hide(true)
    expect(getLocalModelStatus.mock.calls[0][1].aborted).toBe(true)
    hide(false)
    await until(() => expect(getLocalModelStatus).toHaveBeenCalledTimes(2))
    first.resolve({status: 'error', progress: 0, message: 'stale message'})
    await new Promise(resolve => setTimeout(resolve, 20))
    expect(doc.body.textContent).not.toContain('localModelStatusLabel')
    win.unmount()
    expect(getLocalModelStatus.mock.calls[1][1].aborted).toBe(true)
    second.resolve({status: 'ready', progress: 100})
    hide(false)
    expect(getLocalModelStatus).toHaveBeenCalledTimes(2)
  })

  it('polls ready local models slowly and does not reload unrelated base settings after a status transition', async () => {
    const getConfig = vi.fn(async () => ({embeddingProvider: 'local', embeddingModel: 'test/model'}))
    const getLocalModelStatus = vi.fn(async () => ({model: 'test/model', status: 'ready', progress: 100}))
    const listDocuments = vi.fn().mockResolvedValueOnce([{...entry('A'), status: 'processing'}])
      .mockResolvedValue([{...entry('A'), status: 'completed'}])
    const listGroups = vi.fn(async () => [])
    await mount({getConfig, listGroups, listDocuments, getLocalModelStatus})
    await select()
    await until(() => expect(listDocuments).toHaveBeenCalledTimes(2))
    await new Promise(resolve => setTimeout(resolve, 980))
    expect(getLocalModelStatus).toHaveBeenCalledOnce()
    expect(getConfig).toHaveBeenCalledOnce()
    expect(listGroups).toHaveBeenCalledOnce()
  })

  it('fetches only the visible tab and chunk page, discards stale text and rejects duplicate pages', async () => {
    const slow = Promise.withResolvers()
    const getDocument = vi.fn(() => slow.promise)
    const listChunks = vi.fn(async (_id, _limit, offset) => {
      const index = offset === 200 ? 0 : offset
      return [{id: 'chunk-' + index, index, text: 'content-' + index}]
    })
    await mount({getDocument, listChunks, listDocuments: async () => [{...entry('A'), chunkCount: 230}]})
    await select()
    labelled('Manual A').parentElement.click()
    await until(() => expect(getDocument).toHaveBeenCalledOnce())
    expect(getDocument.mock.calls[0][1]).toEqual({rawTextLimit: 200000})
    expect(listChunks).not.toHaveBeenCalled()
    button('chunks (').click()
    await until(() => expect(doc.querySelector('main').textContent).toContain('content-0'))
    expect(getDocument.mock.calls[0][2].aborted).toBe(true)
    slow.resolve({rawText: 'stale preview'})
    labelled('pageNext').click()
    await until(() => expect(doc.querySelector('main').textContent).toContain('content-100'))
    expect(doc.querySelector('main').textContent).not.toContain('stale preview')
    expect(doc.querySelector('main').textContent).not.toContain('content-0')
    labelled('pageNext').click()
    await until(() => expect(doc.querySelector('main [role=alert]')?.textContent).toContain('chunkPageChanged'))
    expect(listChunks.mock.calls.map(call => call.slice(0, 3))).toEqual([
      ['doc-A', 100, 0], ['doc-A', 100, 100], ['doc-A', 100, 200],
    ])
    expect(listChunks.mock.calls[1][3].aborted).toBe(true)
    expect(getDocument).toHaveBeenCalledOnce()
  })

  it('releases PDF URLs on tab changes and bypasses both text and chunk requests on first view', async () => {
    const getDocument = vi.fn()
    const listChunks = vi.fn(async () => [])
    await mount({getDocument, listChunks,
      listDocuments: async () => [{...entry('A'), sourceType: 'file', fileName: 'example.pdf'}]})
    win.AbortController = AbortController
    win.AbortSignal = AbortSignal
    win.Blob = Blob
    win.fetch = vi.fn(async () => new Response('%PDF-1.7'))
    win.URL.createObjectURL = vi.fn(() => 'blob:http://localhost/preview')
    win.URL.revokeObjectURL = vi.fn()
    await select()
    labelled('Manual A').parentElement.click()
    await until(() => expect(doc.querySelector('main iframe')?.src).toBe('blob:http://localhost/preview#page=1'))
    expect(win.fetch.mock.calls[0][0]).toBe('/knowledge/documents/doc-A/raw')
    expect(listChunks).not.toHaveBeenCalled()
    expect(getDocument).not.toHaveBeenCalled()
    button('chunks (').click()
    await until(() => expect(listChunks).toHaveBeenCalledOnce())
    expect(win.fetch.mock.calls[0][1].signal.aborted).toBe(true)
    expect(win.URL.revokeObjectURL.mock.calls).toEqual([['blob:http://localhost/preview']])
  })

  it('supports keyboard menu focus, explicit page jumps, and returning from a chunk-only view', async () => {
    const getDocument = vi.fn()
    const listChunks = vi.fn(async () => [])
    const items = Array.from({length: 240}, (_, i) => ({...entry('A'), id: 'item-' + i, title: 'Manual A ' + i}))
    await mount({getDocument, listChunks, listDocuments: async () => items})
    await select()
    const input = labelled('pageJump')
    input.value = '2'
    input.form.dispatchEvent(new win.Event('submit', {bubbles: true, cancelable: true}))
    await until(() => expect(labelled('Manual A 100')).toBeTruthy())
    const more = labelled('rowActions · Manual A 100')
    more.click()
    await until(() => expect(doc.activeElement.textContent).toContain('viewSource'))
    expect(more.getAttribute('aria-expanded')).toBe('true')
    doc.activeElement.dispatchEvent(new win.KeyboardEvent('keydown', {key: 'Escape', bubbles: true, cancelable: true}))
    await until(() => expect(doc.activeElement === more).toBe(true))
    more.click()
    await until(() => expect(button('viewChunks')).toBeTruthy())
    button('viewChunks').click()
    await until(() => expect(listChunks).toHaveBeenCalledOnce())
    expect(getDocument).not.toHaveBeenCalled()
    button('back').click()
    await until(() => expect(labelled('Manual A 100')).toBeTruthy())
    expect(labelled('pageJump').value).toBe('2')
  })

  it('uses offset and bounded payloads with cancellation through the real API wrapper', async () => {
    const fetch = vi.fn(async () => Response.json({ok: true, value: []}))
    vi.stubGlobal('fetch', fetch)
    try {
      const controller = new AbortController()
      await new KnowledgeApi().listChunks('doc/a', 100, 200, controller.signal)
      const [url, options] = fetch.mock.calls[0]
      expect(url).toBe('/knowledge/documents/doc%2Fa/chunks?limit=100&offset=200&includeEmbeddings=false')
      expect(options.signal.aborted).toBe(false)
      controller.abort()
      expect(options.signal.aborted).toBe(true)
    } finally {
      vi.unstubAllGlobals()
    }
  })
})

describe('scoped document actions', () => {
  const folder = {...entry('A'), id: 'folder', sourceType: 'directory'}
  const child = {...entry('A'), id: 'inside', title: 'Inside', parentDirectoryId: folder.id}
  const sibling = {...entry('A'), id: 'sibling', title: 'Outside'}
  const checkbox = title => doc.querySelector('main [role="checkbox"][aria-label="' + title + '"]')
  const confirm = () => doc.querySelector('div[role="dialog"] .kb-danger-primary:not(main button)')

  it('clears checks on page and filter changes and deletes only visible filtered IDs', async () => {
    const items = Array.from({length: 102}, (_, i) => ({
      ...entry('A'), id: 'item-' + i, title: 'Manual A ' + i,
      fileName: i === 99 ? 'REPORT.csv' : undefined,
      url: i === 100 ? 'https://example.org/report' : undefined,
    }))
    const getDeleteImpact = vi.fn(async id => ({id, requiresRecursive: false}))
    const deleteDocuments = vi.fn(async ids => ({deleted: ids.length}))
    await mount({listDocuments: async () => items, getDeleteImpact, deleteDocuments})
    await select()
    checkbox('selectAll').click()
    await until(() => expect(button('bulkDelete')).toBeTruthy())
    doc.querySelector('button[aria-label="pageLast"]').click()
    await until(() => expect(checkbox('Manual A 101')).toBeTruthy())
    expect(checkbox('Manual A 99')).toBeNull()
    expect(button('bulkDelete')).toBeUndefined()
    checkbox('Manual A 101').click()
    await until(() => expect(button('bulkDelete')).toBeTruthy())
    const search = doc.querySelector('[aria-label="searchDirectory"]')
    type(search, 'no match')
    await until(() => expect(doc.querySelector('main').textContent).toContain('noMatchingDocuments'))
    expect(button('bulkDelete')).toBeUndefined()
    type(search, 'report')
    await until(() => expect(checkbox('Manual A 99')).toBeTruthy())
    expect(checkbox('Manual A 100')).toBeTruthy()
    expect(checkbox('Manual A 101')).toBeNull()
    expect(checkbox('selectAll').getAttribute('aria-checked')).toBe('false')
    checkbox('selectAll').click()
    await until(() => expect(button('bulkDelete')).toBeTruthy())
    button('bulkDelete').click()
    await until(() => expect(confirm()).toBeTruthy())
    confirm().click()
    await until(() => expect(deleteDocuments).toHaveBeenCalledOnce())
    expect(deleteDocuments.mock.calls[0]).toEqual([['item-99', 'item-100'], false])
  })

  it('limits delete previews to six concurrent requests and stops issuing them if selection changes', async () => {
    const items = Array.from({length: 50}, (_, i) => ({...entry('A'), id: 'item-' + i, title: 'Manual A ' + i}))
    const pending = Promise.withResolvers()
    const getDeleteImpact = vi.fn(() => pending.promise)
    const deleteDocuments = vi.fn()
    await mount({listDocuments: async () => items, getDeleteImpact, deleteDocuments})
    await select()
    checkbox('selectAll').click()
    await until(() => expect(button('bulkDelete')).toBeTruthy())
    button('bulkDelete').click()
    await until(() => expect(confirm()).toBeTruthy())
    confirm().click()
    await until(() => expect(getDeleteImpact).toHaveBeenCalledTimes(6))
    checkbox('Manual A 0').click()
    await until(() => expect(checkbox('Manual A 0').getAttribute('aria-checked')).toBe('false'))
    pending.resolve({requiresRecursive: false})
    await until(() => expect(doc.body.textContent).toContain('selectionChanged'))
    expect(getDeleteImpact).toHaveBeenCalledTimes(6)
    expect(deleteDocuments).not.toHaveBeenCalled()
  })

  it('limits select-all delete to the displayed folder, even with more children below the page limit', async () => {
    const children = Array.from({length: 101}, (_, i) => ({...child, id: 'child-' + i, title: 'Inside ' + i}))
    const getDeleteImpact = vi.fn(async id => ({id, requiresRecursive: false}))
    const deleteDocuments = vi.fn(async ids => ({deleted: ids.length}))
    await mount({listDocuments: async () => [folder, sibling, ...children], getDeleteImpact, deleteDocuments})
    await select()
    checkbox(folder.title).parentElement.click()
    await until(() => expect(checkbox('Inside 99')).toBeTruthy())
    expect(checkbox('Inside 100')).toBeNull()
    checkbox('selectAll').click()
    await until(() => expect(button('bulkDelete')).toBeTruthy())
    button('bulkDelete').click()
    await until(() => expect(confirm()).toBeTruthy())
    confirm().click()
    await until(() => expect(deleteDocuments).toHaveBeenCalledOnce())
    const expected = children.slice(0, 100).map(row => row.id)
    expect(deleteDocuments.mock.calls[0]).toEqual([expected, false])
    expect(getDeleteImpact.mock.calls.map(c => c[0])).toEqual(expected)
  })

  it('cannot apply a late recursive confirmation to a different selection', async () => {
    const impact = Promise.withResolvers()
    const getDeleteImpact = vi.fn(() => impact.promise)
    const deleteDocuments = vi.fn(async ids => ({deleted: ids.length}))
    await mount({listDocuments: async () => [folder, sibling, child], getDeleteImpact, deleteDocuments})
    await select()
    checkbox(folder.title).click()
    await until(() => expect(button('bulkDelete')).toBeTruthy())
    button('bulkDelete').click()
    await until(() => expect(confirm()).toBeTruthy())
    confirm().click()
    await until(() => expect(getDeleteImpact).toHaveBeenCalledOnce())
    checkbox(sibling.title).click()
    impact.resolve({requiresRecursive: true, directories: 1, files: 1, chunks: 1, rawSnapshots: 0})
    await until(() => expect(doc.body.textContent).toContain('selectionChanged'))
    expect(button('cascadeDeleteConfirm')).toBeUndefined()
    expect(deleteDocuments).not.toHaveBeenCalled()
  })

  it('confirms and includes both files and directories in the recursive impact', async () => {
    const getDeleteImpact = vi.fn(async id => ({
      documentId: id, baseId: 'A', directories: id === folder.id ? 1 : 0, files: 1, chunks: 1, rawSnapshots: 0,
      requiresRecursive: id === folder.id,
    }))
    const deleteDocuments = vi.fn(async ids => ({deleted: ids.length}))
    await mount({listDocuments: async () => [folder, sibling, child], getDeleteImpact, deleteDocuments})
    await select()
    checkbox('selectAll').click()
    await until(() => expect(button('bulkDelete')).toBeTruthy())
    button('bulkDelete').click()
    await until(() => expect(confirm()).toBeTruthy())
    confirm().click()
    await until(() => expect(button('cascadeDeleteConfirm')?.disabled).toBe(false))
    expect(deleteDocuments).not.toHaveBeenCalled()
    expect(doc.body.textContent).toContain('cascadeImpactFiles: 2')
    button('cascadeDeleteConfirm').click()
    await until(() => expect(deleteDocuments).toHaveBeenCalledOnce())
    expect(deleteDocuments.mock.calls[0]).toEqual([[folder.id, sibling.id], true])
  })

  it('keeps a nested directory upload under the current folder', async () => {
    const createDirectory = vi.fn(async () => ({id: 'upload'}))
    const addFileDocument = vi.fn(async () => ({id: 'nested'}))
    await mount({listDocuments: async () => [folder, child], createDirectory, addFileDocument})
    await select()
    checkbox(folder.title).parentElement.click()
    await until(() => expect(checkbox(child.title)).toBeTruthy())
    const input = doc.querySelector('input[webkitdirectory]')
    const file = new win.File(['a'], 'a.txt')
    Object.defineProperty(file, 'webkitRelativePath', {value: 'NewFolder/a.txt'})
    Object.defineProperty(input, 'files', {value: [file]})
    input.dispatchEvent(new win.Event('change', {bubbles: true}))
    await until(() => expect(addFileDocument).toHaveBeenCalledOnce())
    expect(createDirectory.mock.calls[0]).toEqual(['A', 'NewFolder', folder.id])
    expect(addFileDocument.mock.calls[0].at(-1)).toBe('upload')
  })

  it('does not send individually valid but oversized combined files in a single base64 body', async () => {
    const addFiles = vi.fn(async (_, files, action) => action === 'detect'
      ? {status: 'clean'} : {status: 'added', accepted: files})
    const addFileDocument = vi.fn(async () => ({id: 'accepted'}))
    await mount({addFiles, addFileDocument})
    await select()
    const input = doc.querySelector('input[type=file]')
    const files = ['a.txt', 'b.txt'].map(name => {
      const file = new win.File(['content'], name)
      Object.defineProperty(file, 'size', {value: 16 * 1024 * 1024})
      return file
    })
    Object.defineProperty(input, 'files', {value: files})
    input.dispatchEvent(new win.Event('change', {bubbles: true}))
    await until(() => expect(addFileDocument).toHaveBeenCalledTimes(2))
    expect(addFiles).toHaveBeenCalledOnce()
    expect(addFiles.mock.calls[0][2]).toBe('detect')
    expect(addFileDocument.mock.calls.map(call => call[1])).toEqual(['a.txt', 'b.txt'])
  })
})
