import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import { JSDOM } from 'jsdom'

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
        import { en } from './src/ui/client/locales'
        import { KnowledgePanel, SidebarKnowledgeAction } from './src/ui/client/KnowledgeSection'
        import { CreateBaseDialog } from './src/ui/client/dialogs'
        import { LocalModelsSection } from './src/ui/client/LocalModelsSection'
        import { ResearchUsage } from './src/ui/client/ResearchUsage'
        import { createKnowledgePanelStore } from './src/ui/client/panel-store'
        import { installWorkingCollapse } from './src/ui/client/working-collapse'
        window.installWorking = () => installWorkingCollapse({
          effect: callback => { window.removeWorking = callback() }, inject: () => {},
        })
        const store = createKnowledgePanelStore()
        const t = key => key.startsWith('pipeline') || key === 'syncUnstarted' || key === 'kbSelectedCount' ? en[key] : key === 'conflictDialogMessage' ? 'conflict count {count}'
          : key === 'bulkReindexSkipped' ? 'skipped {count} in progress'
          : key === 'folderFileUnconfirmed' ? 'Check {name}, unsent {count}'
          : key === 'bulkReindexRequiresSync' ? 'skipped {count} requiring sync permission' : key
        const api = {
          listBases: async () => [{id: 'b', name: 'Handbook', documentCount: 0, charCount: 0}],
          getConfig: async () => ({}), listGroups: async () => [],
          listLocalModels: async () => [],
          getKnowledgeToggle: async () => ({enabled: true, enabledBaseIds: [], hasSelection: false}),
        }
        import { OperationUnconfirmed, KnowledgeApiError } from './src/ui/client/api'
        window.unconfirmed = id => new OperationUnconfirmed(id)
        window.apiError = status => new KnowledgeApiError('Source gone', status)
        window.panelApi = api
        const root = createRoot(document.getElementById('root'))
        flushSync(() => root.render(<>
          <SidebarKnowledgeAction store={store} wide t={t} />
          <div data-shell-overlay=""><KnowledgePanel store={store} api={api} t={t} /></div>
        </>))
        let models
        window.showResearch = (api, rows) => {
          models = createRoot(document.body.appendChild(document.createElement('div')))
          flushSync(() => models.render(<ResearchUsage api={api} rows={rows} t={key => en[key]} />))
        }
        window.showCreate = (allowed, onCreate, onClose, sharepointSettings) => {
          models ??= createRoot(document.body.appendChild(document.createElement('div')))
          flushSync(() => models.render(<CreateBaseDialog groups={[]} canConfigureSharePoint={allowed} sharepointSettings={sharepointSettings}
            onCreate={onCreate} onClose={onClose} t={t} />))
        }
        window.showModels = api => {
          models = createRoot(document.body.appendChild(document.createElement('div')))
          flushSync(() => models.render(<LocalModelsSection api={api} t={t} close={() => {}} />))
        }
        window.unmount = () => { models?.unmount(); root.unmount() }
      `,
    },
    bundle: true, write: false, jsx: 'automatic', platform: 'browser',
    define: { 'process.env.NODE_ENV': '"production"' },
  })
  fixture = result.outputFiles[0].text
})

it('keeps the usage summary readable when an older host lacks per-run history', () => {
  page.window.showResearch({}, [{ userId: 'Alice', elapsedMs: 480000, completed: 1, calls: 2, meteredCalls: 2 }])
  expect(doc.querySelector('tbody')?.textContent).toContain('Alice')
  expect(doc.querySelector('tbody')?.textContent).toContain('8.00')
  expect(doc.querySelector('tbody button')).toBeNull()
})

it('opens per-reader usage on demand, pages through older work and drops late responses after switching users', async () => {
  const request = vi.fn()
  let finish
  request.mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
  const measured = { elapsedMs: 480000, reservedSteps: 2, calls: 2, meteredCalls: 2,
    inputTokens: 700, outputTokens: 100, totalTokens: 800, minutesPerToken: 0.01, minutesPerCredit: 8 }
  const completed = { id: 'one', startedAt: 500, ...measured, outcome: 'complete' }
  request.mockResolvedValueOnce({ items: [completed], next: 'older' })
    .mockResolvedValueOnce({ items: [{ ...completed, id: 'two', outcome: 'cancelled' }] })
  page.window.showResearch({ researchRuns: request }, ['Alice', 'Bob'].map(userId =>
    ({ userId, ...measured, lastAt: 1000, completed: 1, cancelled: 0, partial: 0, unavailable: 0 })))
  const button = label => [...doc.querySelectorAll('button')].find(b => b.textContent === label)
  expect(request).not.toHaveBeenCalled()
  button('Alice').click()
  await vi.waitFor(() => expect(request).toHaveBeenCalledTimes(1))
  button('Bob').click()
  const history = () => doc.querySelector('table[aria-label="Bob"] tbody tr')
  await vi.waitFor(() => expect(history()?.cells[1].textContent).toBe('Complete'))
  expect(request.mock.calls[0][2].aborted).toBe(true)
  finish({ items: [] })
  expect(history().cells[2].textContent).toBe('1')
  expect(history().cells[3].textContent).toBe('8.00')
  expect(history().cells[10].textContent).toBe('800')
  button('Older runs').click()
  await vi.waitFor(() => expect(history()?.cells[1].textContent).toBe('Canceled'))
  expect(history().cells[2].textContent).toBe('0')
  expect(request.mock.calls.at(-1).slice(0, 2)).toEqual(['Bob', 'older'])
  button('Close').click()
  await vi.waitFor(() => expect(history()).toBeNull())
})

it('keeps working details until enabled and ignores a late config read after a newer save', async () => {
  let resolveConfig
  page.window.fetch = () => new Promise(resolve => { resolveConfig = resolve })
  const flow = doc.createElement('section')
  flow.setAttribute('data-chat-flow', '')
  doc.body.append(flow)
  const rows = ['one', 'two'].map(id => {
    const row = doc.createElement('div')
    row.setAttribute('data-chat-turn', id)
    row.setAttribute('data-tool', 'search')
    row.getClientRects = () => [{ width: 20 }]
    flow.append(row)
    return row
  })
  const start = 'data-kb-working-start'
  const hidden = 'data-kb-working-hidden'
  page.window.installWorking()
  try {
    await new Promise(resolve => setTimeout(resolve, 180))
    expect(rows[0].hasAttribute(start)).toBe(false)
    page.window.dispatchEvent(new page.window.CustomEvent('dsh-knowledge:config-changed', { detail: { collapseWorking: true } }))
    resolveConfig({ status: 200, ok: true, json: async () => ({ ok: true, value: { collapseWorking: false } }) })
    await vi.waitFor(() => expect(rows[0].hasAttribute(start)).toBe(true))
    expect(rows[1].hasAttribute(hidden)).toBe(true)
    rows[0].remove()
    await vi.waitFor(() => expect(rows[1].hasAttribute(start)).toBe(true))
  } finally { page.window.removeWorking() }
  expect(rows[1].hasAttribute(start)).toBe(false)
  expect(rows[1].hasAttribute(hidden)).toBe(false)
})

it('compares retries to the saved Graph settings when drive creation fails', async () => {
  doc.querySelector('.kb-panel-header button[aria-label="close"]').click()
  await vi.waitFor(() => expect(doc.querySelector('.kb-panel-in')).toBeNull())
  let config = { hfEndpoint: '', sharepointTenantId: 'A' }
  const setConfig = vi.fn(async patch => (config = { ...config, ...patch }))
  const createBase = vi.fn(async () => { throw new Error('Drive unavailable') })
  Object.assign(page.window.panelApi, {
    authStatus: async () => ({ mode: 'ad', signedIn: true, canConfigure: true, bootstrap: false,
      user: { id: 'editor', permissions: ['read', 'settings'] } }),
    getConfig: async () => config, setConfig, createBase,
  })
  doc.querySelector('.kb-sidebar-action').click()
  const button = label => [...doc.querySelectorAll('button')].find(el => el.textContent.trim().startsWith(label))
  const fill = (input, value) => {
    Object.getOwnPropertyDescriptor(page.window.HTMLInputElement.prototype, 'value').set.call(input, value)
    input.dispatchEvent(new page.window.Event('input', { bubbles: true }))
  }
  await vi.waitFor(() => expect(button('newBase')?.disabled).toBe(false))
  button('newBase').click()
  const select = () => doc.querySelector('option[value="sharepoint"]')?.closest('select')
  await vi.waitFor(() => expect(select()).toBeTruthy())
  fill(select().parentElement.previousElementSibling.querySelector('input'), 'Example')
  select().value = 'sharepoint'
  select().dispatchEvent(new page.window.Event('change', { bubbles: true }))
  await vi.waitFor(() => expect(button('sharePointConnection')).toBeTruthy())
  fill(doc.querySelector('input[placeholder*="contoso"]'), 'Example drive')
  button('sharePointConnection').click()
  const tenant = () => doc.querySelector('input[placeholder="sharePointTenantId"]')
  await vi.waitFor(() => expect(tenant()?.value).toBe('A'))
  fill(tenant(), 'B')
  await vi.waitFor(() => expect(button('create')?.disabled).toBe(false))
  button('create').click()
  await vi.waitFor(() => expect(doc.body.textContent).toContain('Drive unavailable'))
  expect(doc.body.textContent).toContain('sharePointSettingsSaved')
  expect(setConfig).toHaveBeenCalledWith({ sharepointTenantId: 'B' })
  fill(tenant(), 'A')
  button('create').click()
  await vi.waitFor(() => expect(createBase).toHaveBeenCalledTimes(2))
  expect(setConfig).toHaveBeenLastCalledWith({ sharepointTenantId: 'A' })
})

it('loads late Graph settings without replacing an edited field', async () => {
  const show = settings => page.window.showCreate(true, vi.fn(), vi.fn(), settings)
  show()
  const select = doc.querySelector('option[value="sharepoint"]').closest('select')
  select.value = 'sharepoint'
  select.dispatchEvent(new page.window.Event('change', { bubbles: true }))
  const connection = () => [...doc.querySelectorAll('button')].find(el => el.textContent.trim().startsWith('sharePointConnection'))
  await vi.waitFor(() => expect(connection()).toBeTruthy())
  connection().click()
  const tenant = () => doc.querySelector('input[placeholder="sharePointTenantId"]')
  await vi.waitFor(() => expect(tenant()?.value).toBe(''))
  show({ sharepointTenantId: 'A' })
  expect(tenant().value).toBe('A')
  Object.getOwnPropertyDescriptor(page.window.HTMLInputElement.prototype, 'value').set.call(tenant(), 'B')
  tenant().dispatchEvent(new page.window.Event('input', { bubbles: true }))
  show({ sharepointTenantId: 'C' })
  expect(tenant().value).toBe('B')
})

it('limits Graph creation to settings users and closes stale Graph forms', async () => {
  const create = vi.fn(), close = vi.fn()
  const show = allowed => page.window.showCreate(allowed, create, close)
  const option = () => doc.querySelector('option[value="sharepoint"]')
  show(false)
  expect(option()).toBeNull()
  expect(doc.body.textContent).toContain('baseName')
  show(true)
  const select = option().closest('select')
  select.value = 'sharepoint'
  select.dispatchEvent(new page.window.Event('change', { bubbles: true }))
  await vi.waitFor(() => expect(doc.body.textContent).toContain('sharePointTarget'))
  show(false)
  expect(option()).toBeNull()
  expect(doc.body.textContent).not.toContain('sharePointTarget')
  await vi.waitFor(() => expect(close).toHaveBeenCalled())
  expect(create).not.toHaveBeenCalled()
})

describe('model settings permissions', () => {
  it('locks reranker registration and discards the older pending inventory', async () => {
    let release, old
    const listLocalModels = vi.fn().mockImplementationOnce(() => new Promise(resolve => { old = resolve })).mockResolvedValue([])
    page.window.showModels({
      authStatus: async () => ({ mode: 'ad', signedIn: true, user: { permissions: ['read','models'] } }),
      listLocalModels, getModelSuggestions: async () => ({}), listActiveOllamaPulls: async () => ({ pulls: [] }),
      registerCustomLocalReranker: () => new Promise(resolve => { release = resolve }),
    })
    const input = () => doc.querySelector('[placeholder="owner/onnx-reranker-model"]')
    await vi.waitFor(() => expect(input()).toBeTruthy())
    const checkbox = input().parentElement.parentElement.querySelector('input[type=checkbox]')
    Object.getOwnPropertyDescriptor(page.window.HTMLInputElement.prototype, 'value').set.call(input(), 'test/new')
    input().dispatchEvent(new page.window.Event('input', {bubbles:true}))
    checkbox.click()
    const add = input().parentElement.querySelector('button')
    await vi.waitFor(() => expect(add.disabled).toBe(false))
    add.click()
    await vi.waitFor(() => expect(input().disabled && checkbox.disabled).toBe(true))
    release()
    await vi.waitFor(() => expect(listLocalModels).toHaveBeenCalledTimes(2))
    old([{ id: 'test/old', name: 'Old model', kind: 'reranking', status: 'ready', support: 'experimental' }])
    await new Promise(resolve => setTimeout(resolve, 30))
    expect(doc.body.textContent).toContain('noLocalModels')
    expect(input().disabled).toBe(false)
  })

  it('locks the model setting being saved, including presets and cache actions', async () => {
    page.window.HTMLDialogElement.prototype.close = vi.fn()
    const config = { hfEndpoint: '', localModelCacheDir: '/cache', localWorkerIdleTimeoutMs: 60000 }
    let release
    page.window.showModels({
      authStatus: async () => ({ mode: 'ad', signedIn: true, canConfigure: true, user: { permissions: ['read', 'settings'] } }),
      getConfig: async () => config,
      setConfig: () => new Promise(resolve => { release = () => resolve(config) }),
      getOcrInstallStatus: async () => ({ state: 'idle', progress: 0 }),
      mineruDeploymentStatus: async () => ({ active: false, phase: 'absent', service: 'stopped' }),
    })
    const saves = () => [...doc.querySelectorAll('button')].filter(b => b.textContent === 'hfMirrorSave')
    await vi.waitFor(() => expect(saves()).toHaveLength(3))
    const idle = doc.querySelector('input[max="86400000"]')
    const updateIdle = value => {
      Object.getOwnPropertyDescriptor(page.window.HTMLInputElement.prototype, 'value').set.call(idle, value)
      idle.dispatchEvent(new page.window.Event('input', {bubbles: true}))
    }
    updateIdle('')
    await vi.waitFor(() => expect(idle.parentElement.querySelector('button').disabled).toBe(true))
    expect(idle.value).toBe('')
    updateIdle('0')
    await vi.waitFor(() => expect(idle.parentElement.querySelector('button').disabled).toBe(false))
    for (const save of saves()) {
      const section = save.parentElement.parentElement
      save.click()
      await vi.waitFor(() => expect(section.querySelector('input').disabled).toBe(true))
      expect([...section.querySelectorAll('button')].filter(b => !b.textContent.includes('cacheDirOpen')).every(b => b.disabled)).toBe(true)
      release()
      await vi.waitFor(() => expect(section.querySelector('input').disabled).toBe(false))
    }
  })

  it.each(['idle', 'error'])('offers retry and confirmed cleanup for a partial OCR installation (%s)', async state => {
    page.window.HTMLDialogElement.prototype.close = vi.fn()
    const target = { root: '/tmp/managed-ocr', revision: 'd'.repeat(64) }
    const status = { state, ...target, managed: false, removable: true, legacyDetected: false, message: '', progress: 0 }
    const api = {
      authStatus: async () => ({ mode: 'ad', signedIn: true, canConfigure: true, user: { permissions: ['read', 'settings'] } }),
      getConfig: async () => ({}),
      getOcrInstallStatus: vi.fn(async () => status),
      removeOcrInstall: vi.fn(async () => { status.removable = false }),
      mineruDeploymentStatus: async () => ({ active: false, phase: 'absent', service: 'stopped' }),
    }
    page.window.showModels(api)
    const button = key => [...doc.querySelectorAll('button')].find(el => el.textContent.trim() === key)
    await vi.waitFor(() => expect(button('ocrRemovePartial')).toBeTruthy())
    expect(button('ocrInstall')).toBeTruthy()
    button('ocrRemovePartial').click()
    await vi.waitFor(() => expect(button('ocrConfirmRemove')).toBeTruthy())
    expect(api.removeOcrInstall).not.toHaveBeenCalled()
    button('ocrConfirmRemove').click()
    await vi.waitFor(() => expect(api.removeOcrInstall).toHaveBeenCalledWith(target))
    await vi.waitFor(() => expect(button('ocrRemovePartial')).toBeUndefined())
  })

  it('offers clean removal of a failed built-in embedding cache without removing active downloads', async () => {
    const removeLocalModel = vi.fn(async () => ({}))
    page.window.showModels({
      authStatus: async () => ({ mode: 'ad', signedIn: true, user: { permissions: ['read', 'models'] } }),
      listLocalModels: async () => ['error', 'downloading', 'not_downloaded'].map(status => ({
        id: 'builtin/' + status, name: 'Model ' + status, kind: 'embedding', support: 'official', status,
      })),
      getModelSuggestions: async () => ({}), listActiveOllamaPulls: async () => ({ pulls: [] }), removeLocalModel,
    })
    const buttons = () => doc.querySelectorAll('button[aria-label="localModelRemove"]')
    await vi.waitFor(() => expect(buttons()).toHaveLength(1))
    buttons()[0].click()
    await vi.waitFor(() => expect(removeLocalModel).toHaveBeenCalledWith('builtin/error'))
  })

  it.each(['not_downloaded', 'error', 'unhealthy'])('lets operators remove an inactive custom reranker in %s', async status => {
    const id = 'test/custom'
    const removeLocalModel = vi.fn(async () => ({}))
    page.window.showModels({
      authStatus: async () => ({ mode: 'ad', signedIn: true, user: { permissions: ['read', 'models'] } }),
      listLocalModels: async () => [{ id, name: 'Custom', kind: 'reranking', support: 'experimental', status,
        health: 'unchecked', subtitle: '旧描述', message: status === 'unhealthy' ? '模型已下载' : '' }],
      getModelSuggestions: async () => ({}), listActiveOllamaPulls: async () => ({ pulls: [] }), removeLocalModel,
    })
    const remove = () => doc.querySelector('button[aria-label="localModelRemove"]')
    await vi.waitFor(() => expect(remove()).toBeTruthy())
    expect(doc.body.textContent).toContain('modelCustomDescription')
    expect(doc.body.textContent).not.toMatch(/旧描述|模型已下载/)
    if (status === 'unhealthy') expect(doc.body.textContent).toContain('modelNeedsValidation')
    remove().click()
    await vi.waitFor(() => expect(removeLocalModel).toHaveBeenCalledWith(id))
  })

  it('changes polling and managed controls on account changes and stops on logout', async () => {
    page.window.HTMLDialogElement.prototype.close = vi.fn()
    let permissions = ['read', 'settings']
    const api = {
      authStatus: async () => ({ mode: 'ad', signedIn: !!permissions, canConfigure: permissions?.includes('settings'), user: { permissions } }),
      getConfig: vi.fn(async () => ({ hfEndpoint: '', localModelCacheDir: '', localWorkerIdleTimeoutMs: 60000 })),
      listLocalModels: vi.fn(async () => []),
      getOcrInstallStatus: vi.fn(async () => null),
      mineruDeploymentStatus: vi.fn(async () => ({ active: false, phase: 'absent', service: 'stopped' })),
      getModelSuggestions: vi.fn(async () => ({})),
      listActiveOllamaPulls: vi.fn(async () => ({ pulls: [] })),
      listOllamaModels: vi.fn(async () => ({ models: [] })),
    }
    const change = detail => page.window.dispatchEvent(new page.window.CustomEvent('dsh-knowledge-session', { detail }))
    const timers = vi.spyOn(page.window, 'setInterval')
    const clear = vi.spyOn(page.window, 'clearInterval')
    page.window.showModels(api)
    await vi.waitFor(() => expect(api.mineruDeploymentStatus).toHaveBeenCalled())
    expect(api.getOcrInstallStatus).toHaveBeenCalledTimes(1)
    expect(api.listLocalModels).not.toHaveBeenCalled()
    expect(api.getModelSuggestions).not.toHaveBeenCalled()
    expect(api.listActiveOllamaPulls).not.toHaveBeenCalled()
    permissions = ['read', 'models']
    change('refresh')
    await vi.waitFor(() => expect(doc.body.textContent).toContain('noLocalModels'))
    expect(api.getOcrInstallStatus).toHaveBeenCalledTimes(1)
    expect(api.listOllamaModels).not.toHaveBeenCalled()
    expect(api.listActiveOllamaPulls).toHaveBeenCalledTimes(1)
    const timer = timers.mock.results[timers.mock.calls.findLastIndex(call => call[1] === 1000)].value
    permissions = ['read']
    change('refresh')
    await vi.waitFor(() => expect(doc.body.textContent).toContain('modelAccessRequired'))
    expect(clear).toHaveBeenCalledWith(timer)
    permissions = undefined
    change('clear')
    await vi.waitFor(() => expect(doc.body.textContent).toContain('signIn'))
    expect(doc.body.textContent).not.toContain('noLocalModels')
  })
})

describe('bound directory rescan (#84)', () => {
  it('uses the remote base override for empty library guidance when local weights are missing', async () => {
    doc.querySelector('.kb-panel-header button[aria-label="close"]').click()
    await vi.waitFor(() => expect(doc.querySelector('.kb-panel-in')).toBeNull())
    const totals = { documentCount: 0, charCount: 0, chunkCount: 0 }
    Object.assign(page.window.panelApi, {
      authStatus: async () => ({ mode: 'ad', signedIn: true, canConfigure: true, bootstrap: false,
        user: { id: 'editor', permissions: ['read', 'settings', 'models'] } }),
      getConfig: async () => ({ hfEndpoint: '', embeddingProvider: 'local', embeddingModel: 'missing' }),
      listBases: async () => [{ id: 'b', name: 'Handbook', ...totals,
        config: { embeddingProvider: 'openai', embeddingModel: 'remote' } }],
      listDocuments: async () => [], stats: async () => totals, getIndexingStatus: async () => [],
    })
    doc.querySelector('.kb-sidebar-action').click()
    await vi.waitFor(() => expect(doc.querySelector('.kb-card')).toBeTruthy())
    doc.querySelector('.kb-card').click()
    await vi.waitFor(() => expect(doc.body.textContent).toContain('noDocuments'))
    expect(doc.body.textContent).not.toMatch(/embeddingModelMissingHint|localModelNotReadyTitle/)
  })

  it('shows the folder sync route instead of unsupported delegated library commands', async () => {
    Object.assign(page.window.panelApi, {
      getConfig: async () => ({ hfEndpoint: '', embeddingProvider: 'none', embeddingModel: '' }),
      listBases: async () => [{ id: 'b', name: 'Demo', managedByOneDrive: true, documentCount: 1, charCount: 10 }],
      listDocuments: async () => [], stats: async () => ({ documentCount: 1, embedded: false, charCount: 10, chunkCount: 1 }),
      getIndexingStatus: async () => [],
    })
    doc.querySelector('.kb-panel-header button[aria-label="close"]').click()
    await vi.waitFor(() => expect(doc.querySelector('.kb-panel-in')).toBeNull())
    doc.querySelector('.kb-sidebar-action').click()
    await vi.waitFor(() => expect(doc.querySelector('.kb-card')).toBeTruthy())
    doc.querySelector('.kb-card').click()
    await vi.waitFor(() => expect(doc.body.textContent).toContain('oneDriveSync'))
    expect(doc.body.textContent).not.toContain('rebuildBase')
    expect(doc.querySelector('button[aria-label="settings"]')).toBeNull()
    expect(doc.body.textContent).toContain('recallTest')
  })

  it.each([[false, 'none'], [false, 'keep'], [false, 'local'], [true, 'local'], [false, 'openai'], [true, 'openai'], [false, 'ollama'], [false, 'openai', true], [false, 'openai', 'cancel']])('offers model migration alongside normal base controls (stale=%s, %s, reset=%s)', async (staleEmbeddings, kind, reset) => {
    doc.querySelector('.kb-panel-header button[aria-label="close"]').click()
    await vi.waitFor(() => expect(doc.querySelector('.kb-panel-in')).toBeNull())
    const totals = { documentCount: 2, charCount: 16, chunkCount: 2, embedded: true, staleEmbeddings }
    const probeEmbeddingDimensions = vi.fn(async () => 1024)
    const restoreBase = vi.fn(async () => ({ id: 'copy', name: 'New copy' }))
    Object.assign(page.window.panelApi, {
      authStatus: async () => ({ mode: 'ad', signedIn: true, canConfigure: true, bootstrap: false,
        user: { id: 'editor', name: 'Editor', permissions: staleEmbeddings ? ['read', 'settings'] : ['read', 'settings', 'models'] } }),
      probeEmbeddingDimensions, restoreBase,
      getConfig: async () => ({ hfEndpoint: '', embeddingProvider: 'local', embeddingModel: 'default' }),
      listBases: async () => [{ id: 'b', name: 'Handbook', canSyncDrive: true, ...totals,
        config: { embeddingProvider: ['none', 'keep'].includes(kind) ? 'local' : kind, embeddingModel: 'prior' } }],
      listDocuments: async () => [], stats: async () => totals, getIndexingStatus: async () => [],
    })
    doc.querySelector('.kb-sidebar-action').click()
    await vi.waitFor(() => expect(doc.querySelector('.kb-card')).toBeTruthy())
    doc.querySelector('.kb-card').click()
    const button = key => Array.from(doc.querySelectorAll('button')).find(b => b.textContent.trim() === key)
    await vi.waitFor(() => {
      expect(button('rebuildBase')?.title).toBe(staleEmbeddings ? 'rebuildHint' : 'restoreHint')
      expect(button('rebuildBase')?.disabled).toBe(false)
    })
    expect(button('syncNow')).toBeTruthy()
    expect(button('recallTest')).toBeTruthy()
    expect(doc.querySelector('button[aria-label="settings"]')).toBeTruthy()
    button('rebuildBase').click()
    await vi.waitFor(() => expect(doc.body.textContent).toContain('restoreKeepModel'))
    const provider = doc.querySelector('option[value="local"]').parentElement
    provider.value = kind
    const name = kind === 'local' ? 'Xenova/gte-small' : 'new-model'
    provider.dispatchEvent(new page.window.Event('change', { bubbles: true }))
    const model = () => doc.querySelector('input[list="kb-restore-model-list"]')
    if (kind === 'none' || kind === 'keep') {
      await vi.waitFor(() => expect(model()).toBeNull())
      const button = Array.from(doc.querySelectorAll('button.kb-primary')).find(b => b.textContent === 'rebuildBase')
      expect(button.disabled).toBe(false)
      button.click()
      await vi.waitFor(() => expect(restoreBase).toHaveBeenCalledWith('b', expect.any(String),
        kind === 'none' ? { embeddingProvider: 'none', searchMode: 'lexical' } : undefined))
      expect(probeEmbeddingDimensions).not.toHaveBeenCalled()
      return
    }
    await vi.waitFor(() => expect(model()).toBeTruthy())
    if (kind !== 'local') {
      const keep = Array.from(doc.querySelectorAll('label')).find(el => el.textContent.includes('restoreKeepConnection'))
      expect(keep.querySelector('input').checked).toBe(true)
      if (reset) keep.querySelector('input').click()
    }
    Object.getOwnPropertyDescriptor(page.window.HTMLInputElement.prototype, 'value').set.call(model(), name)
    model().dispatchEvent(new page.window.Event('input', { bubbles: true }))
    const submit = () => Array.from(doc.querySelectorAll('button.kb-primary')).find(b => b.textContent === 'rebuildBase')
    await vi.waitFor(() => expect(submit()?.disabled).toBe(false))
    if (kind === 'local') {
      for (const choice of ['openai', 'local']) {
        provider.value = choice
        provider.dispatchEvent(new page.window.Event('change', { bubbles: true }))
        await vi.waitFor(() => expect(model().value).toBe(''))
        expect(submit().disabled).toBe(true)
      }
      Object.getOwnPropertyDescriptor(page.window.HTMLInputElement.prototype, 'value').set.call(model(), name)
      model().dispatchEvent(new page.window.Event('input', { bubbles: true }))
      await vi.waitFor(() => expect(submit()?.disabled).toBe(false))
    }
    if (reset === 'cancel') {
      let finish
      probeEmbeddingDimensions.mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
      submit().click()
      await vi.waitFor(() => expect(probeEmbeddingDimensions).toHaveBeenCalledOnce())
      button('cancel').click()
      await vi.waitFor(() => expect(model()).toBeNull())
      finish(1024)
      await new Promise(resolve => setTimeout(resolve, 30))
      expect(restoreBase).not.toHaveBeenCalled()
      return
    }
    submit().click()
    await vi.waitFor(() => expect(restoreBase).toHaveBeenCalledWith('b', expect.any(String),
      expect.objectContaining({ embeddingModel: name })))
    const clear = reset || kind === 'local'
    expect({ ...restoreBase.mock.calls[0][2] }).toStrictEqual({ embeddingProvider: kind, embeddingModel: name,
      ...(clear ? { embeddingBaseUrl: '', embeddingApiKey: '' } : {}) })
    if (!staleEmbeddings) {
      expect(probeEmbeddingDimensions).toHaveBeenCalledWith({ baseId: 'b', provider: kind, model: name,
        ...(clear ? { baseUrl: '', inheritApiKey: true } : {}) })
    }
    expect(probeEmbeddingDimensions).toHaveBeenCalledTimes(staleEmbeddings ? 0 : 1)
  })

  it.each(['syncNow', 'tabText', 'tabUrl'])('refreshes and warns after an unconfirmed %s receipt', async action => {
    doc.querySelector('.kb-panel-header button[aria-label="close"]').click()
    await vi.waitFor(() => expect(doc.querySelector('.kb-panel-in')).toBeNull())
    const submit = vi.fn().mockRejectedValue(page.window.unconfirmed())
    const listDocuments = vi.fn(async () => submit.mock.calls.length
      ? [{ id: 'd', baseId: 'b', title: 'Recovered entry', sourceType: 'file', status: 'completed' }] : [])
    Object.assign(page.window.panelApi, {
      listBases: async () => [{ id: 'b', name: 'Library', canUploadFiles: true, canSyncDrive: action === 'syncNow', documentCount: 0, charCount: 0 }],
      listDocuments, addTextDocument: submit, addUrlDocument: submit, syncSharePoint: submit,
      stats: async () => ({}), getIndexingStatus: async () => [],
    })
    const button = key => [...doc.querySelectorAll('button')].find(el => el.textContent.trim() === key && !el.disabled)
    const click = async find => { await vi.waitFor(() => expect(find()).toBeTruthy()); find().click() }
    doc.querySelector('.kb-sidebar-action').click()
    await click(() => doc.querySelector('.kb-card'))
    if (action !== 'syncNow') await click(() => button('addSource'))
    await click(() => button(action))
    if (action !== 'syncNow') {
      const field = tag => doc.querySelector('[role="dialog"][aria-label="' + action + '"] ' + tag)
      await vi.waitFor(() => expect(field('input')).toBeTruthy())
      for (const input of [field('input'), field('textarea')].filter(Boolean)) {
        Object.getOwnPropertyDescriptor(Object.getPrototypeOf(input), 'value').set.call(input, 'https://example.com/')
        input.dispatchEvent(new page.window.Event('input', { bubbles: true }))
      }
      await click(() => field('button.kb-primary:enabled'))
    }
    await vi.waitFor(() => expect(doc.body.textContent).toContain('Recovered entry'))
    expect(submit).toHaveBeenCalledOnce()
    expect(doc.body.textContent).toContain('operationUnconfirmed')
    expect(doc.body.textContent).not.toContain('sharePointSyncFailed')
  })

  it.each(['bound', 'upload', 'graph'])('offers file source editing beyond the header list (%s)', async kind => {
    doc.querySelector('.kb-panel-header button[aria-label="close"]').click()
    await vi.waitFor(() => expect(doc.querySelector('.kb-panel-in')).toBeNull())
    const files = Array.from({ length: 5 }, (_, i) => ({
      id: 'f' + i, baseId: 'b', title: 'File' + i, sourceType: 'file', status: 'completed',
      sourcePath: i === 4 && kind === 'upload' ? undefined : '/docs/' + i,
    }))
    const sourceInfo = files.slice(0, 4).map(file => ({ sourceId: file.id, kind: 'file', text: file.title, sourcePath: file.sourcePath }))
    Object.assign(page.window.panelApi, {
      listBases: async () => [{ id: 'b', name: 'Docs', documentCount: 5, charCount: 0, sourceInfo,
        config: kind === 'graph' ? { sharepoint: { target: 'drive' } } : {} }],
      listDocuments: async () => files, stats: async () => ({}), getIndexingStatus: async () => [],
    })
    doc.querySelector('.kb-sidebar-action').click()
    await vi.waitFor(() => expect(doc.querySelector('.kb-card')).toBeTruthy())
    doc.querySelector('.kb-card').click()
    const row = () => doc.querySelector('[aria-label="File4"]')?.closest('.kb-row')
    await vi.waitFor(() => expect(row()).toBeTruthy())
    row().dispatchEvent(new page.window.MouseEvent('contextmenu', { bubbles: true }))
    const menu = () => [...doc.querySelectorAll('button.kb-menuitem')]
    await vi.waitFor(() => expect(menu().length).toBeGreaterThan(0))
    const entry = menu().find(el => ['fileBind', 'sourcePathEdit'].includes(el.textContent))
    if (kind === 'graph') { expect(entry).toBeUndefined(); return }
    expect(entry?.textContent).toBe(kind === 'bound' ? 'sourcePathEdit' : 'fileBind')
    entry.click()
    await vi.waitFor(() => expect(doc.querySelector('[role="dialog"][aria-label="sourcePathEdit"] input')?.value)
      .toBe(kind === 'bound' ? '/docs/4' : ''))
  })

  it('explains the missing read grant without opening the workspace for a sync-only user', async () => {
    doc.querySelector('.kb-panel-header button[aria-label="close"]').click()
    await vi.waitFor(() => expect(doc.querySelector('.kb-panel-in')).toBeNull())
    const listBases = vi.fn()
    Object.assign(page.window.panelApi, {
      authStatus: async () => ({ mode: 'ad', signedIn: true, user: { id: 'dave', permissions: ['sync'] } }),
      listBases,
    })
    doc.querySelector('.kb-sidebar-action').click()
    await vi.waitFor(() => expect(doc.body.textContent).toContain('panelNeedsRead'))
    expect(doc.body.textContent).toContain('signOut')
    expect(listBases).not.toHaveBeenCalled()
  })

  it.each([[false, false], [true, false], [true, true]])('gates redacted rescans on both sync role (%s) and base eligibility (%s)', async (sync, eligible) => {
    doc.querySelector('.kb-panel-header button[aria-label="close"]').click()
    await vi.waitFor(() => expect(doc.querySelector('.kb-panel-in')).toBeNull())
    const last = { status: 'failed', countsRedacted: true, finishedAt: 1, created: 0, failed: 0 }
    const source = {sourceId: 'root', kind: 'directory', text: 'Manuals', sourceBound: true, lastDirectorySync: last}
    const totals = {documentCount: 1, charCount: 16, chunkCount: 1}
    Object.assign(page.window.panelApi, {
      startDirectoryRescan: async (_, runId) => ({ last: { ...last, status: 'synced', runId } }),
      authStatus: async () => ({mode: 'ad', signedIn: true, canConfigure: false, bootstrap: false,
        user: {id: 'sam', name: 'Sam', permissions: sync ? ['read', 'sync'] : ['read']}}),
      listBases: async () => [{id: 'b', name: 'Shared', canImportPath: eligible, sourceInfo: [source], ...totals}],
      listDocuments: async () => [{id: 'root', baseId: 'b', title: 'Manuals', sourceType: 'directory', sourceBound: true,
        status: 'completed', createdAt: 1, updatedAt: 1, ...totals}],
      stats: async () => totals, getIndexingStatus: async () => [],
    })
    doc.querySelector('.kb-sidebar-action').click()
    await vi.waitFor(() => expect(doc.querySelector('.kb-card')).toBeTruthy())
    expect(doc.querySelector('.kb-card .kb-iconbtn')).toBeNull()
    doc.querySelector('.kb-card').click()
    await vi.waitFor(() => expect(doc.body.textContent).toContain('Manuals'))
    expect(doc.querySelector('[aria-label="selectAll"]')).toBeNull()
    expect(doc.body.textContent).not.toMatch(/newGroup|sourcePathEdit|directoryBind|bulkReindex/)
    await vi.waitFor(() => {
      const scan = Array.from(doc.querySelectorAll('button')).find(button => button.textContent === 'directoryRescan')
      expect(scan?.disabled).toBe(eligible ? false : undefined)
    })
    expect(doc.body.textContent).toContain('syncFailed')
    expect(doc.body.textContent).not.toContain('syncFailed 0')
    if (eligible) {
      Array.from(doc.querySelectorAll('button')).find(b => b.textContent === 'directoryRescan').click()
      await vi.waitFor(() => expect(doc.body.textContent).toContain('directoryScanSynced'))
      expect(doc.body.textContent).not.toContain('syncNoChanges')
    }
    // Manual sync never delegates the power to schedule service-account scans.
    expect(doc.querySelector('select[aria-label^="directorySyncInterval"]')).toBeNull()
  })

  it.each(['start', 'reconcile', 'poll'])('stops tracking a deleted directory on a permanent %s error', async phase => {
    const source = { sourceId: 'root', kind: 'directory', text: 'Manuals', sourcePath: '/manuals' }
    const totals = {documentCount: 1, charCount: 42, chunkCount: 1}
    const base = {id: 'b', name: 'Handbook', sourceInfo: [source], ...totals}
    let deleted = false
    const status = vi.fn(async () => { deleted = true; throw page.window.apiError(404) })
    Object.assign(page.window.panelApi, {
      listBases: async () => [base], listDocuments: async () => deleted ? [] : [{
        id: source.sourceId, baseId: base.id, title: source.text, sourceType: 'directory', sourcePath: source.sourcePath,
        status: 'completed', createdAt: 1, updatedAt: 1, ...totals,
      }],
      stats: async () => totals, getIndexingStatus: async () => [],
      startDirectoryRescan: async (sourceId, runId) => {
        if (phase === 'poll') return { active: { sourceId, runId, title: source.text, processed: 0 } }
        if (phase === 'start') { deleted = true; throw page.window.apiError(404) }
        throw new Error('offline')
      },
      getDirectoryRescan: status,
    })
    doc.querySelector('.kb-panel-header button[aria-label="close"]').click()
    await vi.waitFor(() => expect(doc.querySelector('.kb-panel-in')).toBeNull())
    doc.querySelector('.kb-sidebar-action').click()
    await vi.waitFor(() => expect(doc.querySelector('.kb-card')).toBeTruthy())
    doc.querySelector('.kb-card').click()
    const scan = () => Array.from(doc.querySelectorAll('button')).find(button => button.textContent === 'directoryRescan')
    await vi.waitFor(() => expect(scan()?.disabled).toBe(false))
    scan().click()
    await vi.waitFor(() => expect(doc.body.textContent).toContain(phase === 'start' ? 'Source gone' : 'directoryScanUnconfirmed'))
    expect(doc.body.textContent).not.toContain('directoryScanReconnecting')
    expect(status).toHaveBeenCalledTimes(phase === 'start' ? 0 : 1)
  })

  it('keeps stored rechunk but skips live AD reads for a settings operator without sync', async () => {
    doc.querySelector('.kb-panel-header button[aria-label="close"]').click()
    await vi.waitFor(() => expect(doc.querySelector('.kb-panel-in')).toBeNull())
    const row = { baseId: 'b', status: 'completed', createdAt: 1, updatedAt: 1, chunkCount: 1 }
    const scan = vi.fn()
    const rebuild = vi.fn(async ids => ({ reindexed: ids.length, items: [] }))
    Object.assign(page.window.panelApi, {
      authStatus: async () => ({ mode: 'ad', signedIn: true, canConfigure: true, user: { id: 'admin', permissions: ['read','settings'] } }),
      listDocuments: async () => [
        { ...row, id: 'busy', title: 'Busy', sourceType: 'file', status: 'processing' },
        { ...row, id: 'path', title: 'Bound', sourceType: 'file', sourceBound: true, processing: { provider: 'builtin', warnings: [] } },
        { ...row, id: 'dir', title: 'Folder', sourceType: 'directory', sourcePath: '/dir' },
        { ...row, id: 'note', title: 'Note', sourceType: 'text' },
      ],
      getIndexingStatus: async () => [], stats: async () => ({}), startDirectoryRescan: scan, reindexDocuments: rebuild,
    })
    doc.querySelector('.kb-sidebar-action').click()
    await vi.waitFor(() => expect(doc.querySelector('.kb-card')).toBeTruthy())
    doc.querySelector('.kb-card').click()
    await vi.waitFor(() => expect(doc.querySelector('[aria-label="Bound"]')).toBeTruthy())
    doc.querySelector('[aria-label="Bound"]').closest('.kb-row').dispatchEvent(new page.window.MouseEvent('contextmenu', { bubbles: true }))
    const menu = () => [...doc.querySelectorAll('button.kb-menuitem')].map(button => button.textContent)
    await vi.waitFor(() => expect(menu()).toContain('rechunkDocument'))
    expect(menu()).not.toContain('reindexButton')
    expect(menu()).not.toContain('reparseDocument')
    doc.querySelector('[aria-label="selectAll"]').click()
    const bulk = () => Array.from(doc.querySelectorAll('button')).find(button => button.textContent === 'bulkReindex')
    await vi.waitFor(() => expect(bulk()?.disabled).toBe(false))
    bulk().click()
    await vi.waitFor(() => expect(rebuild).toHaveBeenCalledWith(['note']))
    expect(scan).not.toHaveBeenCalled()
    await vi.waitFor(() => expect(doc.body.textContent).toContain('skipped 2 requiring sync permission'))
    expect(doc.body.textContent).toContain('skipped 1 in progress')
    expect(doc.body.textContent).not.toContain('{count}')
  })

  it('only offers Cancel for active tasks and distinguishes parse failures and interruptions', async () => {
    const row = { baseId: 'b', createdAt: 1, updatedAt: 1, sourceType: 'file', chunkCount: 1 }
    Object.assign(page.window.panelApi, {
      listDocuments: async () => [
        { ...row, id: 'p', title: 'Waiting', status: 'pending' },
        { ...row, id: 'b', title: 'Active', status: 'processing' },
        { ...row, id: 'a', title: 'Broken', status: 'failed', errorCode: 'parse_failed', embeddingError: 'Bad ZIP' },
        { ...row, id: 'i', title: 'Stopped', status: 'failed', errorCode: 'interrupted', embeddingError: 'Cancelled' },
      ], stats: async () => ({ documentCount: 4 }), getIndexingStatus: async () => [],
      cancelProcessing: async () => ({ cancelled: false }),
    })
    doc.querySelector('.kb-card').click()
    const find = name => doc.querySelector('[aria-label="' + name + '"]')?.closest('.kb-row')
    await vi.waitFor(() => expect(find('Waiting')).toBeTruthy())
    for (const [title, label, detail] of [['Broken', 'errorParseFailed', 'Bad ZIP'], ['Stopped', 'statusInterrupted', 'Cancelled']]) {
      expect(find(title).textContent).toContain(label)
      expect(find(title).querySelector('[role="img"][title="' + detail + '"]').getAttribute('aria-label')).toBe(label + ': ' + detail)
    }
    const menu = name => [...doc.querySelectorAll('button.kb-menuitem')].find(button => button.textContent === name)
    for (const name of ['Waiting', 'Active']) {
      find(name).dispatchEvent(new page.window.MouseEvent('contextmenu', { bubbles: true, cancelable: true }))
      await vi.waitFor(() => expect(menu('viewSource')).toBeTruthy())
      if (name === 'Waiting') expect(menu('cancel')).toBeUndefined()
      else {
        await vi.waitFor(() => expect(menu('cancel')).toBeTruthy())
        menu('cancel').click()
        await vi.waitFor(() => expect(doc.body.textContent).toContain('noActiveProcessing'))
      }
    }
  })

  it('reports an overlapping child rebuild after returning to its folder and keeps saved scan outcomes visible', async () => {
    const common = { baseId: 'b', status: 'completed', createdAt: 1, updatedAt: 1, chunkCount: 1 }
    const rows = [
      { ...common, id: 'parent', title: 'Manuals', sourceType: 'directory' },
      { ...common, id: 'child', title: 'Note', sourceType: 'text', parentDirectoryId: 'parent' },
      { ...common, id: 'tracked', title: 'Archive', sourceType: 'directory', sourceBound: true,
        lastDirectorySync: {status: 'failed', finishedAt: 1, failed: 2, unprocessed: 5} },
      { ...common, id: 'masked', title: 'Shared', sourceType: 'directory', sourceBound: true,
        lastDirectorySync: {status: 'partial', finishedAt: 1, countsRedacted: true, failed: 2, unprocessed: 5} },
    ]
    let finish
    const submit = vi.fn(() => new Promise(resolve => { finish = resolve }))
    Object.assign(page.window.panelApi, {
      listDocuments: async () => rows, stats: async () => ({ documentCount: 4 }), getIndexingStatus: async () => [],
      reindexDocument: submit,
    })
    const row = name => doc.querySelector('[aria-label="' + name + '"]')?.closest('.kb-row')
    const reindex = async name => {
      await vi.waitFor(() => expect(row(name)).toBeTruthy())
      row(name).dispatchEvent(new page.window.MouseEvent('contextmenu', { bubbles: true, cancelable: true }))
      const entry = () => [...doc.querySelectorAll('button.kb-menuitem')].find(el => el.textContent === 'reindexButton')
      await vi.waitFor(() => expect(entry()).toBeTruthy())
      entry().click()
      await vi.waitFor(() => expect(entry()).toBeUndefined())
    }
    doc.querySelector('.kb-card').click()
    await vi.waitFor(() => expect(row('Archive')?.textContent).toContain('syncFailed'))
    expect(row('Archive').textContent).toContain('Files not started (at least) · 5')
    expect(row('Shared').textContent).toContain('directoryScanPartial')
    expect(row('Shared').textContent).not.toContain('Files not started')
    row('Manuals').click()
    await reindex('Note')
    ;[...doc.querySelectorAll('button')].find(el => el.textContent.includes('backToParent')).click()
    await reindex('Manuals')
    await vi.waitFor(() => expect(doc.body.textContent).toContain('taskOverlap'))
    expect(submit).toHaveBeenCalledOnce()
    finish({})
  })

  it.each(['single', 'bulk'])('keeps pending %s reindex state independent of later clicks', async kind => {
    const rows = ['One', 'Two'].map(title => ({ id: title, baseId: 'b', title, sourceType: 'text', status: 'completed',
      createdAt: 1, updatedAt: 1, chunkCount: 1 }))
    let finish
    const submit = vi.fn(() => new Promise(resolve => { finish = resolve }))
    Object.assign(page.window.panelApi, {
      listDocuments: async () => rows, stats: async () => ({ documentCount: 2 }), getIndexingStatus: async () => [],
      reindexDocument: submit, reindexDocuments: submit,
    })
    doc.querySelector('.kb-card').click()
    const one = () => doc.querySelector('[aria-label="One"]')
    const two = () => doc.querySelector('[aria-label="Two"]')
    const row = () => one().closest('.kb-row')
    await vi.waitFor(() => expect(one()).toBeTruthy())
    const reindex = async () => {
      row().dispatchEvent(new page.window.MouseEvent('contextmenu', { bubbles: true, cancelable: true }))
      const entry = () => [...doc.querySelectorAll('button.kb-menuitem')].find(el => el.textContent === 'reindexButton')
      await vi.waitFor(() => expect(entry()).toBeTruthy())
      entry().click()
      await vi.waitFor(() => expect(entry()).toBeUndefined())
    }
    if (kind === 'single') {
      await reindex()
      await reindex()
    } else {
      one().click()
      const bulk = () => [...doc.querySelectorAll('button')].find(b => b.textContent === 'bulkReindex')
      await vi.waitFor(() => expect(bulk()?.disabled).toBe(false))
      bulk().click()
      await vi.waitFor(() => expect(submit).toHaveBeenCalledWith(['One']))
      two().click()
      await vi.waitFor(() => expect(two().getAttribute('aria-checked')).toBe('true'))
    }
    if (kind === 'bulk') {
      const button = key => [...doc.querySelectorAll('button')].find(b => b.textContent.includes(key))
      button('recallTest').click()
      const input = () => doc.querySelector('input[placeholder="searchPlaceholder"]')
      await vi.waitFor(() => expect(input()).toBeTruthy())
      Object.getOwnPropertyDescriptor(page.window.HTMLInputElement.prototype, 'value').set.call(input(), 'test')
      input().dispatchEvent(new page.window.Event('input', { bubbles: true }))
      await vi.waitFor(() => expect(button('searchButton')?.disabled).toBe(false))
    }
    expect(submit).toHaveBeenCalledOnce()
    expect(row().textContent).toContain('statusParsing')
    finish({ reindexed: 1, failed: 0, skipped: 0, items: [] })
    await vi.waitFor(() => expect(row().textContent).not.toContain('statusParsing'))
    if (kind === 'bulk') expect(two().getAttribute('aria-checked')).toBe('true')
  })

  it.each([['refreshUrl', 'error'], ['refreshUrl', 'cancel'], ['reindexButton', 'cancel'], ['bulkReindex', 'cancel']])(
    'polls a slow %s from idle until %s', async (action, outcome) => {
      const row = { id: 'u', baseId: 'b', title: 'Website', sourceType: 'url', status: 'completed', createdAt: 1, updatedAt: 1 }
      let pending, observed = false
      const refreshUrlDocument = vi.fn(() => new Promise((_, reject) => {
        pending = () => { pending = undefined; reject(new Error('refresh ended')) }
      }))
      const cancelProcessing = vi.fn(async () => { pending(); return { cancelled: true } })
      const listDocuments = vi.fn(async () => [pending && observed ? { ...row, status: 'processing', indexingPhase: 'parsing' } : row])
      Object.assign(page.window.panelApi, {
        listDocuments, refreshUrlDocument, reindexDocument: refreshUrlDocument, reindexDocuments: refreshUrlDocument, cancelProcessing, stats: async () => ({ documentCount: 1 }),
        getIndexingStatus: async () => {
          if (!pending) return []
          if (!observed) { observed = true; return [] }
          return [{ baseId: 'b', docId: 'u', phase: 'parsing', progress: 0 }]
        },
      })
      doc.querySelector('.kb-card').click()
      const target = () => doc.querySelector('[aria-label="Website"]')?.closest('.kb-row')
      const menu = name => [...doc.querySelectorAll('button.kb-menuitem')].find(b => b.textContent === name)
      const open = () => target().dispatchEvent(new page.window.MouseEvent('contextmenu', { bubbles: true, cancelable: true }))
      await vi.waitFor(() => expect(target()).toBeTruthy())
      if (action === 'bulkReindex') {
        doc.querySelector('[aria-label="selectAll"]').click()
        const bulk = () => [...doc.querySelectorAll('button')].find(button => button.textContent === action)
        await vi.waitFor(() => expect(bulk()?.disabled).toBe(false))
        bulk().click()
      } else {
        open()
        await vi.waitFor(() => expect(menu(action)).toBeTruthy())
        menu(action).click()
      }
      await vi.waitFor(() => expect(listDocuments.mock.results.length).toBeGreaterThan(1), { timeout: 3000 })
      await vi.waitFor(() => expect(target().textContent).toContain('statusParsing'), { timeout: 3000 })
      const loads = listDocuments.mock.calls.length
      if (outcome === 'cancel') {
        open()
        await vi.waitFor(() => expect(menu('cancel')).toBeTruthy())
        menu('cancel').click()
        await vi.waitFor(() => expect(cancelProcessing).toHaveBeenCalledWith('u'))
      } else pending()
      await vi.waitFor(() => expect(listDocuments.mock.calls.length).toBeGreaterThan(loads))
      await vi.waitFor(() => expect(target().textContent).not.toContain('statusParsing'))
    })

  it('offers the document title prompt for a URL via the document menu', async () => {
    const row = { id: 'u', baseId: 'b', title: 'Website', sourceType: 'url', status: 'completed', createdAt: 1, updatedAt: 1 }
    Object.assign(page.window.panelApi, {
      listDocuments: async () => [row], stats: async () => ({ documentCount: 1 }), getIndexingStatus: async () => [],
    })
    doc.querySelector('.kb-card').click()
    const entry = name => Array.from(doc.querySelectorAll('*')).find(node => !node.children.length && node.textContent === name)
    await vi.waitFor(() => expect(entry('Website')).toBeTruthy())
    entry('Website').dispatchEvent(new page.window.MouseEvent('contextmenu', { bubbles: true, cancelable: true }))
    await vi.waitFor(() => expect(entry('renameDoc')).toBeTruthy())
    const labels = Array.from(doc.querySelectorAll('button.kb-menuitem'), el => el.textContent)
    expect(labels).not.toContain('reparseDocument')
    expect(labels).toContain('refreshUrl')
    entry('renameDoc').click()
    await vi.waitFor(() => expect(doc.body.textContent).toContain('documentTitle'))
    expect(Array.from(doc.querySelectorAll('input')).some(input => input.value === 'Website')).toBe(true)
  })

  it('warns when a document repair publishes keyword-only results', async () => {
    const totals = { documentCount: 1, charCount: 16, chunkCount: 1 }
    const row = { id: 'd', baseId: 'b', title: 'Manual', sourceType: 'file', status: 'completed', createdAt: 1, updatedAt: 1, ...totals }
    Object.assign(page.window.panelApi, {
      listDocuments: async () => [row], stats: async () => totals, getIndexingStatus: async () => [],
      reindexDocument: async () => ({ ...row, embeddingError: 'provider details' }),
    })
    doc.querySelector('.kb-card').click()
    const entry = name => Array.from(doc.querySelectorAll('*')).find(node => (!node.children.length || node.classList.contains('kb-menuitem')) && node.textContent === name)
    await vi.waitFor(() => expect(entry('Manual')).toBeTruthy())
    entry('Manual').dispatchEvent(new page.window.MouseEvent('contextmenu', { bubbles: true, cancelable: true }))
    await vi.waitFor(() => expect(entry('reindexButton')).toBeTruthy())
    entry('reindexButton').click()
    await vi.waitFor(() => expect(doc.body.textContent).toContain('embeddingFailed · lexicalOnly · Manual'))
    expect(doc.body.textContent).not.toContain('provider details')
  })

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
      listBases: async () => [base], listDocuments: async () => [{...directory, directoryScan: active},
        ...(active ? [{...directory, id: 'lost', parentDirectoryId: directory.id, title: 'Lost folder', sourcePath: undefined}] : [])],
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
    // The unrestricted local profile can still configure the schedule.
    expect(doc.querySelector('select[aria-label^="directorySyncInterval"]')).toBeTruthy()
    const scanButton = Array.from(doc.querySelectorAll('button')).find(button => button.textContent === 'directoryRescan')
    await vi.waitFor(() => expect(scanButton.disabled).toBe(false))
    scanButton.click()
    await vi.waitFor(() => expect(doc.body.textContent).toContain('directoryScanReconnecting'))
    close()
    await reopenBase()
    await vi.waitFor(() => expect(doc.body.textContent).toContain('directoryScanProgress 17 · part17.md'))
    for (const title of ['Manuals', 'Lost folder']) {
      const folder = () => doc.querySelector('[aria-label="' + title + '"]')?.closest('.kb-row')
      await vi.waitFor(() => expect(folder()).toBeTruthy())
      folder().click()
    }
    await vi.waitFor(() => expect(doc.body.textContent).toContain('backToParent'))
    last = {runId: active.runId, status: 'partial', created: 17, updated: 0, deleted: 0, unchanged: 0, failed: 1,
      startedAt: 1, finishedAt: 2, error: 'part18.md: read error', unprocessed: 14}
    active = undefined
    await vi.waitFor(() => expect(doc.body.textContent).toContain('part18.md: read error'), {timeout: 3000})
    await vi.waitFor(() => expect(doc.body.textContent).not.toContain('backToParent'))
    expect(doc.querySelector('[aria-label="Manuals"]')).toBeTruthy()
    expect(doc.body.textContent).toContain('Files not started (at least) · 14')
    expect(doc.body.textContent).not.toContain('directoryScanProgress')
    expect(starts).toBe(1)
    expect(legacyCalls).toBe(0)
  })

  it.each([false, true])('reports incomplete passage indexes before and after count repair (reconciled=%s)', async reconciled => {
    const totals = { documentCount: 1, storedDocCount: 1, charCount: 48, tokenCount: 12, chunkCount: 2 }
    const item = { id: 'a', title: 'Record', sourceType: 'text', baseId: 'b', status: 'completed', createdAt: 1, ...totals }
    page.window.TextEncoder = TextEncoder
    const listChunks = vi.fn(async (_id, _limit, offset) => offset ? [] : [{ id: 'first', text: 'Saved passage', index: 0 },
      ...(reconciled ? [{ id: 'last', text: 'Surviving passage', index: 2 }] : [])])
    Object.assign(page.window.panelApi, {
      listDocuments: async () => [item], stats: async () => totals, getIndexingStatus: async () => [],
      getDocument: async () => ({ rawText: 'Saved passage' }), listChunks,
    })
    doc.querySelector('.kb-card').click()
    await vi.waitFor(() => expect(doc.querySelector('[aria-label="Record"]')).toBeTruthy())
    doc.querySelector('[aria-label="Record"]').closest('.kb-row').click()
    const button = name => [...doc.querySelectorAll('button')].find(b => b.textContent === name)
    await vi.waitFor(() => expect(button('chunks (2)')).toBeTruthy())
    button('chunks (2)').click()
    if (!reconciled) {
      await vi.waitFor(() => expect(button('loadMoreChunks')?.disabled).toBe(false))
      button('loadMoreChunks').click()
    }
    await vi.waitFor(() => expect(doc.body.textContent).toContain('incompleteChunkIndex'))
    expect(button('loadMoreChunks')).toBeUndefined()
    expect(doc.body.textContent).toContain('Saved passage')
    expect(listChunks).toHaveBeenCalledTimes(reconciled ? 1 : 2)
  })

  it('discards earlier chunks and restarts at zero after a same-ID publication conflict', async () => {
    const totals = { documentCount: 1, storedDocCount: 1, charCount: 48, tokenCount: 12, chunkCount: 2 }
    const item = { id: 'a', title: 'Record', sourceType: 'text', baseId: 'b', status: 'completed', createdAt: 1, ...totals }
    page.window.TextEncoder = TextEncoder
    let revision = 'first'
    const listChunks = vi.fn(async (_id, _limit, offset, publication) => {
      if (offset && revision === 'first') {
        revision = 'second'
        throw page.window.apiError(409)
      }
      return [{ id: publication + offset, text: publication + ' passage ' + offset, index: offset }]
    })
    Object.assign(page.window.panelApi, {
      listDocuments: async () => [{ ...item, publication: revision }], stats: async () => totals, getIndexingStatus: async () => [],
      getDocument: async () => ({ rawText: revision }), listChunks,
    })
    doc.querySelector('.kb-card').click()
    await vi.waitFor(() => expect(doc.querySelector('[aria-label="Record"]')).toBeTruthy())
    doc.querySelector('[aria-label="Record"]').closest('.kb-row').click()
    const button = name => [...doc.querySelectorAll('button')].find(b => b.textContent === name)
    await vi.waitFor(() => expect(button('chunks (2)')).toBeTruthy())
    button('chunks (2)').click()
    await vi.waitFor(() => expect(doc.body.textContent).toContain('first passage 0'))
    button('loadMoreChunks').click()
    await vi.waitFor(() => expect(doc.body.textContent).toContain('second passage 0'))
    expect(doc.body.textContent).not.toContain('first passage')
    button('loadMoreChunks').click()
    await vi.waitFor(() => expect(doc.body.textContent).toContain('second passage 1'))
    expect(listChunks.mock.calls.map(call => call.slice(2, 4))).toEqual([[0,'first'], [1,'first'], [0,'second'], [1,'second']])
  })

  it.each([200, 401, 'application/pdf', 'application/octet-stream'])('handles oversized, expired or damaged original PDFs (%s)', async status => {
    const totals = { documentCount: 1, storedDocCount: 1, charCount: 48, tokenCount: 12, chunkCount: 1 }
    const pdf = { id: 'large', title: 'Manual', fileName: 'manual.pdf', sourceType: 'file', baseId: 'b',
      status: 'completed', createdAt: 1, updatedAt: 1, ...totals }
    Object.assign(page.window.panelApi, {
      listDocuments: async () => [pdf], stats: async () => totals, getIndexingStatus: async () => [],
      getDocument: async () => pdf, listChunks: async () => [],
    })
    const cleared = vi.fn()
    page.window.addEventListener('dsh-knowledge-session', event => cleared(event.detail))
    // Match the native Response here. jsdom's older Blob lacks text().
    page.window.Blob = Blob
    page.window.fetch = vi.fn(async () => typeof status === 'string'
      ? new Response('damaged file', {headers: {'content-type': status}})
      : new Response(null, { status, headers: { 'content-length': String(100 * 1024 * 1024 + 1) } }))
    doc.querySelector('.kb-card').click()
    await vi.waitFor(() => expect(doc.querySelector('[aria-label="Manual"]')).toBeTruthy())
    doc.querySelector('[aria-label="Manual"]').closest('.kb-row').click()
    if (status === 401) {
      await vi.waitFor(() => expect(cleared).toHaveBeenCalledWith('clear'))
      return
    }
    await vi.waitFor(() => expect(doc.querySelector('a[download]')).toBeTruthy())
    const link = doc.querySelector('a[download]')
    if (typeof status === 'string') expect(doc.body.textContent).toContain('pdfFormatUnknown')
    expect(link.getAttribute('href')).toBe('/knowledge/documents/large/raw')
    expect(link.hasAttribute('data-knowledge-source-external')).toBe(true)
    expect(doc.querySelector('iframe')).toBeNull()
  })

  it.each(['delete', 'reindex', 'mixed', 'dismiss'])('limits bulk %s to shown siblings and previews every selected root', async action => {
    const totals = { documentCount: 4, storedDocCount: 2, charCount: 48, tokenCount: 12, chunkCount: 2 }
    const common = { baseId: 'b', status: 'completed', createdAt: 1, updatedAt: 1, ...totals }
    const docs = [
      { ...common, id: 'f', title: 'Manuals', sourceType: 'directory', sourcePath: '/manuals' },
      { ...common, id: 'a', title: 'Note', sourceType: 'text', parentDirectoryId: 'f' },
      { ...common, id: 'b', title: 'Other', sourceType: 'file', parentDirectoryId: 'f' },
      { ...common, id: 'c', title: 'Large', sourceType: 'file' },
    ]
    const remove = vi.fn(async ids => ({ deleted: ids.length }))
    const rebuild = vi.fn(async ids => ({ reindexed: ids.length, items: [] }))
    const preview = id => ({ documentId: id, revision: 'reviewed-' + id, ...(id === 'f'
      ? { requiresRecursive: true, directories: 1, files: 2, chunks: 3, rawSnapshots: 1 }
      : { requiresRecursive: false, directories: 0, files: 1, chunks: 100, rawSnapshots: 1 }) })
    const impact = vi.fn(async ids => ids.map(preview))
    Object.assign(page.window.panelApi, {
      listDocuments: async () => docs, stats: async () => totals, getIndexingStatus: async () => [],
      getDeleteImpacts: impact, deleteDocuments: remove, reindexDocuments: rebuild,
    })
    const click = async find => {
      await vi.waitFor(() => expect(find()?.disabled).toBe(false))
      find().click()
    }
    const button = text => [...doc.querySelectorAll('button')].filter(el => el.textContent === text).at(-1)
    doc.querySelector('.kb-card').click()
    await vi.waitFor(() => expect(doc.querySelector('[aria-label="Manuals"]')).toBeTruthy())
    if (action !== 'mixed' && action !== 'dismiss') {
      doc.querySelector('[aria-label="Manuals"]').closest('.kb-row').click()
      await vi.waitFor(() => expect(doc.querySelector('[aria-label="Note"]')).toBeTruthy())
    }
    doc.querySelector('[aria-label="selectAll"]').click()
    if (action === 'reindex') {
      await click(() => button('bulkReindex'))
      await vi.waitFor(() => expect(rebuild).toHaveBeenCalledWith(['a', 'b']))
      return
    }
    if (action === 'delete') {
      const other = doc.querySelector('[aria-label="Other"]')
      await vi.waitFor(() => expect(other.getAttribute('aria-checked')).toBe('true'))
      other.click()
      await vi.waitFor(() => expect(other.getAttribute('aria-checked')).toBe('false'))
    }
    let finish
    if (action === 'dismiss') impact.mockImplementationOnce(ids => new Promise(resolve => { finish = () => resolve(ids.map(preview)) }))
    await click(() => button('bulkDelete'))
    await click(() => [...doc.querySelectorAll('button')].filter(el => el.textContent === 'bulkDelete')[1])
    if (action === 'dismiss') {
      await vi.waitFor(() => expect(impact).toHaveBeenCalledOnce())
      button('✕').click()
      finish()
      await new Promise(resolve => setTimeout(resolve, 30))
      expect(doc.body.textContent).not.toContain('confirmCascadeBulkDeleteTitle')
      expect(remove).not.toHaveBeenCalled()
      return
    }
    if (action === 'mixed') {
      await vi.waitFor(() => expect(doc.body.textContent).toContain('cascadeImpactChunks: 103'))
      expect(doc.body.textContent).toContain('cascadeImpactFiles: 3')
      expect(doc.body.textContent).toContain('cascadeImpactSnapshots: 2')
      await click(() => button('cascadeDeleteConfirm (2)'))
      await vi.waitFor(() => expect(remove).toHaveBeenCalledWith(['f', 'c'], [preview('f'), preview('c')]))
    } else {
      await vi.waitFor(() => expect(remove).toHaveBeenCalledWith(['a'], [preview('a')]))
    }
    expect(impact.mock.calls).toEqual([[action === 'mixed' ? ['f', 'c'] : ['a']]])
  })

  it('rebuilds selected directory roots and ordinary files once through the batch path', async () => {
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
    await vi.waitFor(() => expect(batches).toEqual([['root', 'other']]))
    expect(starts).toEqual([])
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
  it('keeps inspection and deletion available while pausing row and bulk processing', async () => {
    const processing = { paused: true }
    const snapshot = { processing, scanning: { total: 0 }, import: null, reindex: null, active: [],
      embedding: { documents: 1, chunks: 2, vectors: 0, embedded: false, chunkless: 0, repairable: 0 } }
    page.window.fetch = async url => ({ ok: true, status: 200,
      json: async () => ({ ok: true, value: url.includes('/pipeline') ? snapshot : processing }) })
    const row = {baseId: 'b', status: 'completed', createdAt: 1, updatedAt: 1, chunkCount: 1}
    Object.assign(page.window.panelApi, {
      listDocuments: async () => [
        {...row, id: 'd', title: 'Bound', sourceType: 'directory', sourceBound: true},
        {...row, id: 'f', title: 'Page', sourceType: 'url', processing: { provider: 'builtin', warnings: [] }},
      ],
      stats: async () => ({}), getIndexingStatus: async () => [],
    })
    doc.querySelector('.kb-card').click()
    await vi.waitFor(() => expect(doc.body.textContent).toContain('Resume all'), {timeout: 3200})
    doc.querySelector('[aria-label="selectAll"]').click()
    const button = label => [...doc.querySelectorAll('button')].find(el => el.textContent === label)
    await vi.waitFor(() => expect(button('bulkReindex')?.disabled).toBe(true))
    expect(button('bulkDelete').disabled).toBe(false)
    for (const [name, read] of [['Page', 'viewSource'], ['Bound', 'openFolder']]) {
      doc.querySelector('[aria-label="' + name + '"]').closest('.kb-row')
        .dispatchEvent(new page.window.MouseEvent('contextmenu', {bubbles: true}))
      const labels = () => [...doc.querySelectorAll('button.kb-menuitem')].map(el => el.textContent)
      await vi.waitFor(() => expect(labels()).toContain(read))
      expect(labels()).toContain('delete')
      for (const key of ['reindexButton', 'reparseDocument', 'rechunkDocument', 'directoryRescan', 'refreshUrl', 'sourcePathEdit', 'directoryBind']) {
        expect(labels()).not.toContain(key)
      }
      doc.dispatchEvent(new page.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    }
  })

  it('binds Recall Test results to the current query and explains fallback', async () => {
    const result = {
      query: 'first', mode: 'lexical', hits: [{
        docId: 'doc42', chunkId: 'c2', processingRevision: 'rev1', baseId: 'kb1', text: 'first line',
        documentTitle: 'notes.txt', index: 1, score: 1,
        citationPath: '/knowledge/documents/doc42/raw?inline=1&chunk=c2&processingRevision=rev1',
      }], elapsedMs: 10, scoreKind: 'lexical_relevance',
      retrieval: { requestedMode: 'hybrid', effectiveMode: 'lexical', lexical: { succeeded: true },
        vector: { errorCode: 'embedding_unavailable' } },
    }
    let finish
    const idle = { attempted: false, succeeded: false, returnedCount: 0 }
    const empty = { ...result, hits: [], retrieval: { ...result.retrieval, lexical: idle, vector: idle } }
    const search = vi.fn().mockResolvedValueOnce(empty)
      .mockResolvedValueOnce({ ...empty, retrieval: { ...empty.retrieval, lexical: { ...idle, attempted: true, succeeded: true } } })
      .mockResolvedValueOnce({ ...result, rerank: { status: 'skipped', error: { code: 'busy', message: 'Queue busy' } } })
      .mockRejectedValueOnce(new Error('too long'))
      .mockImplementationOnce(() => new Promise(resolve => { finish = () => resolve(result) }))
    Object.assign(page.window.panelApi, { search, listDocuments: async () => [],
      stats: async () => ({ documentCount: 1, chunkCount: 1, charCount: 12 }), getIndexingStatus: async () => [] })
    doc.querySelector('.kb-card').click()
    const button = key => Array.from(doc.querySelectorAll('button')).find(b => b.textContent.includes(key))
    await vi.waitFor(() => expect(button('recallTest')).toBeTruthy())
    button('recallTest').click()
    const input = () => doc.querySelector('input[placeholder="searchPlaceholder"]')
    await vi.waitFor(() => expect(input()).toBeTruthy())
    expect(button('searchButton').textContent).toBe('searchButton')
    const historyToggle = () => doc.querySelector('button[aria-label="recallHistory"]')
    const edit = value => {
      Object.getOwnPropertyDescriptor(page.window.HTMLInputElement.prototype, 'value').set.call(input(), value)
      input().dispatchEvent(new page.window.Event('input', { bubbles: true }))
    }
    const submit = async value => {
      edit(value)
      await vi.waitFor(() => expect(button('searchButton')?.disabled).toBe(false))
      button('searchButton').click()
    }
    await submit('unconfigured')
    await vi.waitFor(() => expect(doc.body.textContent).toContain('recallNotRun'))
    expect(doc.body.textContent).not.toMatch(/recallScoreKind|recallTopScore|modeHybrid → modeLexical/)
    input().focus()
    await vi.waitFor(() => expect(button('recallHistoryClear')).toBeTruthy())
    expect(historyToggle().getAttribute('aria-expanded')).toBe('true')
    expect(historyToggle().textContent).toBe('')
    doc.body.dispatchEvent(new page.window.Event('pointerdown', { bubbles: true }))
    await vi.waitFor(() => expect(button('recallHistoryClear')).toBeFalsy())
    expect(historyToggle().getAttribute('aria-expanded')).toBe('false')
    input().blur()
    input().focus()
    await vi.waitFor(() => expect(button('recallHistoryClear')).toBeTruthy())
    await submit('missing')
    await vi.waitFor(() => expect(button('recallHistoryClear')).toBeFalsy())
    await vi.waitFor(() => expect(doc.body.textContent).toContain('modeHybrid → modeLexical'))
    expect(doc.body.textContent).not.toMatch(/recallNotRun|recallTopScore/)
    await submit('first')
    await vi.waitFor(() => expect(doc.body.textContent).toContain('recallRerankSkipped rerank_busy'))
    expect(doc.body.textContent).toContain('1 recallResultsSuffix')
    expect(doc.body.textContent).toContain('10 ms')
    expect(doc.body.textContent).toContain('modeHybrid → modeLexical')
    expect(doc.body.textContent).toContain('embedding_unavailable')
    const link = [...doc.links].find(anchor => anchor.textContent === 'notes.txt')
    expect(link.href).toBe(new URL(result.hits[0].citationPath, page.window.location.origin).href)
    const writeText = vi.fn(async () => {})
    Object.defineProperty(page.window.navigator, 'clipboard', { value: { writeText } })
    doc.querySelector('button[aria-label="recallCopy"]').click()
    expect(writeText).toHaveBeenCalledWith(expect.stringContaining(`[notes.txt](${link.href})`))
    expect(writeText).toHaveBeenCalledWith(expect.stringContaining('doc42 / c2 / rev1'))
    const copyButton = doc.querySelector('button[aria-label="recallCopy"]')
    await vi.waitFor(() => expect(copyButton.querySelector('svg')).toBeTruthy())
    writeText.mockRejectedValueOnce(new Error('clipboard denied'))
    copyButton.click()
    await vi.waitFor(() => expect(doc.body.textContent).toContain('recallCopyManually'))
    const manual = doc.querySelector('textarea[readonly]')
    expect(manual.value).toBe(writeText.mock.calls[0][0])
    manual.focus()
    expect(manual.selectionEnd - manual.selectionStart).toBe(manual.value.length)
    copyButton.click()
    await vi.waitFor(() => expect(doc.body.textContent).not.toContain('recallCopyManually'))
    await submit('x'.repeat(2001))
    await vi.waitFor(() => expect(doc.body.textContent).toContain('too long'))
    expect(doc.body.textContent).not.toContain('embedding_unavailable')
    await submit('slow')
    await vi.waitFor(() => expect(finish).toBeTruthy())
    edit('changed before the reply')
    finish()
    await vi.waitFor(() => expect(doc.body.textContent).toContain('recallEmptyTitle'))
    expect(doc.body.textContent).not.toContain('embedding_unavailable')
    const line = 'The observer costs $710 per day.'
    const text = 'Earlier proceedings.\n' + line + ' Next steps.'
    search.mockResolvedValueOnce({ ...result, query: 'observer costs', hits: [{ ...result.hits[0], text }] })
    await submit('observer costs')
    await vi.waitFor(() => expect(doc.body.textContent).toContain(line))
    expect(doc.body.textContent).not.toContain('Earlier proceedings.')
    const url = new URL([...doc.links].find(a => a.textContent === 'notes.txt').href)
    const offsets = url.searchParams.get('excerpt').split('-').map(Number)
    expect(text.slice(...offsets)).toBe(line)
    doc.querySelector('button[aria-label="recallExpand"]').click()
    await vi.waitFor(() => expect(doc.body.textContent).toContain('Earlier proceedings.'))
  })

  async function twoLibraries(api) {
    doc.querySelector('.kb-panel-header button[aria-label="close"]').click()
    await vi.waitFor(() => expect(doc.querySelector('.kb-panel-in')).toBeNull())
    const libraries = ['North', 'South'].map(name => ({id: name, name, documentCount: 0, charCount: 0, canUploadFiles: true}))
    Object.assign(page.window.panelApi, {
      listBases: async () => libraries.map(base => ({ ...base })),
      listDocuments: async id => [{ id: id + '-file', title: id + ' entry', baseId: id, sourceType: 'file', status: 'completed' }],
      stats: async () => ({}), getIndexingStatus: async () => [], ...api,
    })
    const button = key => [...doc.querySelectorAll('button')].find(b => b.textContent.trim() === key)
    const click = async find => { await vi.waitFor(() => expect(find()).toBeTruthy()); find().click() }
    const select = async name => {
      await click(() => [...doc.querySelectorAll('.kb-card')].find(row => row.textContent.includes(name)))
      await vi.waitFor(() => expect(doc.body.textContent).toContain(name + ' entry'))
    }
    doc.querySelector('.kb-sidebar-action').click()
    await select('North')
    return { libraries, select, button, click }
  }

  it('warns and refreshes after an unconfirmed bulk deletion without repeating it', async () => {
    const deleteDocuments = vi.fn().mockRejectedValue(page.window.unconfirmed())
    const listDocuments = vi.fn(async id => [{ id: id + '-file', title: id + ' entry', baseId: id, sourceType: 'file', status: 'completed' }])
    const { button, click } = await twoLibraries({
      listDocuments, deleteDocuments,
      getDeleteImpacts: async ids => ids.map(documentId => ({ documentId, revision: 'v1', requiresRecursive: false })),
    })
    await click(() => doc.querySelector('[aria-label="selectAll"]'))
    await click(() => button('bulkDelete'))
    const before = listDocuments.mock.calls.length
    await click(() => [...doc.querySelectorAll('button')].filter(el => el.textContent === 'bulkDelete')[1])
    await vi.waitFor(() => expect(doc.body.textContent).toContain('operationUnconfirmed'))
    expect(listDocuments.mock.calls.length).toBeGreaterThan(before)
    expect(deleteDocuments).toHaveBeenCalledOnce()
  })

  it('updates sidebar totals when deletion finishes in an inactive library', async () => {
    let release
    const { libraries, select, button, click } = await twoLibraries({
      getDeleteImpacts: async ids => ids.map(documentId => ({documentId, revision:'v1', requiresRecursive:false})),
      deleteDocuments: () => new Promise(resolve => { release = () => resolve({deleted:1}) }),
    })
    await click(() => doc.querySelector('[aria-label="selectAll"]'))
    await click(() => button('bulkDelete'))
    await click(() => [...doc.querySelectorAll('button')].filter(el => el.textContent === 'bulkDelete')[1])
    await vi.waitFor(() => expect(release).toBeTruthy())
    await select('South')
    libraries[0].documentCount = 7
    release()
    await vi.waitFor(() => expect(doc.querySelector('.kb-card').textContent).toContain('7docCount'))
    expect(doc.body.textContent).toContain('South entry')
  })

  it('dismisses the replacement dialog while the upload is still in flight', async () => {
    let finish
    const addFiles = vi.fn(async (_, files, mode) => {
      if (mode === 'detect') return { status: 'conflicts', conflicts: ['scan.pdf'] }
      await new Promise(resolve => { finish = resolve })
      return { status: 'added', accepted: files }
    })
    const { button, click } = await twoLibraries({ addFiles })
    const event = new page.window.Event('drop', { bubbles: true, cancelable: true })
    Object.defineProperty(event, 'dataTransfer', { value: { types: ['Files'], files: [new page.window.File(['scan'], 'scan.pdf')] } })
    button('addSource').dispatchEvent(event)
    await click(() => button('conflictReplaceAll'))
    await vi.waitFor(() => expect(finish).toBeTruthy())
    try {
      expect(!!doc.querySelector('[aria-label="conflictDialogTitle"]')).toBe(false)
      expect(addFiles).toHaveBeenCalledTimes(2)
    } finally { finish() }
  })

  it('queues overlapping file conflicts with their own destination', async () => {
    let release
    const addFiles = vi.fn(async (base, files, mode) => {
      if (mode !== 'detect') return { status: 'added', accepted: files }
      if (base === 'North') await new Promise(resolve => { release = resolve })
      return { status: 'conflicts', conflicts: [files[0].fileName] }
    })
    const { select, button, click } = await twoLibraries({ addFiles })
    const drop = name => {
      const event = new page.window.Event('drop', { bubbles: true, cancelable: true })
      Object.defineProperty(event, 'dataTransfer', { value: { types: ['Files'], files: [new page.window.File(['hi'], name)] } })
      button('addSource').dispatchEvent(event)
    }
    drop('one.txt')
    await vi.waitFor(() => expect(release).toBeTruthy())
    await select('South')
    drop('two.txt')
    const dialog = () => doc.querySelector('[aria-label="conflictDialogTitle"]')?.textContent
    await vi.waitFor(() => expect(dialog()).toMatch(/South.*two.txt/))
    release()
    await click(() => button('conflictReplaceAll'))
    await vi.waitFor(() => expect(dialog()).toMatch(/North.*one.txt/))
    await click(() => button('cancel'))
    await vi.waitFor(() => expect(dialog()).toBeUndefined())
    expect(addFiles.mock.calls.map(([id,,mode]) => [id,mode])).toEqual([['North','detect'], ['South','detect'], ['South','replace']])
  })

  it.each(['newBase', 'tabUrl'])('preserves navigation and the next dialog after pending %s', async action => {
    let release
    const wait = () => new Promise(resolve => { release = () => resolve({ id: 'Created' }) })
    const { libraries, select, button, click } = await twoLibraries({ addUrlDocument: wait, createBase: wait })
    const field = () => doc.querySelector('[role="dialog"] [role="dialog"] input')
    const fill = async value => {
      await vi.waitFor(() => expect(field()).toBeTruthy())
      Object.getOwnPropertyDescriptor(page.window.HTMLInputElement.prototype, 'value').set.call(field(), value)
      field().dispatchEvent(new page.window.Event('input', {bubbles:true}))
    }
    if (action === 'tabUrl') await click(() => button('addSource'))
    await click(() => button(action))
    await fill(action === 'tabUrl' ? 'https://example.org/' : 'Created')
    await click(() => doc.querySelector('[role="dialog"] [role="dialog"] button.kb-primary:enabled'))
    await vi.waitFor(() => expect(release).toBeTruthy())
    if (action === 'newBase') escape()
    await select('South')
    await click(() => doc.querySelectorAll('.kb-card .kb-iconbtn')[1])
    await click(() => button('rename'))
    await fill('New draft')
    libraries[0].documentCount = 9
    release()
    await vi.waitFor(() => expect(doc.querySelector('.kb-card').textContent).toContain('9docCount'))
    expect(field()?.value).toBe('New draft')
    expect(doc.body.textContent).toContain('South entry')
  })

  it.each(['creation', 'upload'])('preserves the newer selection while first-drop %s is pending', async stage => {
    const a = { id: 'a', name: 'First drop', documentCount: 0, charCount: 0 }
    const b = { id: 'b', name: 'Handbook', documentCount: 1, charCount: 10 }
    let release
    const hold = () => new Promise(resolve => { release = resolve })
    const listDocuments = vi.fn(async id => id === 'b'
      ? [{ id: 'd', baseId: id, title: 'Current entry', sourceType: 'file', status: 'completed' }]
      : [])
    const addFiles = vi.fn(async (id, files, strategy) => {
      if (strategy === 'detect') return { status: 'clean' }
      if (stage === 'upload') await hold()
      return { status: 'added', accepted: files }
    })
    Object.assign(page.window.panelApi, {
      listBases: async () => [a,b], createBase: async () => { if (stage === 'creation') await hold(); return a },
      listDocuments, addFiles, stats: async () => ({}), getIndexingStatus: async () => [],
    })
    const drop = new page.window.Event('drop', { bubbles: true, cancelable: true })
    Object.defineProperty(drop, 'dataTransfer', { value: { types: ['Files'], files: [new page.window.File(['hi'], 'first.txt')] } })
    Array.from(doc.querySelectorAll('button')).find(b => b.textContent === 'tabFile').dispatchEvent(drop)
    await vi.waitFor(() => expect(release).toBeTruthy())
    Array.from(doc.querySelectorAll('.kb-card')).find(row => row.textContent.includes('Handbook')).click()
    await vi.waitFor(() => expect(doc.body.textContent).toContain('Current entry'))
    release()
    await vi.waitFor(() => expect(doc.body.textContent).toContain('1 uploadAccepted'))
    expect(doc.body.textContent).toContain('Current entry')
    expect(listDocuments.mock.calls.at(-1)[0]).toBe('b')
    expect(addFiles.mock.calls.at(-1)[0]).toBe('a')
  })

  it('forgets a deleted default before a delayed refresh and handles the next drop as a new base', async () => {
    doc.querySelector('.kb-panel-header button[aria-label="close"]').click()
    await vi.waitFor(() => expect(doc.querySelector('.kb-panel-in')).toBeNull())
    const base = { id: 'old', name: 'Old', isDefault: true, documentCount: 0, charCount: 0 }
    const fresh = { ...base, id: 'fresh', name: 'New' }
    let release
    const listBases = vi.fn().mockResolvedValueOnce([base])
      .mockImplementationOnce(() => new Promise(resolve => { release = () => resolve([]) }))
      .mockResolvedValue([fresh])
    const listDocuments = vi.fn(async () => [])
    const createBase = vi.fn(async () => fresh)
    const addFiles = vi.fn(async (_, files, strategy) => strategy === 'detect'
      ? { status: 'clean' } : { status: 'added', accepted: files })
    Object.assign(page.window.panelApi, {
      listBases, listDocuments, createBase, addFiles, stats: async () => ({}),
      deleteBase: async () => {}, getIndexingStatus: async () => [],
    })
    const button = key => [...doc.querySelectorAll('button')].find(el => el.textContent.trim() === key)
    const click = async find => { await vi.waitFor(() => expect(find()).toBeTruthy()); find().click() }
    doc.querySelector('.kb-sidebar-action').click()
    await vi.waitFor(() => expect(listDocuments).toHaveBeenCalledWith('old'))
    await click(() => doc.querySelector('.kb-card .kb-iconbtn'))
    await click(() => button('delete'))
    await vi.waitFor(() => expect(doc.body.textContent).toContain('confirmDeleteBase'))
    // Initial loading can still disable confirmation after the menu closes.
    await click(() => doc.querySelector('[role="dialog"] .kb-danger-primary:not(:disabled)'))
    await vi.waitFor(() => expect(release).toBeTruthy())
    expect(doc.querySelector('.kb-card')).toBeNull()
    release()
    await vi.waitFor(() => expect(button('tabFile')?.disabled).toBe(false))
    const drop = new page.window.Event('drop', { bubbles: true, cancelable: true })
    Object.defineProperty(drop, 'dataTransfer', { value: { types: ['Files'], files: [new page.window.File(['hi'], 'first.txt')] } })
    button('tabFile').dispatchEvent(drop)
    await vi.waitFor(() => expect(addFiles).toHaveBeenCalled())
    expect(createBase).toHaveBeenCalledOnce()
    expect(addFiles.mock.calls.every(([id]) => id === 'fresh')).toBe(true)
    expect(listDocuments.mock.calls.filter(([id]) => id === 'old')).toHaveLength(1)
  })

  it('blocks the picker and first drop when the empty library reports a pause', async () => {
    const createBase = vi.fn()
    page.window.fetch = async () => ({ ok: true, status: 200, json: async () => ({ ok: true, value: { paused: true } }) })
    Object.assign(page.window.panelApi, { createBase })
    await vi.waitFor(() => expect(doc.querySelector('input[type="file"]')?.disabled).toBe(true), { timeout: 3200 })
    const button = Array.from(doc.querySelectorAll('button')).find(b => b.textContent === 'tabFile')
    expect(button.disabled).toBe(true)
    const enter = new page.window.Event('dragenter', { bubbles: true, cancelable: true })
    Object.defineProperty(enter, 'dataTransfer', {value: {types: ['Files']}})
    button.dispatchEvent(enter)
    await new Promise(resolve => setTimeout(resolve, 20))
    expect(doc.querySelector('main [style*="dashed"][style*="outline"]')).toBeNull()
    const drop = new page.window.Event('drop', { bubbles: true, cancelable: true })
    Object.defineProperty(drop, 'dataTransfer', {value: {types: ['Files'], files: [new page.window.File(['hi'], 'first.txt')]}})
    button.dispatchEvent(drop)
    expect(drop.defaultPrevented).toBe(true)
    expect(createBase).not.toHaveBeenCalled()
  })

  it.each(['folder', 'file'])('stops before a second sibling when %s creation cannot be confirmed', async stage => {
    const createDirectory = vi.fn().mockResolvedValue({ id: 'folder' })
    if (stage === 'folder') createDirectory.mockRejectedValue(new Error('Cannot confirm creation'))
    const addFileDocument = vi.fn().mockRejectedValue(page.window.unconfirmed())
    Object.assign(page.window.panelApi, { createDirectory, addFileDocument,
      listDocuments: async () => [], stats: async () => ({}), getIndexingStatus: async () => [] })
    doc.querySelector('.kb-card').click()
    const input = () => doc.querySelector('input[webkitdirectory]')
    await vi.waitFor(() => expect(input()).toBeTruthy())
    const files = ['a.txt', 'b.txt'].map(name => {
      const file = new page.window.File([name], name)
      Object.defineProperty(file, 'webkitRelativePath', { value: 'root/' + name })
      return file
    })
    Object.defineProperty(input(), 'files', { value: files })
    input().dispatchEvent(new page.window.Event('change', { bubbles: true }))
    await vi.waitFor(() => expect(doc.body.textContent).toContain(stage === 'folder' ? '2 folderUnconfirmed' : 'Check root/a.txt, unsent 1'))
    expect(createDirectory).toHaveBeenCalledTimes(1)
    expect(addFileDocument).toHaveBeenCalledTimes(stage === 'folder' ? 0 : 1)
    expect(doc.body.textContent).not.toContain('importFailed')
    expect(doc.body.textContent).not.toContain('continueFolder')
  })

  it.each(['added', 'partial'])('reports %s before an unrelated list refresh fails', async status => {
    let uploaded = false
    Object.assign(page.window.panelApi, {
      listDocuments: async () => [], getIndexingStatus: async () => [],
      stats: async () => { if (uploaded) throw new Error('offline'); return {} },
      addFiles: async (_, files, strategy) => {
        if (strategy === 'detect') return { status: 'clean' }
        uploaded = true
        return { status, accepted: status === 'added' ? files : files.slice(0, 1), uncertainFile: 'b.txt' }
      },
    })
    doc.querySelector('.kb-card').click()
    const input = () => doc.querySelector('input[type="file"]:not([webkitdirectory])')
    await vi.waitFor(() => expect(input()).toBeTruthy())
    Object.defineProperty(input(), 'files', { value: ['a.txt', 'b.txt'].map(name => new page.window.File([name], name)) })
    input().dispatchEvent(new page.window.Event('change', { bubbles: true }))
    await vi.waitFor(() => expect(doc.body.textContent).toContain('folderRefreshFailed'))
    expect(doc.body.textContent).toContain(status === 'added' ? '2 uploadAccepted' : '1/2 uploadAccepted')
    if (status === 'partial') expect(doc.body.textContent).toContain('1 uploadUnconfirmed b.txt')
  })

  it('stops a folder on a processing pause and reports all unsubmitted files', async () => {
    const addFileDocument = vi.fn(async () => ({ skipped: true }))
      .mockResolvedValueOnce({ id: 'one' })
      .mockRejectedValueOnce(Object.assign(new Error('paused'), { code: 'processing_paused' }))
    const createDirectory = vi.fn(async () => ({id: 'folder'}))
    Object.assign(page.window.panelApi, {
      listDocuments: async () => [{id: 'parent', title: 'Parent', sourceType: 'directory', baseId: 'b', status: 'completed'}],
      stats: async () => ({}), getIndexingStatus: async () => [], createDirectory, addFileDocument,
    })
    doc.querySelector('.kb-card').click()
    await vi.waitFor(() => expect(doc.querySelector('[aria-label="Parent"]')).toBeTruthy())
    doc.querySelector('[aria-label="Parent"]').closest('.kb-row').click()
    await vi.waitFor(() => expect(doc.body.textContent).toContain('backToParent'))
    const input = () => doc.querySelector('input[webkitdirectory]')
    await vi.waitFor(() => expect(input()).toBeTruthy())
    const files = ['one.md', 'two.md', 'three.md'].map(name => {
      const file = new page.window.File(['body'], name)
      Object.defineProperty(file, 'webkitRelativePath', {value: 'folder/' + name})
      return file
    })
    Object.defineProperty(input(), 'files', {value: files})
    input().dispatchEvent(new page.window.Event('change', {bubbles: true}))
    await vi.waitFor(() => expect(doc.body.textContent).toContain('2 folderPaused'))
    expect(createDirectory).toHaveBeenCalledWith('b', 'folder', 'parent')
    expect(addFileDocument).toHaveBeenCalledTimes(2)
    page.window.panelApi.stats = async () => { throw new Error('failed reload') }
    Array.from(doc.querySelectorAll('button')).find(button => button.textContent === 'continueFolder').click()
    await vi.waitFor(() => expect(doc.body.textContent).toContain('2 existingFilesKept'))
    await vi.waitFor(() => expect(doc.body.textContent).toContain('folderRefreshFailed'))
    expect(doc.body.textContent).not.toContain('skippedFiles')
    expect(createDirectory).toHaveBeenCalledTimes(1)
    expect(addFileDocument.mock.calls.map(args => [args[1], args[5]])).toEqual([
      ['one.md', 'folder'], ['two.md', 'folder'], ['two.md', 'folder'], ['three.md', 'folder'],
    ])
  })

  it('shows the number of conflicting names in a mixed selection', async () => {
    Object.assign(page.window.panelApi, {
      listDocuments: async () => [], stats: async () => ({}), getIndexingStatus: async () => [],
      addFiles: async () => ({status: 'conflicts', conflicts: ['a.pdf']}),
    })
    doc.querySelector('.kb-card').click()
    const input = () => doc.querySelector('input[type="file"]:not([webkitdirectory])')
    await vi.waitFor(() => expect(input()).toBeTruthy())
    const files = ['a.pdf', 'a.pdf', 'b.pdf'].map(name => new page.window.File(['text'], name))
    Object.defineProperty(input(), 'files', {value: files})
    input().dispatchEvent(new page.window.Event('change', {bubbles: true}))
    await vi.waitFor(() => expect(doc.body.textContent).toContain('conflict count 1'))
  })

  it('does not let an old scheduled refresh undo a completed upload', async () => {
    const timers = vi.spyOn(page.window, 'setInterval')
    const root = { id: 'dir', title: 'Manuals', sourceType: 'directory', baseId: 'b', status: 'completed', syncIntervalMinutes: 5 }
    let docs = [root], finishOld
    const listBases = vi.fn().mockImplementationOnce(() => new Promise(resolve => {
      finishOld = () => resolve([{ id: 'b', name: 'Stale selection', documentCount: 1, charCount: 0 }])
    })).mockResolvedValue([{ id: 'b', name: 'After upload', documentCount: 2, charCount: 1 }])
    Object.assign(page.window.panelApi, {
      listBases, listDocuments: async () => docs, stats: async () => ({}), getIndexingStatus: async () => [],
      addFiles: async (_, files, strategy) => {
        if (strategy === 'detect') return { status: 'clean' }
        docs = [root, { ...root, id: 'new', title: 'New upload', sourceType: 'file' }]
        return { status: 'added', accepted: files }
      },
    })
    doc.querySelector('.kb-card').click()
    const poll = () => timers.mock.calls.find(([, delay]) => delay === 15_000)?.[0]
    await vi.waitFor(() => expect(poll()).toBeTruthy())
    poll()()
    await vi.waitFor(() => expect(finishOld).toBeTruthy())
    const input = doc.querySelector('input[type="file"]:not([webkitdirectory])')
    Object.defineProperty(input, 'files', { value: [new page.window.File(['new'], 'new.txt')] })
    input.dispatchEvent(new page.window.Event('change', { bubbles: true }))
    await vi.waitFor(() => expect(doc.body.textContent).toContain('After upload'))
    finishOld()
    await new Promise(resolve => page.window.requestAnimationFrame(resolve))
    expect(doc.body.textContent).not.toContain('Stale selection')
    expect(doc.body.textContent).toContain('New upload')
  })

  it('detects all conflicts together and bounds each encoded upload without reordering', async () => {
    const calls = []
    Object.assign(page.window.panelApi, {
      listDocuments: async () => [], stats: async () => ({}), getIndexingStatus: async () => [],
      addFiles: async (baseId, files, strategy) => {
        calls.push([baseId, strategy, files.map(file => file.fileName)])
        if (strategy === 'detect') return {status: 'clean'}
        expect(files.every(file => file.contentBase64)).toBe(true)
        return {status: 'added', accepted: files}
      },
    })
    doc.querySelector('.kb-card').click()
    const input = () => doc.querySelector('input[type="file"]:not([webkitdirectory])')
    await vi.waitFor(() => expect(input()).toBeTruthy())
    const files = ['first.pdf', 'second.pdf', 'last.pdf'].map(name => {
      const file = new page.window.File(['dummy'], name, {type: 'application/pdf'})
      // Exercise the real FileReader and batch logic without allocating 144 MiB.
      Object.defineProperty(file, 'size', {value: 48 * 1024 * 1024})
      return file
    })
    Object.defineProperty(input(), 'files', {value: files})
    input().dispatchEvent(new page.window.Event('change', {bubbles: true}))
    await vi.waitFor(() => expect(calls).toEqual([
      ['b', 'detect', ['first.pdf', 'second.pdf', 'last.pdf']],
      ['b', 'rename', ['first.pdf']], ['b', 'rename', ['second.pdf']], ['b', 'rename', ['last.pdf']],
    ]))
  })

  it.each(['failed', 'completed', 'missing'])('reconciles a short upload on the first idle poll (%s)', async outcome => {
    const row = { id: 'doc', baseId: 'b', sourceType: 'file', title: 'Queued file', createdAt: 1, chunkCount: 0 }
    const listDocuments = vi.fn(async () => outcome === 'missing' ? [] : [{ ...row, title: 'Settled file', status: outcome }])
      .mockResolvedValueOnce([{ ...row, status: 'processing', indexingPhase: 'parsing' }])
    const getIndexingStatus = vi.fn(async () => outcome === 'missing' ? [] :
      [{ baseId: 'b', docId: 'doc', phase: 'parsing', progress: 0, status: outcome }])
    Object.assign(page.window.panelApi, { listDocuments, stats: async () => ({}), getIndexingStatus })
    doc.querySelector('.kb-card').click()
    await vi.waitFor(() => expect(listDocuments.mock.calls.length).toBeGreaterThan(1))
    await vi.waitFor(() => expect(doc.body.textContent).not.toContain('Queued file'))
    if (outcome !== 'missing') expect(doc.body.textContent).toContain('Settled file')
    expect(doc.body.textContent).not.toContain('statusParsing')
  })

  it('shows personal quota notices without loading the administrator dashboard for a reader', async () => {
    doc.querySelector('.kb-panel-header button[aria-label="close"]').click()
    await vi.waitFor(() => expect(doc.querySelector('.kb-panel-in')).toBeNull())
    const markNotificationRead = vi.fn(async () => ({ read: true }))
    const usage = vi.fn(), authEvents = vi.fn()
    Object.assign(page.window.panelApi, {
      authStatus: async () => ({ mode: 'ad', signedIn: true, canConfigure: false, user: { id: 'reader', permissions: ['read'] } }),
      notifications: async () => [{ id: '1', at: 1, title: 'Upload stopped', body: 'small.pdf exceeded the quota', read: false }],
      markNotificationRead, usage, authEvents,
    })
    doc.querySelector('.kb-sidebar-action').click()
    const button = text => [...doc.querySelectorAll('button')].find(node => node.textContent.includes(text))
    await vi.waitFor(() => expect(button('personalNotices (1)')).toBeTruthy())
    button('personalNotices').click()
    await vi.waitFor(() => expect(button('small.pdf')?.disabled).toBe(false))
    button('small.pdf').click()
    await vi.waitFor(() => expect(markNotificationRead).toHaveBeenCalledWith('1'))
    expect(usage).not.toHaveBeenCalled()
    expect(authEvents).not.toHaveBeenCalled()
  })

  it('blocks overlapping scope changes until the saved selection arrives', async () => {
    let finish
    const save = vi.fn(() => new Promise(resolve => { finish = resolve }))
    page.window.panelApi.setKnowledgeToggle = save
    const button = text => [...doc.querySelectorAll('button')].find(b => b.textContent.includes(text))
    await vi.waitFor(() => expect(button('kbAll')).toBeTruthy())
    button('kbAll').click()
    const scope = () => doc.querySelector('[data-kb-popup] input')
    await vi.waitFor(() => expect(scope()).toBeTruthy())
    scope().click()
    await vi.waitFor(() => expect(button('kbInvocation kbOn').disabled).toBe(true))
    button('kbInvocation kbOn').click()
    expect(save).toHaveBeenCalledTimes(1)
    expect(save).toHaveBeenCalledWith({ enabledBaseIds: null })
    finish({ enabled: true, enabledBaseIds: null, hasSelection: true })
    await vi.waitFor(() => expect(button('kbInvocation kbOn').disabled).toBe(false))
    expect(button('kbNone').getAttribute('aria-expanded')).toBe('true')
    expect(scope().checked).toBe(false)
  })

  it('keeps an unavailable selection when switching invocation off and back on', async () => {
    const save = vi.fn(async patch => ({ hasSelection: true, enabledBaseIds: [], ...patch }))
    page.window.panelApi.setKnowledgeToggle = save
    const power = key => [...doc.querySelectorAll('button')].find(button => button.textContent.includes('kbInvocation ' + key))
    await vi.waitFor(() => expect(power('kbOn')).toBeTruthy())
    const scope = [...doc.querySelectorAll('button')].find(button => button.textContent.includes('kbAll'))
    scope.click()
    await vi.waitFor(() => expect(doc.querySelector('[data-kb-popup] input')).toBeTruthy())
    power('kbOn').click()
    await vi.waitFor(() => expect(power('kbOff')).toBeTruthy())
    expect(doc.querySelector('[data-kb-popup] input')).toBeNull()
    power('kbOff').click()
    await vi.waitFor(() => expect(doc.body.textContent).toContain('kbNoVisibleSelection'))
    expect(save.mock.calls).toEqual([[{ enabled: false }], [{ enabled: true }]])
    expect(doc.body.textContent).not.toContain('kbAll ▾')
  })

  it('edits only one visible pin when the saved selection also contains a hidden base', async () => {
    const save = vi.fn(async patch => ({ hasSelection: true, enabledBaseIds: patch.selected === false ? [] : ['b'], enabled: true }))
    page.window.panelApi.setKnowledgeToggle = save
    const button = text => [...doc.querySelectorAll('button')].find(b => b.textContent.includes(text))
    await vi.waitFor(() => expect(button('kbInvocation kbOn')).toBeTruthy())
    button('kbInvocation kbOn').click()
    await vi.waitFor(() => expect(button('1 selected')).toBeTruthy())
    button('1 selected').click()
    const base = () => [...doc.querySelectorAll('[data-kb-popup] label')].find(label => label.textContent === 'Handbook')
    await vi.waitFor(() => expect(base()).toBeTruthy())
    base().querySelector('input').click()
    await vi.waitFor(() => expect(save).toHaveBeenLastCalledWith({ baseId: 'b', selected: false }))
    await vi.waitFor(() => expect(button('kbNoVisibleSelection')).toBeTruthy())
  })

  it('keeps invocation on while moving between none, a pinned base and all', async () => {
    const save = vi.fn(async patch => {
      const ids = patch.selected === false ? null : patch.enabledBaseIds
      return { enabled: true, enabledBaseIds: ids, hasSelection: ids?.length !== 0 }
    })
    page.window.panelApi.setKnowledgeToggle = save
    const button = text => [...doc.querySelectorAll('button')].find(node => node.textContent.includes(text))
    button('kbAll').click()
    await vi.waitFor(() => expect(doc.querySelectorAll('[data-kb-popup] input')).toHaveLength(2))
    const [all, base] = doc.querySelectorAll('[data-kb-popup] input')
    base.click()
    await vi.waitFor(() => expect(button('kbNone')).toBeTruthy())
    expect([all.checked, base.checked]).toEqual([false, false])
    base.click()
    await vi.waitFor(() => expect(button('1 selected')).toBeTruthy())
    expect([all.checked, base.checked]).toEqual([true, true])
    base.click()
    await vi.waitFor(() => expect(button('kbNone')).toBeTruthy())
    all.click()
    await vi.waitFor(() => expect(button('kbAll')).toBeTruthy())
    expect(button('kbInvocation kbOn').getAttribute('aria-pressed')).toBe('true')
    expect([all.checked, base.checked]).toEqual([true, true])
    expect(save.mock.calls).toEqual([
      [{ enabledBaseIds: null }], [{ enabledBaseIds: ['b'] }],
      [{ baseId: 'b', selected: false }], [{ enabledBaseIds: [] }],
    ])
  })

  it('restores the mixed scope after a failed save and only writes on checkbox changes', async () => {
    doc.querySelector('.kb-panel-header button[aria-label="close"]').click()
    await vi.waitFor(() => expect(doc.querySelector('.kb-panel-in')).toBeNull())
    const save = vi.fn().mockRejectedValueOnce(new Error('Scope not saved'))
      .mockResolvedValueOnce({ enabled: true, enabledBaseIds: [], hasSelection: false })
    Object.assign(page.window.panelApi, {
      listBases: async () => ['a', 'b'].map(id => ({ id, name: id, documentCount: 0, charCount: 0 })),
      getKnowledgeToggle: async () => ({ enabled: true, enabledBaseIds: ['b'], hasSelection: true }),
      setKnowledgeToggle: save,
    })
    doc.querySelector('.kb-sidebar-action').click()
    const button = text => [...doc.querySelectorAll('button')].find(node => node.textContent.includes(text))
    await vi.waitFor(() => expect(button('1 selected')).toBeTruthy())
    const all = () => doc.querySelector('[data-kb-popup] input')
    button('1 selected').click()
    await vi.waitFor(() => expect(all()?.indeterminate).toBe(true))
    escape()
    await vi.waitFor(() => expect(all()).toBeNull())
    button('1 selected').click()
    await vi.waitFor(() => expect(all()?.indeterminate).toBe(true))
    expect(save).not.toHaveBeenCalled()
    all().click()
    await vi.waitFor(() => expect(doc.body.textContent).toContain('Scope not saved'))
    expect(all().indeterminate).toBe(true)
    all().click()
    await vi.waitFor(() => expect(button('kbAll')).toBeTruthy())
    expect(all().indeterminate).toBe(false)
    expect(all().checked).toBe(true)
    expect(save.mock.calls).toEqual([[{ enabledBaseIds: [] }], [{ enabledBaseIds: [] }]])
  })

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

  async function startBaseExport(save, cancelBaseExport) {
    Object.assign(page.window.panelApi, { exportBase: save, cancelBaseExport, estimateBaseExport: async () => ({ bytes: 1000000000, external: 1 }) })
    doc.querySelector('.kb-card .kb-iconbtn').click()
    const menu = () => [...doc.querySelectorAll('.kb-menuitem')].find(node => node.textContent === 'exportBase')
    await vi.waitFor(() => expect(menu()).toBeTruthy())
    menu().click()
    const dialog = () => doc.querySelector('[role="dialog"][aria-label*="exportBase"]')
    await vi.waitFor(() => expect(dialog()?.textContent).toContain('exportSize'))
    expect(dialog().textContent).toContain('1 GB')
    const input = dialog().querySelector('input')
    Object.getOwnPropertyDescriptor(page.window.HTMLInputElement.prototype, 'value').set.call(input, '/archives')
    input.dispatchEvent(new page.window.Event('input', { bubbles: true }))
    const button = () => dialog().querySelector('.kb-primary')
    await vi.waitFor(() => expect(button().disabled).toBe(false))
    button().click()
    return dialog
  }

  it('exports from a base menu to the chosen indexing server folder and displays the receipt', async () => {
    const save = vi.fn(async () => ({ path: '/archives/example.tar.7z', bytes: 500, documents: 2, external: 1 }))
    const dialog = await startBaseExport(save)
    await vi.waitFor(() => expect(dialog()?.textContent).toContain('/archives/example.tar.7z'))
    expect(save).toHaveBeenCalledWith('b', '/archives', expect.stringMatching(/^[a-f0-9]{32}$/))
    expect(dialog().textContent).toContain('exportExternal')
  })

  it('allows a disconnected base export to be followed without starting a second archive', async () => {
    const save = vi.fn(async () => { throw page.window.unconfirmed('operation-00000001') })
    const follow = vi.fn(async () => ({ path: '/archive/result.tar.7z', bytes: 501, cleanupPending: true }))
    page.window.panelApi.followBaseExport = follow
    const dialog = await startBaseExport(save)
    await vi.waitFor(() => expect(dialog()?.textContent).toContain('exportReconnect'))
    expect(dialog().textContent).toContain(save.mock.calls[0][2])
    expect(dialog().textContent).toContain('operation-00000001')
    dialog().querySelector('.kb-primary').click()
    await vi.waitFor(() => expect(dialog()?.textContent).toContain('/archive/result.tar.7z'))
    expect(dialog().textContent).toContain('exportCleanup')
    expect(save).toHaveBeenCalledOnce()
    expect(follow).toHaveBeenCalledWith('operation-00000001')
  })

  it('distinguishes base export cancellation from a late request while publishing', async () => {
    let finish, fail
    const save = vi.fn(() => new Promise((resolve, reject) => { finish = resolve; fail = reject }))
    const cancel = vi.fn().mockResolvedValueOnce({ cancelled: true }).mockResolvedValueOnce({ cancelled: false })
    const dialog = await startBaseExport(save, cancel)
    const button = () => [...dialog().querySelectorAll('button')].find(node => node.textContent === 'cancel')
    await vi.waitFor(() => expect(button()?.disabled).toBe(false))
    button().click()
    await vi.waitFor(() => expect(button()?.disabled).toBe(true))
    expect(cancel).toHaveBeenCalledWith('b', save.mock.calls[0][2])
    fail(Object.assign(new Error('cancel'), { code: 'export_cancelled' }))
    await vi.waitFor(() => expect(dialog().textContent).toContain('exportCancelled'))
    expect(dialog().querySelector('[role="alert"]')).toBeNull()
    dialog().querySelector('.kb-primary').click()
    await vi.waitFor(() => expect(button()?.disabled).toBe(false))
    button().click()
    await vi.waitFor(() => expect(dialog().textContent).toContain('exportFinishing'))
    expect(button().disabled).toBe(true)
    finish({ path: '/archives/final.tar.7z', bytes: 1024, documents: 1 })
    await vi.waitFor(() => expect(dialog().textContent).toContain('/archives/final.tar.7z'))
    expect(dialog().textContent).not.toContain('exportCancelled')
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

  it.each(['signIn', 'panelNeedsRead', 'failed'])('closes the %s panel with Escape', async label => {
    escape()
    await vi.waitFor(() => expect(doc.querySelector('.kb-panel-in')).toBeNull())
    page.window.panelApi.authStatus = async () => {
      if (label === 'failed') throw new Error(label)
      return { mode: 'ad', signedIn: label === 'panelNeedsRead', user: { permissions: [] } }
    }
    doc.querySelector('.kb-sidebar-action').click()
    await vi.waitFor(() => expect(doc.body.textContent).toContain(label))
    expect(escape().defaultPrevented).toBe(true)
    await vi.waitFor(() => expect(doc.querySelector('.kb-panel-in')).toBeNull())
  })

  it.each([true, false])('keeps group actions reachable with an empty base list or a long menu (empty %s)', async empty => {
    escape()
    await vi.waitFor(() => expect(doc.querySelector('.kb-panel-in')).toBeNull())
    page.window.panelApi.listGroups = async () => Array.from({ length: 30 }, (_, i) => 'Team ' + i)
    if (empty) page.window.panelApi.listBases = async () => []
    doc.querySelector('.kb-sidebar-action').click()
    await vi.waitFor(() => expect(doc.body.textContent).toContain('Team 29'))
    const button = label => [...doc.querySelectorAll('button.kb-menuitem')].find(el => el.textContent.includes(label))
    doc.querySelector(empty ? 'aside .kb-iconbtn' : '.kb-card .kb-iconbtn').click()
    await vi.waitFor(() => expect(button('rename')).toBeTruthy())
    if (empty) {
      expect(button('delete')).toBeTruthy()
      return
    }
    button('moveToGroup').click()
    await vi.waitFor(() => expect(button('Team 29')).toBeTruthy())
    const submenu = button('Team 29').parentElement.parentElement
    expect(submenu.style.overflowY).toBe('auto')
    submenu.dispatchEvent(new page.window.Event('scroll'))
    await new Promise(resolve => setTimeout(resolve, 10))
    expect(button('Team 29')).toBeTruthy()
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
