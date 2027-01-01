import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { Config } from '../src/knowledge/config.js'

// The pinned DSH checkout supplies the renderer's React and its test DOM.
// Bundle the actual panel so portals, refs, effects and focus run together.
const host = createRequire(new URL('../../dsh/package.json', import.meta.url))
const { JSDOM } = host('jsdom')
let fixture
let page
let doc

beforeAll(async () => {
  const result = await build({
    stdin: {
      loader: 'tsx',
      resolveDir: fileURLToPath(new URL('../', import.meta.url)),
      contents: `
        import { createRoot } from 'react-dom/client'
        import { flushSync } from 'react-dom'
        import { KnowledgePanel, SidebarKnowledgeAction } from './src/ui/client/KnowledgeSection'
        import { LocalModelsSection } from './src/ui/client/LocalModelsSection'
        import { createKnowledgePanelStore } from './src/ui/client/panel-store'
        const store = createKnowledgePanelStore()
        const t = key => key
        const api = {
          listBases: async () => [{id: 'b', name: 'Handbook', documentCount: 0, charCount: 0}],
          getConfig: async () => ({}), listGroups: async () => [],
          listLocalModels: async () => [],
          getKnowledgeToggle: async () => ({enabled: true, enabledBaseIds: []}),
        }
        window.panelApi = api
        const root = createRoot(document.getElementById('root'))
        flushSync(() => root.render(<>
          <SidebarKnowledgeAction store={store} wide t={t} />
          <div data-shell-overlay=""><KnowledgePanel store={store} api={api} t={t} /></div>
        </>))
        window.unmount = () => root.unmount()
        window.openModels = (translate = t) => flushSync(() => root.render(<LocalModelsSection api={api} t={translate} close={() => {}} />))
      `,
    },
    nodePaths: [fileURLToPath(new URL('../../dsh/packages/client/ui-react/node_modules/', import.meta.url))],
    bundle: true, write: false, jsx: 'automatic', platform: 'browser',
    define: { 'process.env.NODE_ENV': '"production"' },
  })
  fixture = result.outputFiles[0].text
})

it('reuses the displayed inventory and never commits a validator from a failed scheduled refresh', async () => {
  const row = { id: 'doc', baseId: 'b', title: 'Manual', sourceType: 'directory', syncIntervalMinutes: 15,
    charCount: 0, chunkCount: 0, createdAt: 1 }
  const totals = { documentCount: 1, charCount: 0, tokenCount: 0, chunkCount: 0 }
  const listDocumentSnapshot = vi.fn()
    .mockResolvedValueOnce({ documents: [row], etag: 'first' })
    .mockResolvedValueOnce({ documents: [{ ...row, title: 'Partial' }], etag: 'partial' })
    .mockResolvedValueOnce({ etag: 'first' })
    .mockResolvedValueOnce({ documents: [{ ...row, title: 'Updated' }], etag: 'updated' })
  const api = page.window.panelApi
  Object.assign(api, {
    listDocumentSnapshot, listBases: vi.fn(api.listBases), getIndexingStatus: vi.fn(async () => []),
    stats: vi.fn().mockResolvedValueOnce(totals).mockRejectedValueOnce(new Error('offline')).mockResolvedValue(totals),
  })
  const refresh = () => doc.dispatchEvent(new page.window.Event('visibilitychange'))
  doc.querySelector('.kb-card').click()
  await vi.waitFor(() => expect(api.getIndexingStatus).toHaveBeenCalled())
  const check = doc.querySelector('main [role="checkbox"][aria-label="Manual"]')
  check.click()
  await vi.waitFor(() => expect(check.getAttribute('aria-checked')).toBe('true'))
  refresh()
  await vi.waitFor(() => expect(listDocumentSnapshot.mock.calls[1]?.[1].aborted).toBe(true))
  refresh()
  await vi.waitFor(() => expect(api.listBases).toHaveBeenCalledOnce())
  expect(check.isConnected).toBe(true)
  expect(check.getAttribute('aria-checked')).toBe('true')
  expect(doc.body.textContent).not.toContain('Partial')
  refresh()
  await vi.waitFor(() => expect(doc.querySelector('main [aria-label="Updated"]')).toBeTruthy())
  expect(listDocumentSnapshot.mock.calls.map(call => call[2])).toEqual([undefined, 'first', 'first', 'first'])
})

describe('bound directory rescan (#84)', () => {
  it('reconnects after a lost acknowledgement and reattaches after the panel is closed', async () => {
    const source = { sourceId: 'root-doc', kind: 'directory', text: 'Manuals', sourcePath: '/manuals' }
    const totals = {documentCount: 1, storedDocCount: 1, charCount: 42, tokenCount: 10, chunkCount: 1}
    const base = {id: 'b', name: 'Handbook', sourceInfo: [source], updatedAt: 1, ...totals}
    const directory = {id: source.sourceId, baseId: base.id, title: source.text, sourcePath: source.sourcePath,
      sourceType: 'directory', status: 'completed', createdAt: 1, updatedAt: 1, ...totals}
    let active
    let last
    let starts = 0
    let reads = 0
    let legacyCalls = 0
    const api = page.window.panelApi
    Object.assign(api, {
      listBases: async () => [base], listDocuments: async () => [{...directory, directoryScan: active}],
      stats: async () => totals, getIndexingStatus: async () => [],
      startDirectoryRescan: async (id, runId) => {
        starts++
        active = {sourceId: id, runId, title: source.text, processed: 17, lastPath: 'part17.md'}
        throw new Error('connection closed after server accepted request')
      },
      getDirectoryRescan: async () => {
        if (++reads <= 2) throw new Error('temporarily offline')
        return {active, last}
      },
      reindexDocument: async () => { legacyCalls++ },
    })
    const close = () => doc.querySelector('.kb-panel-header button[aria-label="close"]').click()
    const reopenBase = async () => {
      await vi.waitFor(() => expect(doc.querySelector('.kb-panel-in')).toBeNull())
      doc.querySelector('.kb-sidebar-action').click()
      await vi.waitFor(() => expect(doc.querySelector('.kb-card')).toBeTruthy())
      doc.querySelector('.kb-card').click()
      await vi.waitFor(() => expect(Array.from(doc.querySelectorAll('button'))
        .find(button => button.textContent === 'directoryRescan')).toBeTruthy())
    }
    close()
    await reopenBase()
    const scanButton = Array.from(doc.querySelectorAll('button')).find(button => button.textContent === 'directoryRescan')
    await vi.waitFor(() => expect(scanButton.disabled).toBe(false))
    scanButton.click()
    await vi.waitFor(() => expect(doc.body.textContent).toContain('directoryScanReconnecting'))
    close()
    await reopenBase()
    await vi.waitFor(() => expect(doc.body.textContent).toContain('directoryScanProgress 17 · part17.md'))
    last = {runId: active.runId, status: 'partial', created: 17, updated: 0, deleted: 0, unchanged: 0, failed: 1,
      startedAt: 1, finishedAt: 2, error: 'part18.md: read error'}
    active = undefined
    await vi.waitFor(() => expect(doc.body.textContent).toContain('part18.md: read error'), {timeout: 3000})
    expect(doc.body.textContent).not.toContain('directoryScanProgress')
    expect(starts).toBe(1)
    expect(legacyCalls).toBe(0)
  })

  it('sends a selected directory once and keeps ordinary files on the batch path', async () => {
    const totals = {documentCount: 3, storedDocCount: 2, charCount: 48, tokenCount: 12, chunkCount: 2}
    const common = {baseId: 'b', status: 'completed', createdAt: 1, updatedAt: 1, ...totals}
    const docs = [
      {...common, id: 'root', title: 'Manuals', sourceType: 'directory', sourcePath: '/manuals'},
      {...common, id: 'child', title: 'Nested', sourceType: 'text', parentDirectoryId: 'root'},
      {...common, id: 'other', title: 'Independent', sourceType: 'text'},
    ]
    const starts = []
    const batches = []
    let active
    Object.assign(page.window.panelApi, {
      listDocuments: async () => docs, stats: async () => totals, getIndexingStatus: async () => [],
      startDirectoryRescan: async (sourceId, runId) => {
        starts.push(sourceId)
        active = {sourceId, runId, title: 'Manuals', processed: 1}
        return {active}
      },
      getDirectoryRescan: async () => ({active}),
      reindexDocuments: async ids => { batches.push([...ids]); return {reindexed: ids.length, items: []} },
    })
    doc.querySelector('.kb-card').click()
    await vi.waitFor(() => expect(doc.querySelector('[aria-label="selectAll"]')).toBeTruthy())
    doc.querySelector('[aria-label="selectAll"]').click()
    const bulk = () => Array.from(doc.querySelectorAll('button')).find(button => button.textContent === 'bulkReindex')
    await vi.waitFor(() => expect(bulk()?.disabled).toBe(false))
    bulk().click()
    await vi.waitFor(() => expect(batches).toEqual([['other']]))
    expect(starts).toEqual(['root'])
  })
})

beforeEach(async () => {
  page = new JSDOM('<!doctype html><html data-platform="darwin"><body><div id="root"></div></body></html>', {
    runScripts: 'outside-only', url: 'http://localhost/', pretendToBeVisual: true,
  })
  doc = page.window.document
  page.window.eval(fixture)
  const opener = doc.querySelector('.kb-sidebar-action')
  opener.focus()
  opener.click()
  await vi.waitFor(() => expect(doc.querySelector('.kb-card')).toBeTruthy())
})

afterEach(() => {
  page.window.unmount()
  page.window.close()
})

function escape(options = {}) {
  const event = new page.window.KeyboardEvent('keydown', {key: 'Escape', bubbles: true, cancelable: true, ...options})
  doc.activeElement.dispatchEvent(event)
  return event
}

describe('desktop knowledge panel (#83)', () => {
  it('owns a body layer after the host frame and returns focus on dismissal', async () => {
    const panel = doc.querySelector('.kb-panel-in')
    expect(panel.parentElement).toBe(doc.body)
    expect(panel.querySelector('[data-window-drag]')).toBe(panel.firstElementChild)
    expect(panel.querySelector('.kb-panel-header').contains(panel.querySelector('button[aria-label="close"]'))).toBe(true)
    expect(panel.querySelector('button[aria-label="close"]').closest('[data-window-drag]')).toBeNull()
    expect(doc.activeElement).toBe(panel)
    expect(escape().defaultPrevented).toBe(true)
    await vi.waitFor(() => expect(panel.isConnected).toBe(false))
    expect(doc.activeElement).toBe(doc.querySelector('.kb-sidebar-action'))
    expect(escape().defaultPrevented).toBe(false)
  })

  it('dismisses a portaled menu and an edit dialog without closing the panel underneath', async () => {
    const panel = doc.querySelector('.kb-panel-in')
    panel.querySelector('.kb-card .kb-iconbtn').click()
    await vi.waitFor(() => expect(doc.querySelector('.kb-menuitem')).toBeTruthy())
    expect(escape().defaultPrevented).toBe(true)
    await vi.waitFor(() => expect(doc.querySelector('.kb-menuitem')).toBeNull())
    const newGroup = [...panel.querySelectorAll('button')].find(button => button.textContent === 'newGroup')
    newGroup.click()
    await vi.waitFor(() => expect(doc.activeElement).toBe(panel.querySelector('[role="dialog"][aria-label="newGroup"] input')))
    expect(escape().defaultPrevented).toBe(true)
    await vi.waitFor(() => expect(panel.querySelector('[role="dialog"]')).toBeNull())
    expect(panel.isConnected).toBe(true)
  })

  it('yields Escape to IME composition and host dialogs, and ignores a held key', () => {
    const panel = doc.querySelector('.kb-panel-in')
    expect(escape({isComposing: true}).defaultPrevented).toBe(false)
    expect(escape({repeat: true}).defaultPrevented).toBe(true)
    const foreign = doc.createElement('div')
    foreign.setAttribute('role', 'dialog')
    foreign.setAttribute('aria-modal', 'true')
    doc.body.append(foreign)
    expect(escape().defaultPrevented).toBe(false)
    expect(panel.isConnected).toBe(true)
  })

  it('returns to the host when later menus are hidden or inert', async () => {
    const panel = doc.querySelector('.kb-panel-in')
    for (const attribute of ['hidden', 'inert', 'aria-hidden']) {
      const wrapper = doc.createElement('div')
      wrapper.setAttribute(attribute, attribute === 'aria-hidden' ? 'true' : '')
      wrapper.innerHTML = '<div role="menu"></div>'
      doc.body.append(wrapper)
    }
    expect(escape().defaultPrevented).toBe(true)
    await vi.waitFor(() => expect(panel.isConnected).toBe(false))
  })
})

describe('local model settings request lifecycle', () => {
  const settings = (overrides, translate) => {
    const api = Object.assign(page.window.panelApi, {
      getConfig: async () => ({hfEndpoint: '', localModelCacheDir: '', localWorkerIdleTimeoutMs: 60000}),
      getModelSuggestions: async () => ({}),
      listLocalModels: vi.fn(async () => []),
      getOcrStatus: vi.fn(async () => ({status: 'idle', progress: 0, message: ''})),
      mineruDeploymentStatus: vi.fn(async () => ({active: false, phase: 'absent', service: 'stopped'})),
      listActiveOllamaPulls: async () => ({pulls: []}),
      listOllamaModels: async () => ({models: []}),
      ...overrides,
    })
    page.window.HTMLDialogElement.prototype.close ??= () => {}
    page.window.openModels(translate)
    return api
  }
  const visibility = hidden => {
    Object.defineProperty(doc, 'hidden', {configurable: true, value: hidden})
    doc.dispatchEvent(new page.window.Event('visibilitychange'))
  }


  function edit(field, value) {
    const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(field), 'value').set
    setter.call(field, value)
    field.dispatchEvent(new page.window.Event(field.tagName === 'SELECT' ? 'change' : 'input', {bubbles: true}))
  }

  const button = (scope, key) => [...scope.querySelectorAll('button')].find(node => node.textContent.includes(key))
  const verified = (kind, id) => ({kind, id, name: id, message: '', status: 'ready', health: 'healthy', progress: 100})

  it('keeps custom tasks independent from Ollama and OCR, including identical repository IDs', async () => {
    const id = 'owner/same'
    const models = []
    const api = settings({
      listLocalModels: async () => [...models],
      getOcrStatus: async () => { throw new Error('OCR unavailable') },
      listOllamaModels: vi.fn(),
      registerCustomLocalModel: vi.fn(async (repo, kind) => {
        const added = {...verified(kind, repo), support: 'experimental'}
        models.push(added)
        return added
      }),
      selfTestLocalModel: vi.fn(),
      removeLocalModel: vi.fn(),
    })
    const task = doc.querySelector('select[aria-label="customModelTask"]')
    const input = doc.querySelector('input[aria-label="customModelRepoId"]')
    const accept = doc.querySelector('form input[type="checkbox"]')
    const add = doc.querySelector('form button[type="submit"]')
    for (const [kind, repo] of [['embedding', id], ['tokenizer', id], ['reranking', 'owner/rank']]) {
      edit(task, kind)
      edit(input, ' ' + repo + ' ')
      await vi.waitFor(() => expect(accept.disabled).toBe(false))
      expect(add.disabled).toBe(true)
      accept.click()
      await vi.waitFor(() => expect(add.disabled).toBe(false))
      add.click()
      await vi.waitFor(() => expect(api.registerCustomLocalModel).toHaveBeenLastCalledWith(repo, kind))
      await vi.waitFor(() => expect(input.value).toBe(''))
      await vi.waitFor(() => expect(doc.querySelector('article')?.getAttribute('aria-label')).toBe(
        'model' + kind[0].toUpperCase() + kind.slice(1) + ' · ' + repo))
    }
    await vi.waitFor(() => expect(doc.querySelectorAll('article')).toHaveLength(3))
    expect(doc.body.textContent).toContain('OCR unavailable')
    const tokenizer = doc.querySelector('article[aria-label="modelTokenizer · owner/same"]')
    button(tokenizer, 'modelRevalidate').click()
    await vi.waitFor(() => expect(api.selfTestLocalModel).toHaveBeenCalledExactlyOnceWith(id, 'tokenizer'))
    const remove = () => tokenizer.querySelector('button[aria-label="localModelRemove"]')
    await vi.waitFor(() => expect(remove().disabled).toBe(false))
    remove().click()
    await vi.waitFor(() => expect(button(tokenizer, 'localModelRemove')).toBeTruthy())
    expect(api.removeLocalModel).not.toHaveBeenCalled()
    button(tokenizer, 'localModelRemove').click()
    await vi.waitFor(() => expect(api.removeLocalModel).toHaveBeenCalledExactlyOnceWith(id, 'tokenizer'))
    expect(api.listOllamaModels).not.toHaveBeenCalled()
  })

  it('previews only healthy tokenizers, aborts stale text and distinguishes total counts from sample lengths', async () => {
    const slow = Promise.withResolvers()
    const api = settings({
      listLocalModels: async () => [
        {...verified('tokenizer', 'org/broken'), health: 'unchecked'},
        {...verified('tokenizer', 'org/active'), tokenizerDir: '/cache/tokenizers/active', message: 'previous snapshot retained'},
      ],
      tokenizeLocalText: vi.fn().mockReturnValueOnce(slow.promise).mockResolvedValue({
        count: 145, tokens: ['<test>', '第二'], ids: [901, 902], truncated: true,
      }),
    }, key => ({tokenizerCount: 'total {count}', tokenizerTruncated: 'sample {count}'})[key] ?? key)
    await vi.waitFor(() => expect(doc.querySelectorAll('textarea[aria-label="tokenizerText"]')).toHaveLength(1))
    expect(doc.body.textContent).toContain('previous snapshot retained')
    const path = doc.querySelector('[aria-label="tokenizerPath"]')
    expect(path.readOnly).toBe(true)
    expect(path.value).toBe('/cache/tokenizers/active')
    const textarea = doc.querySelector('textarea[aria-label="tokenizerText"]')
    expect(textarea.maxLength).toBe(8192)
    const preview = button(doc, 'tokenizerPreview')
    edit(textarea, 'first')
    await vi.waitFor(() => expect(preview.disabled).toBe(false))
    expect(api.tokenizeLocalText).not.toHaveBeenCalled()
    preview.click()
    await vi.waitFor(() => expect(api.tokenizeLocalText).toHaveBeenCalledOnce())
    edit(textarea, '  next\n')
    await vi.waitFor(() => expect(api.tokenizeLocalText.mock.calls[0][2].aborted).toBe(true))
    await vi.waitFor(() => expect(preview.disabled).toBe(false))
    preview.click()
    await vi.waitFor(() => expect(doc.body.textContent).toContain('total 145'))
    expect(api.tokenizeLocalText.mock.calls[1].slice(0, 2)).toEqual(['org/active', '  next\n'])
    expect(doc.body.textContent).toContain('sample 2')
    expect(doc.body.textContent).toContain('<test> #901')
    expect(doc.querySelector('test')).toBeNull()
    slow.resolve({count: 1, tokens: ['stale'], ids: [42], truncated: false})
    await new Promise(resolve => setTimeout(resolve, 20))
    expect(doc.body.textContent).not.toContain('stale')
    edit(textarea, 'new draft')
    await vi.waitFor(() => expect(doc.body.textContent).not.toContain('total 145'))
    expect(api.tokenizeLocalText).toHaveBeenCalledTimes(2)
  })

  it('rebuilds a copy with the selected verified embedding without changing the original base', async () => {
    const id = 'owner/custom'
    const totals = {documentCount: 1, storedDocCount: 1, charCount: 42, tokenCount: 10, chunkCount: 1}
    const source = {id: 'b', name: 'Existing', updatedAt: 1, ...totals,
      config: {embeddingProvider: 'ollama', embeddingModel: 'old', embeddingBaseUrl: 'http://old', embeddingApiKey: 'old-key'}}
    const api = Object.assign(page.window.panelApi, {
      getConfig: async () => Config({}),
      listBases: async () => [source],
      listDocuments: async () => [],
      getIndexingStatus: async () => [],
      stats: async () => totals,
      getModelSuggestions: async () => ({embedding: [], local: ['org/uninstalled'], rerank: ['local:org/broken', 'remote']}),
      listLocalModels: async () => [
        verified('tokenizer', 'org/tokens'), verified('reranking', 'org/rank'), verified('embedding', id),
        {...verified('embedding', 'org/broken'), health: 'unchecked'},
      ],
      getLocalModelStatus: async () => ({model: id, status: 'ready', message: '', progress: 100}),
      listOllamaModels: async () => ({models: [{name: 'old'}]}),
      updateBase: vi.fn(),
      setConfig: vi.fn(),
      probeEmbeddingDimensions: vi.fn().mockResolvedValueOnce(0).mockResolvedValue(384),
      restoreBase: vi.fn(async () => ({id: 'copy', name: 'Rebuilt'})),
    })
    doc.querySelector('.kb-panel-header [aria-label="close"]').click()
    await vi.waitFor(() => expect(doc.querySelector('.kb-panel-in')).toBeNull())
    doc.querySelector('.kb-sidebar-action').click()
    await vi.waitFor(() => expect(doc.querySelector('.kb-card')).toBeTruthy())
    doc.querySelector('.kb-card').click()
    await vi.waitFor(() => expect(doc.querySelector('main button[aria-label="settings"]')).toBeTruthy())
    doc.querySelector('main button[aria-label="settings"]').click()
    const ranks = () => [...doc.querySelectorAll('datalist[id^="kb-rerank-"] option')].map(node => node.value)
    await vi.waitFor(() => expect(ranks()).toEqual(['local:org/rank', 'remote']))
    edit(doc.querySelector('select[aria-label="embeddingProvider"]'), 'local')
    await vi.waitFor(() => expect(button(doc, 'rebuildLocalCopy')?.disabled).toBe(false))
    const picker = doc.querySelector('select[aria-label="embeddingModel"]')
    expect([...picker.options].map(option => option.value)).toEqual([id])
    button(doc, 'rebuildLocalCopy').click()
    const dialog = () => doc.querySelector('[role="dialog"][aria-label="rebuildBase"]')
    await vi.waitFor(() => expect(dialog()?.querySelector('[aria-label="modelId"]')?.value).toBe(id))
    expect(Number(dialog().parentElement.style.zIndex)).toBeGreaterThan(Number(doc.querySelector('.kb-drawer-scrim').style.zIndex))
    expect(escape().defaultPrevented).toBe(true)
    await vi.waitFor(() => expect(dialog()).toBeNull())
    expect(picker.value).toBe(id)
    button(doc, 'rebuildLocalCopy').click()
    await vi.waitFor(() => expect(dialog()?.querySelector('[aria-label="modelId"]')?.value).toBe(id))
    expect(dialog().querySelectorAll('input')).toHaveLength(1)
    expect(api.restoreBase).not.toHaveBeenCalled()
    button(dialog(), 'rebuildBase').click()
    await vi.waitFor(() => expect(doc.body.textContent).toContain('dimensionProbeFailed'))
    expect(api.restoreBase).not.toHaveBeenCalled()
    expect(api.probeEmbeddingDimensions).toHaveBeenCalledExactlyOnceWith({provider: 'local', model: id, baseUrl: '', apiKey: ''})
    button(dialog(), 'rebuildBase').click()
    await vi.waitFor(() => expect(api.restoreBase).toHaveBeenCalledExactlyOnceWith('b', 'Existing (rebuildBase)', {
      embeddingProvider: 'local', embeddingModel: id, embeddingBaseUrl: '', embeddingApiKey: '',
    }))
    expect(api.updateBase).not.toHaveBeenCalled()
    expect(api.setConfig).not.toHaveBeenCalled()
  })

  it('contacts Ollama only after opt-in, aborts stale requests and debounces URL edits', async () => {
    const first = Promise.withResolvers()
    const listOllamaModels = vi.fn().mockReturnValueOnce(first.promise)
      .mockResolvedValue({models: [{name: 'new-server-model'}]})
    settings({listOllamaModels})
    await new Promise(resolve => setTimeout(resolve, 300))
    expect(listOllamaModels).not.toHaveBeenCalled()
    expect(doc.querySelector('input[placeholder^="http://127."]')).toBeNull()
    const connect = [...doc.querySelectorAll('button')].find(button => button.textContent === 'ollamaOpen')
    connect.click()
    await vi.waitFor(() => expect(listOllamaModels).toHaveBeenCalledOnce())
    const input = doc.querySelector('input[placeholder^="http://127."]')
    for (const host of ['http://test', 'http://test.local']) {
      Object.getOwnPropertyDescriptor(page.window.HTMLInputElement.prototype, 'value').set.call(input, host)
      input.dispatchEvent(new page.window.Event('input', {bubbles: true}))
    }
    await vi.waitFor(() => expect(listOllamaModels.mock.calls[0][1].aborted).toBe(true))
    await vi.waitFor(() => expect(doc.body.textContent).toContain('new-server-model'))
    first.resolve({models: [{name: 'stale-server-model'}]})
    await new Promise(resolve => setTimeout(resolve, 30))
    expect(listOllamaModels.mock.calls.map(call => call[0])).toEqual(['http://127.0.0.1:11434', 'http://test.local'])
    expect(doc.body.textContent).not.toContain('stale-server-model')
    connect.click()
    await vi.waitFor(() => expect(listOllamaModels.mock.calls[1][1].aborted).toBe(true))
    expect(doc.body.textContent).not.toContain('new-server-model')
  })

  it('aborts hidden inventory polls, preserves errors, and skips idle download cards', async () => {
    const slow = Promise.withResolvers()
    const listLocalModels = vi.fn().mockReturnValueOnce(slow.promise).mockResolvedValue([])
    const getOllamaPullStatus = vi.fn()
    const api = settings({
      listLocalModels, getOllamaPullStatus,
      listActiveOllamaPulls: async () => ({pulls: [{model: 'old', status: 'error', message: 'prior pull failed', progress: 0}]}),
    })
    await vi.waitFor(() => expect(doc.body.textContent).toContain('prior pull failed'))
    visibility(true)
    expect(listLocalModels.mock.calls[0][0].aborted).toBe(true)
    visibility(false)
    await vi.waitFor(() => expect(listLocalModels).toHaveBeenCalledTimes(2))
    slow.resolve([])
    await new Promise(resolve => setTimeout(resolve, 1100))
    expect(api.getOcrStatus).toHaveBeenCalledTimes(2)
    expect(api.mineruDeploymentStatus).toHaveBeenCalledTimes(2)
    expect(getOllamaPullStatus).not.toHaveBeenCalled()
    expect(doc.body.textContent).toContain('prior pull failed')
  })
})
