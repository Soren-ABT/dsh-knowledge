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
    nodePaths: [fileURLToPath(new URL('../../dsh/packages/client/ui-react/node_modules/', import.meta.url))],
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

  it.each(['int8', 'compact'])('saves the %s vector index only in global settings', async vectorIndex => {
    const {updateBase, setConfig} = await mountSettings({})
    const selector = () => settings().querySelector('select[aria-label="vectorIndex"]')
    expect(selector()).toBeNull()
    button('scopeGlobal', settings()).click()
    await until(() => expect(selector()?.value).toBe('exact'))
    selector().value = vectorIndex
    selector().dispatchEvent(new win.Event('change', {bubbles: true}))
    await until(() => expect(button('save', settings()).disabled).toBe(false))
    button('save', settings()).click()
    await until(() => expect(setConfig).toHaveBeenCalledExactlyOnceWith({vectorIndex}))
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
  it('windows a large navigator and preserves the original scroll and collapsed groups across search', async () => {
    const libraries = Array.from({length: 2000}, (_, i) => ({
      ...bases[0], id: String(i), name: 'Shelf ' + i, group: i < 1500 ? 'First' : 'Last',
    }))
    await mount({listGroups: async () => ['First', 'Last'], listBases: async () => libraries})
    const list = doc.querySelector('.kb-library-scroll')
    const cards = () => list.querySelectorAll('.kb-card')
    await until(() => expect(cards().length).toBeGreaterThan(0))
    expect(cards().length).toBeLessThan(100)
    const input = doc.querySelector('.kb-base-search input')
    const group = () => list.querySelector('.kb-group-toggle')
    group().click()
    await until(() => expect(group().getAttribute('aria-expanded')).toBe('false'))
    expect(cards()[0].textContent).toContain('Shelf 1500')
    list.scrollTop = 7600
    list.dispatchEvent(new win.Event('scroll'))
    await until(() => expect(Number(cards()[0].getAttribute('aria-posinset'))).toBeGreaterThan(100))
    type(input, 'shelf 1499')
    await until(() => expect(cards()).toHaveLength(1))
    expect(cards()[0].textContent).toContain('Shelf 1499')
    expect(list.scrollTop).toBe(0)
    doc.querySelector('[aria-label=clearBaseFilter]').click()
    await until(() => expect(list.scrollTop).toBe(7600))
    expect(doc.activeElement).toBe(input)
    const key = name => doc.activeElement.dispatchEvent(new win.KeyboardEvent('keydown', {key: name, bubbles: true, cancelable: true}))
    key('ArrowDown')
    await until(() => expect(doc.activeElement.getAttribute('aria-expanded')).toBe('false'))
    key('End')
    await until(() => expect(doc.activeElement.title).toBe('Shelf 1999'))
    expect(cards().length).toBeLessThan(100)
    key('ArrowUp')
    expect(doc.activeElement.title).toBe('Shelf 1998')
    key('Home')
    await until(() => expect(doc.activeElement).toBe(group()))
    key('ArrowUp')
    expect(doc.activeElement).toBe(input)
    type(input, 'Shelf 1499')
    await until(() => expect(cards()).toHaveLength(1))
    cards()[0].click()
    await until(() => expect(list.querySelector('[aria-current=true]')?.title).toBe('Shelf 1499'))
    key('Escape')
    await until(() => {
      expect(input.value).toBe('')
      expect(list.querySelector('[aria-current=true]')?.title).toBe('Shelf 1499')
      expect(list.scrollTop).toBeGreaterThan(50000)
    })
  })

  it('keeps the two primary counts in the header and resets extra statistics on library changes', async () => {
    await mount({stats: async () => ({...totals, embeddingDimensions: 768})})
    await select()
    const toggle = () => doc.querySelector('.kb-metrics-toggle')
    const details = () => doc.querySelector('.kb-metrics-detail')
    expect(toggle().textContent).toContain('statsSourceDocs')
    expect(toggle().textContent).toContain('statsChunks')
    expect(details()).toBeNull()
    toggle().click()
    await until(() => expect(toggle().getAttribute('aria-expanded')).toBe('true'))
    for (const label of ['statsStoredDocs', 'statsChars', 'statsTokens', 'statsDims', '768', 'updatedAtText']) {
      expect(details().textContent).toContain(label)
    }
    await select(1)
    expect(toggle().getAttribute('aria-expanded')).toBe('false')
    expect(details()).toBeNull()
  })

  it('offers one add-source action in an empty library and supports keyboard navigation in the menu', async () => {
    await mount({listDocuments: async () => [], stats: async () => ({...totals, documentCount: 0})})
    doc.querySelector('.kb-card').click()
    await until(() => expect(doc.querySelector('.kb-add-source')?.disabled).toBe(false))
    expect(doc.querySelectorAll('.kb-add-source')).toHaveLength(1)
    expect(doc.querySelector('.kb-doc-tools')).toBeNull()
    const add = doc.querySelector('.kb-add-source')
    add.click()
    await until(() => expect(doc.activeElement.textContent).toBe('tabFile'))
    expect(add.getAttribute('aria-expanded')).toBe('true')
    const press = key => doc.activeElement.dispatchEvent(new win.KeyboardEvent('keydown', {key, bubbles: true, cancelable: true}))
    press('ArrowUp')
    expect(doc.activeElement.textContent).toBe('tabText')
    press('ArrowDown')
    expect(doc.activeElement.textContent).toBe('tabFile')
    press('Escape')
    await until(() => expect(add.getAttribute('aria-expanded')).toBe('false'))
    expect(doc.activeElement).toBe(add)
  })

  it('keeps the source summary compact, exposes details on demand and resets them per library', async () => {
    const sourceInfo = [
      {sourceId: 'url', kind: 'url', text: 'https://example.invalid/guide'},
      {sourceId: 'folder', kind: 'directory', text: 'Archive'},
      {sourceId: 'note', kind: 'text', text: 'node'},
    ]
    await mount({listBases: async () => bases.map(base => ({...base, sourceInfo}))})
    await select()
    const toggle = () => doc.querySelector('.kb-source-toggle')
    const summary = () => doc.querySelector('.kb-sources')
    expect(toggle().getAttribute('aria-expanded')).toBe('false')
    expect(summary().textContent).toBe('ArchivedirectoryBind')
    toggle().click()
    await until(() => expect(toggle().getAttribute('aria-expanded')).toBe('true'))
    expect(summary().textContent).toContain('directoryUnboundHint')
    expect(summary().textContent).toContain(sourceInfo[0].text)
    expect(summary().textContent).toContain('tabText')
    expect(summary().textContent).not.toContain('node')
    await select(1)
    expect(toggle().getAttribute('aria-expanded')).toBe('false')
    expect(summary().textContent).not.toContain(sourceInfo[0].text)
  })

  it('keeps scan errors and rescan accessible with a collapsed long source path', async () => {
    const sourceInfo = [{sourceId: 'folder', kind: 'directory', text: '/collection/reference', sourcePath: '/collection/reference',
      syncIntervalMinutes: 15, lastDirectorySync: {failed: 1, finishedAt: 1, error: 'sync failed'}}]
    await mount({listBases: async () => [{...bases[0], sourceInfo}]})
    await select()
    const summary = doc.querySelector('.kb-sources')
    expect(summary.querySelector('button').textContent).toBe('reference')
    expect(summary.querySelector('[role=status]').textContent).toContain('sync failed')
    expect(button('directoryRescan', summary)).toBeDefined()
    expect(summary.querySelector('select')).toBeNull()
    summary.querySelector('button').click()
    await until(() => expect(summary.querySelector('select')?.value).toBe('15'))
    expect(summary.textContent).toContain('/collection/reference')
    expect(button('sourcePathEdit', summary)).toBeDefined()
  })

  it('coalesces resize previews, rolls back cancellation and commits the release coordinate', async () => {
    await mount()
    const pane = doc.querySelector('.kb-base-list')
    const grip = doc.querySelector('.kb-sash')
    const pointer = (type, clientX, pointerId = 1) => grip.dispatchEvent(Object.assign(
      new win.MouseEvent(type, {bubbles: true, clientX}), {pointerId, isPrimary: true}))
    grip.setPointerCapture = vi.fn()
    grip.hasPointerCapture = () => true
    grip.releasePointerCapture = vi.fn()
    const frames = new Map()
    let id = 0
    win.requestAnimationFrame = fn => { frames.set(++id, fn); return id }
    win.cancelAnimationFrame = key => frames.delete(key)
    const paint = () => { for (const fn of frames.values()) fn(); frames.clear() }
    pointer('pointerdown', 100)
    pointer('pointermove', 110)
    pointer('pointermove', 132)
    pointer('pointermove', 170, 2)
    expect(grip.setPointerCapture).toHaveBeenCalledWith(1)
    expect(frames.size).toBe(1)
    expect(pane.style.width).toBe('272px')
    paint()
    expect(pane.style.width).toBe('304px')
    expect(grip.getAttribute('aria-valuenow')).toBe('304')
    pointer('pointermove', 140)
    pointer('pointercancel', 140)
    expect(frames.size).toBe(0)
    expect(pane.style.width).toBe('272px')
    pointer('pointerdown', 100)
    pointer('pointermove', 125)
    pointer('pointerup', 300)
    pointer('lostpointercapture', 300)
    expect(frames.size).toBe(0)
    expect(pane.style.width).toBe('360px')
    await new Promise(resolve => setTimeout(resolve, 0))
    grip.dispatchEvent(new win.KeyboardEvent('keydown', {key: 'ArrowLeft', bubbles: true}))
    await until(() => expect(pane.style.width).toBe('350px'))
    pointer('pointerdown', 100)
    pointer('pointermove', 80)
    win.dispatchEvent(new win.Event('blur'))
    expect(grip.releasePointerCapture).toHaveBeenCalledWith(1)
    expect(frames.size).toBe(0)
    expect(pane.style.width).toBe('330px')
  })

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
  it('restores the reading position and opener, then resets the pane for a different base', async () => {
    await mount({getDocument: async () => ({rawText: 'preview'})})
    await select()
    const main = doc.querySelector('main')
    const opener = () => main.querySelector('.kb-doc-open')
    main.scrollTop = 1792
    opener().focus()
    opener().click()
    await until(() => expect(doc.activeElement.classList.contains('kb-detail-back')).toBe(true))
    expect(main.scrollTop).toBe(0)
    doc.activeElement.click()
    await until(() => expect(doc.activeElement).toBe(opener()))
    expect(main.scrollTop).toBe(1792)
    await select(1)
    expect(main.scrollTop).toBe(0)
  })

  const labelled = label => doc.querySelector('main [aria-label="' + label + '"]')
  const hide = hidden => {
    Object.defineProperty(doc, 'hidden', {configurable: true, value: hidden})
    doc.dispatchEvent(new win.Event('visibilitychange'))
  }

  it('reverses a mode change from its current position and respects wrap and live motion settings', async () => {
    await mount({getDocument: async () => ({rawText: 'text'}), listChunks: async () => []})
    await select()
    const motion = Object.assign(new win.EventTarget(), {matches: true})
    win.matchMedia = () => motion
    labelled('Manual A').parentElement.click()
    await until(() => expect(doc.querySelectorAll('.kb-mode-fill')).toHaveLength(2))
    const [left, right] = doc.querySelectorAll('.kb-mode-fill')
    const cancel = vi.fn()
    left.animate = right.animate = vi.fn(() => ({cancel}))
    left.getBoundingClientRect = () => ({top: 1, left: 20, width: 48})
    right.getBoundingClientRect = () => ({top: 1, left: 70, width: 96})
    right.parentElement.click()
    await until(() => expect(right.animate).toHaveBeenCalledOnce())
    expect(right.animate.mock.calls[0][0][0].transform).toBe('translateX(-50px) scaleX(0.5)')
    right.getBoundingClientRect = () => ({top: 1, left: 40, width: 60})
    left.parentElement.click()
    await until(() => expect(cancel).toHaveBeenCalledOnce())
    expect(left.animate.mock.calls[1][0][0].transform).toBe('translateX(20px) scaleX(1.25)')
    motion.matches = false
    motion.dispatchEvent(new win.Event('change'))
    expect(cancel).toHaveBeenCalledTimes(2)
    right.parentElement.click()
    await until(() => expect(right.parentElement.getAttribute('aria-pressed')).toBe('true'))
    motion.matches = true
    motion.dispatchEvent(new win.Event('change'))
    right.getBoundingClientRect = () => ({top: 28, left: 20, width: 96})
    left.parentElement.click()
    await until(() => expect(left.parentElement.getAttribute('aria-pressed')).toBe('true'))
    expect(left.animate).toHaveBeenCalledTimes(2)
  })

  it('preserves individual chunk controls and skips sibling text work when one chunk changes', async () => {
    const read = vi.fn(() => '知识库'.repeat(600))
    const listChunks = vi.fn(async () => [
      {id: 'left', index: 0, text: 'alpha'},
      {id: 'right', index: 1, get text() { return read() }},
    ])
    await mount({getDocument: async () => ({rawText: 'preview'}), listChunks,
      listDocuments: async () => [{...entry('A'), chunkCount: 2}]})
    await select()
    labelled('Manual A').parentElement.click()
    await until(() => expect(button('chunks (')).toBeTruthy())
    button('chunks (').click()
    const controls = () => doc.querySelectorAll('main button[aria-controls^="kb-chunk-body-"]')
    await until(() => expect(controls()).toHaveLength(2))
    const [one, two] = controls()
    expect(doc.getElementById(two.getAttribute('aria-controls')).textContent).toHaveLength(1800)
    expect(two.closest('.kb-chunk').textContent).toContain('1200 tokens')
    read.mockClear()
    one.click()
    await until(() => expect(one.getAttribute('aria-expanded')).toBe('true'))
    expect(two.getAttribute('aria-expanded')).toBe('false')
    expect(read).not.toHaveBeenCalled()
    button('chunksExpandAll').click()
    await until(() => expect(two.getAttribute('aria-expanded')).toBe('true'))
    one.click()
    await until(() => expect(one.getAttribute('aria-expanded')).toBe('false'))
    expect(two.getAttribute('aria-expanded')).toBe('true')
    expect(listChunks).toHaveBeenCalledOnce()
  })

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
  it('keeps document columns consistent and distinguishes ready, partial, failed and pending text states', async () => {
    const rows = [
      {sourceType: 'directory', childCount: 8}, {},
      {status: 'completed', processing: {completeness: 'partial', warnings: [{message: 'missing page'}]}},
      {status: 'failed', errorCode: 'parse_failed', embeddingError: 'bad format'},
      {chunkCount: 0}, {status: 'processing', indexingPhase: 'embedding', indexingProgress: 31},
    ].map((row, i) => ({...entry('A'), id: 'row-' + i, title: 'Manual A ' + i, ...row}))
    await mount({listDocuments: async () => rows})
    await select()
    const header = doc.querySelector('.kb-doc-head')
    const items = Array.from(doc.querySelectorAll('.kb-row.kb-doc'))
    expect(items).toHaveLength(rows.length)
    for (const item of items) expect(item.children.length).toBe(header.children.length)
    const states = items.map(row => row.querySelector('.kb-doc-status'))
    expect(states.map(node => node.dataset.state)).toEqual(['ready', 'lexical', 'partial', 'failed', 'pending', 'working'])
    expect(states[2].title).toBe('missing page')
    expect(states[3].getAttribute('aria-label')).toContain('bad format')
    expect(states[3].getAttribute('aria-label')).toBe(states[3].title)
    expect(states[5].textContent).toContain('31%')
    expect(items[0].querySelector('.kb-doc-size').textContent).toBe('')
    expect(items[0].querySelector('.kb-folder-count').textContent).toContain('8')
    expect(items[1].querySelector('.kb-doc-chunks').textContent).toBe('1')
    expect(items[1].querySelector('.kb-doc-size').textContent).toBe('120 B')
  })

  it('uses host pages and ignores superseded filters even when transport cancellation is late', async () => {
    const full = vi.fn()
    const requests = []
    const stats = vi.fn(async () => totals)
    const slice = (id, title, page = 0, count = 100001) => ({
      documents: [{...entry(id), title}], context: [{...entry(id), id: 'folder', title: 'Hidden source', sourceType: 'directory'}],
      total: 100001, count, page, active: [], failed: [], importing: [], scans: [], scheduled: false,
    })
    const documentPage = vi.fn(async (id, view, signal) => {
      if (view.query) return new Promise(resolve => requests.push({id, view, signal, resolve}))
      return slice(id, 'Manual ' + id + ' page ' + view.page, view.page)
    })
    await mount({documentPage, stats, listDocuments: full})
    await select()
    const main = doc.querySelector('main')
    const input = main.querySelector('[aria-label=searchDirectory]')
    const title = () => main.querySelector('.kb-doc-open')?.title
    const range = () => main.querySelector('nav [aria-live]')?.textContent
    expect(range()).toBe('1–100 / 100001')
    main.querySelector('[aria-label=pageLast]').click()
    await until(() => expect(title()).toBe('Manual A page 1000'))
    expect(range()).toBe('100001–100001 / 100001')
    expect(main.querySelectorAll('.kb-doc-open')).toHaveLength(1)
    type(input, 'deferred')
    await until(() => expect(requests).toHaveLength(1))
    expect(main.querySelector('.kb-doc-list').inert).toBe(true)
    type(input, 'wanted')
    await until(() => expect(requests).toHaveLength(2))
    expect(requests[0].signal.aborted).toBe(true)
    expect(requests[1].view).toMatchObject({query: 'wanted', page: 0, size: 100})
    requests[1].resolve(slice('A', 'latest', 0, 1))
    await until(() => expect(title()).toBe('latest'))
    requests[0].resolve(slice('A', 'stale'))
    await new Promise(resolve => win.setTimeout(resolve, 20))
    expect(title()).toBe('latest')
    expect(main.querySelector('.kb-doc-list').inert).toBe(false)
    expect(stats).toHaveBeenCalledTimes(1)
    type(input, 'later')
    await until(() => expect(requests).toHaveLength(3))
    await select(1)
    expect(requests[2].signal.aborted).toBe(true)
    requests[2].resolve(slice('A', 'from other base'))
    await new Promise(resolve => win.setTimeout(resolve, 20))
    expect(title()).toBe('Manual B page 0')
    expect(main.querySelector('[aria-label=searchDirectory]').value).toBe('')
    expect(full).not.toHaveBeenCalled()
  })

  it('keeps the toolbar usable when filtering crosses a page boundary and Escape clears a query', async () => {
    const items = Array.from({length: 103}, (_, i) => ({...entry('A'), id: String(i), title: 'Manual A ' + i}))
    await mount({listDocuments: async () => items})
    await select()
    const tools = doc.querySelector('.kb-doc-tools')
    const input = tools.querySelector('input[type=search]')
    expect(tools.querySelector('.kb-add-source')).toBeTruthy()
    expect(tools.querySelector('nav [aria-live]').textContent).toBe('1–100 / 103')
    input.focus()
    type(input, 'Manual A 102')
    await until(() => expect(tools.querySelector('nav')).toBeNull())
    expect(doc.querySelectorAll('.kb-doc-open')).toHaveLength(1)
    expect(tools.querySelector('.kb-match-count')).toBeTruthy()
    input.dispatchEvent(new win.KeyboardEvent('keydown', {key: 'Escape', bubbles: true, cancelable: true, isComposing: true}))
    expect(input.value).toBe('Manual A 102')
    input.dispatchEvent(new win.KeyboardEvent('keydown', {key: 'Escape', bubbles: true, cancelable: true}))
    await until(() => expect(tools.querySelector('nav')).toBeTruthy())
    expect(input.value).toBe('')
    expect(doc.activeElement).toBe(input)
    type(input, 'no match')
    await until(() => expect(doc.querySelector('main').textContent).toContain('noMatchingDocuments'))
    tools.querySelector('[aria-label=clearDirectoryFilter]').click()
    await until(() => expect(tools.querySelector('.kb-match-count')).toBeNull())
    expect(doc.activeElement).toBe(input)
    expect(tools.querySelectorAll('.kb-add-source')).toHaveLength(1)
  })

  it('keeps complete folder matches, contiguous pages and current input through rapid replacements', async () => {
    const items = Array.from({length: 6001}, (_, i) => ({
      ...entry('A'), id: 'large-' + i, title: 'Manual A ' + i,
      fileName: i % 3 === 0 ? '图鉴.PDF' : undefined, url: i % 3 === 1 ? 'https://example.invalid/图鉴' : undefined,
    }))
    await mount({listDocuments: async () => items})
    await select()
    const main = doc.querySelector('main')
    const input = main.querySelector('[aria-label=searchDirectory]')
    const titles = () => Array.from(main.querySelectorAll('.kb-doc-open'), b => b.title)
    const range = () => main.querySelector('nav [aria-live]')?.textContent
    const card = main.querySelector('.kb-doc-tools').parentElement
    main.scrollTop = 1700
    main.getBoundingClientRect = () => ({top: 80})
    card.getBoundingClientRect = () => ({top: 80 + 200 - main.scrollTop})
    type(input, '  图鉴 ')
    await until(() => expect(range()).toBe('1–100 / 4001'))
    expect(main.scrollTop).toBe(200)
    main.querySelector('[aria-label=pageLast]').click()
    await until(() => expect(titles()).toEqual(['Manual A 6000']))
    type(input, 'unmatched')
    type(input, 'manual a 12')
    type(input, '图鉴.pdf')
    await until(() => expect(range()).toBe('1–100 / 2001'))
    await until(() => expect(titles()).toEqual(items.filter(d => d.fileName).slice(0, 100).map(d => d.title)))
    type(input, '0图鉴')
    await until(() => expect(main.textContent).toContain('noMatchingDocuments'))
    type(input, 'EXAMPLE.invalid')
    await until(() => expect(range()).toBe('1–100 / 2000'))
    await until(() => expect(titles()).toEqual(items.filter(d => d.url).slice(0, 100).map(d => d.title)))
  })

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
