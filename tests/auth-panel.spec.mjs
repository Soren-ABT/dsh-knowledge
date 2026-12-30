import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'

const host = createRequire(new URL('../../dsh/package.json', import.meta.url))
const { JSDOM } = host('jsdom')
let bundleCode
let page

beforeAll(async () => {
  const result = await build({
    stdin: {
      loader: 'tsx',
      resolveDir: fileURLToPath(new URL('../', import.meta.url)),
      contents: `
        import { createRoot } from 'react-dom/client'
        import { flushSync } from 'react-dom'
        import { KnowledgePanel } from './src/ui/client/KnowledgeSection'
        import { LocalModelsSection } from './src/ui/client/LocalModelsSection'
        import { MineruDeploymentSection } from './src/ui/client/MineruDeploymentSection'
        import { createKnowledgePanelStore } from './src/ui/client/panel-store'
        import { sessionChanged } from './src/ui/client/session-events'
        window.mountPanel = (api) => {
          const store = createKnowledgePanelStore()
          store.toggle()
          const root = createRoot(document.getElementById('root'))
          flushSync(() => root.render(<KnowledgePanel store={store} api={api} t={key => key} />))
          window.unmount = () => root.unmount()
          window.triggerSessionClear = () => sessionChanged('clear')
        }
        window.mountLocalModels = (api) => {
          const root = createRoot(document.getElementById('root'))
          flushSync(() => root.render(<LocalModelsSection api={api} t={key => key} close={() => {}} />))
          window.unmount = () => root.unmount()
          window.triggerSessionClear = () => sessionChanged('clear')
        }
        window.mountMineru = (api) => {
          const root = createRoot(document.getElementById('root'))
          flushSync(() => root.render(<MineruDeploymentSection api={api} t={key => key} />))
          window.unmount = () => root.unmount()
          window.triggerSessionClear = () => sessionChanged('clear')
        }
      `,
    },
    nodePaths: [fileURLToPath(new URL('../../dsh/packages/client/ui-react/node_modules/', import.meta.url))],
    bundle: true,
    write: false,
    jsx: 'automatic',
    platform: 'browser',
    define: { 'process.env.NODE_ENV': '"production"' },
  })
  bundleCode = result.outputFiles[0].text
})

afterEach(() => {
  page?.window.unmount?.()
  page?.window.close()
  page = undefined
})

function boot(api) {
  page = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
    runScripts: 'outside-only',
    url: 'http://localhost/',
    pretendToBeVisual: true,
  })
  page.window.eval(bundleCode)
  page.window.mountPanel(api)
  return page.window.document
}

function setInputValue(win, input, value) {
  const setter = Object.getOwnPropertyDescriptor(win.HTMLInputElement.prototype, 'value').set
  setter.call(input, value)
  input.dispatchEvent(new win.Event('input', { bubbles: true }))
}

describe('KnowledgePanel auth gate and read-only UX', () => {
  it('renders SignInScreen when unauthenticated and avoids authenticated workspace calls', async () => {
    const listBases = vi.fn(async () => [])
    const getConfig = vi.fn(async () => ({}))
    const login = vi.fn(async () => ({
      mode: 'ad',
      signedIn: true,
      canConfigure: false,
      bootstrap: false,
      user: { id: 'alice', name: 'alice', kind: 'ad', groups: ['KB-Readers'], permissions: ['read'] },
    }))
    const api = {
      authStatus: vi.fn(async () => ({ mode: 'ad', signedIn: false, canConfigure: false, bootstrap: false })),
      login,
      logout: vi.fn(async () => ({ signedOut: true })),
      listBases,
      getConfig,
      listGroups: vi.fn(async () => []),
      getKnowledgeToggle: vi.fn(async () => ({ enabled: true, enabledBaseIds: null })),
    }
    const doc = boot(api)

    await vi.waitFor(() => expect(doc.querySelector('[role="dialog"][aria-label="signIn"]')).toBeTruthy())
    expect(doc.querySelector('input[autocomplete="username"]')).toBeTruthy()
    expect(doc.querySelector('input[type="password"]')).toBeTruthy()
    expect(listBases).not.toHaveBeenCalled()
    expect(getConfig).not.toHaveBeenCalled()

    setInputValue(page.window, doc.querySelector('input[autocomplete="username"]'), 'alice')
    setInputValue(page.window, doc.querySelector('input[type="password"]'), 'secret-pass')
    doc.querySelector('form').dispatchEvent(new page.window.Event('submit', { bubbles: true, cancelable: true }))

    await vi.waitFor(() => expect(login).toHaveBeenCalledWith({ username: 'alice', password: 'secret-pass' }))
    await vi.waitFor(() => expect(listBases).toHaveBeenCalledOnce())
    expect(getConfig).not.toHaveBeenCalled()
  })

  it('validates bootstrap confirmPassword before calling setAdminPassword', async () => {
    const setAdminPassword = vi.fn(async () => ({
      mode: 'local',
      signedIn: true,
      canConfigure: true,
      bootstrap: false,
      user: { id: 'local-admin', name: 'Admin', kind: 'local', groups: [], permissions: ['read', 'settings', 'sync', 'models', 'policy'] },
    }))
    const api = {
      authStatus: vi.fn(async () => ({ mode: 'local', signedIn: false, canConfigure: false, bootstrap: true })),
      setAdminPassword,
      logout: vi.fn(async () => ({ signedOut: true })),
      listBases: vi.fn(async () => []),
      getConfig: vi.fn(async () => ({ embeddingProvider: 'none' })),
      listGroups: vi.fn(async () => []),
      getKnowledgeToggle: vi.fn(async () => ({ enabled: true, enabledBaseIds: null })),
    }
    const doc = boot(api)

    await vi.waitFor(() => expect(doc.querySelector('input[autocomplete="one-time-code"]')).toBeTruthy())
    const passwords = doc.querySelectorAll('input[autocomplete="new-password"]')
    expect(passwords).toHaveLength(2)
    setInputValue(page.window, passwords[0], 'correct horse battery staple')
    setInputValue(page.window, passwords[1], 'wrong confirm password')
    setInputValue(page.window, doc.querySelector('input[autocomplete="one-time-code"]'), 'setup-tok-1')
    doc.querySelector('form').dispatchEvent(new page.window.Event('submit', { bubbles: true, cancelable: true }))

    await vi.waitFor(() => expect(doc.querySelector('[role="alert"]')?.textContent).toBe('passwordMismatch'))
    expect(setAdminPassword).not.toHaveBeenCalled()

    setInputValue(page.window, passwords[1], 'correct horse battery staple')
    doc.querySelector('form').dispatchEvent(new page.window.Event('submit', { bubbles: true, cancelable: true }))
    await vi.waitFor(() => expect(setAdminPassword).toHaveBeenCalledWith('correct horse battery staple', 'setup-tok-1'))
  })

  it('loads bases for read-only users without calling getConfig, hides settings/sync buttons, and re-gates on session clear', async () => {
    let signedIn = true
    const getConfig = vi.fn(async () => { throw new Error('403 forbidden') })
    const totals = { documentCount: 0, storedDocCount: 0, charCount: 0, tokenCount: 0, chunkCount: 0 }
    const api = {
      authStatus: vi.fn(async () => signedIn
        ? {
            mode: 'ad',
            signedIn: true,
            canConfigure: false,
            bootstrap: false,
            user: { id: 'alice', name: 'alice', kind: 'ad', groups: ['KB-Readers'], permissions: ['read'] },
          }
        : { mode: 'ad', signedIn: false, canConfigure: false, bootstrap: false }),
      logout: vi.fn(async () => ({ signedOut: true })),
      listBases: vi.fn(async () => [{ id: 'b1', name: 'Engineering', updatedAt: 1, ...totals }]),
      getConfig,
      listGroups: vi.fn(async () => []),
      getKnowledgeToggle: vi.fn(async () => ({ enabled: true, enabledBaseIds: null })),
      stats: vi.fn(async () => totals),
      listDocuments: vi.fn(async () => []),
      getIndexingStatus: vi.fn(async () => []),
    }
    const doc = boot(api)

    await vi.waitFor(() => expect(doc.querySelector('.kb-card')).toBeTruthy())
    expect(doc.querySelector('.kb-card').textContent).toContain('Engineering')
    expect(getConfig).not.toHaveBeenCalled()
    expect(doc.body.textContent).toContain('signOut')
    // No create-base or settings buttons rendered for read-only users.
    expect(doc.querySelector('.kb-base-actions')).toBeNull()

    // Select base -> recall test button is present, settings gear and add-source button are hidden,
    // and getIndexingStatus is NOT polled for read-only users (!canSync).
    doc.querySelector('.kb-card').click()
    await vi.waitFor(() => expect(api.stats).toHaveBeenCalledWith('b1', expect.anything()))
    expect(doc.querySelector('button[aria-label="settings"]')).toBeNull()
    expect(doc.querySelector('.kb-add-source')).toBeNull()
    expect(api.getIndexingStatus).not.toHaveBeenCalled()

    // Simulated 401 session clear event re-gates to SignInScreen.
    signedIn = false
    page.window.triggerSessionClear()
    await vi.waitFor(() => expect(doc.querySelector('[role="dialog"][aria-label="signIn"]')).toBeTruthy())
  })

  it('shows read-access denied screen with signOut when signed in without read permission', async () => {
    const listBases = vi.fn(async () => [])
    const api = {
      authStatus: vi.fn(async () => ({
        mode: 'ad',
        signedIn: true,
        canConfigure: false,
        bootstrap: false,
        user: { id: 'restricted', name: 'restricted', kind: 'ad', groups: [], permissions: [] },
      })),
      logout: vi.fn(async () => ({ signedOut: true })),
      listBases,
      getConfig: vi.fn(async () => ({})),
    }
    const doc = boot(api)

    await vi.waitFor(() => expect(doc.querySelector('[role="alert"]')?.textContent).toBe('panelNeedsRead'))
    expect(doc.body.textContent).toContain('signOut')
    expect(listBases).not.toHaveBeenCalled()
  })

  it('gates LocalModelsSection on authStatus models/settings permissions without firing unauthorized requests', async () => {
    const listLocalModels = vi.fn(async () => [])
    const getConfig = vi.fn(async () => ({ hfEndpoint: '', localModelCacheDir: '', localWorkerIdleTimeoutMs: 60000 }))
    const api = {
      authStatus: vi.fn(async () => ({
        mode: 'ad',
        signedIn: true,
        canConfigure: false,
        bootstrap: false,
        user: { id: 'alice', name: 'alice', kind: 'ad', groups: ['KB-Readers'], permissions: ['read'] },
      })),
      listLocalModels,
      getOcrStatus: vi.fn(async () => ({ status: 'idle', progress: 0, message: '' })),
      getConfig,
      getModelSuggestions: vi.fn(async () => ({ ollamaEmbedding: [], ollamaVision: [] })),
      listActiveOllamaPulls: vi.fn(async () => ({ pulls: [] })),
      listOllamaModels: vi.fn(async () => []),
    }
    page = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
      runScripts: 'outside-only',
      url: 'http://localhost/',
      pretendToBeVisual: true,
    })
    page.window.eval(bundleCode)
    page.window.mountLocalModels(api)
    const doc = page.window.document

    await vi.waitFor(() => expect(doc.querySelector('[role="alert"]')?.textContent).toBe('modelAccessRequired'))
    expect(listLocalModels).not.toHaveBeenCalled()
    expect(getConfig).not.toHaveBeenCalled()
  })

  it('passes empty Ollama baseUrl and skips getConfig for models-only users in LocalModelsSection', async () => {
    const getConfig = vi.fn(async () => { throw new Error('403 forbidden') })
    const listOllamaModels = vi.fn(async () => ({ models: [] }))
    const api = {
      authStatus: vi.fn(async () => ({
        mode: 'ad',
        signedIn: true,
        canConfigure: false,
        bootstrap: false,
        user: { id: 'modeler', name: 'modeler', kind: 'ad', groups: ['KB-Models'], permissions: ['read', 'models'] },
      })),
      listLocalModels: vi.fn(async () => []),
      getOcrStatus: vi.fn(async () => ({ status: 'idle', progress: 0, message: '' })),
      getConfig,
      getModelSuggestions: vi.fn(async () => ({ ollamaEmbedding: [], ollamaVision: [] })),
      listActiveOllamaPulls: vi.fn(async () => ({ pulls: [] })),
      listOllamaModels,
    }
    page = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
      runScripts: 'outside-only',
      url: 'http://localhost/',
      pretendToBeVisual: true,
    })
    page.window.eval(bundleCode)
    page.window.mountLocalModels(api)
    const doc = page.window.document

    await vi.waitFor(() => expect(listOllamaModels).toHaveBeenCalled())
    expect(listOllamaModels.mock.calls[0][0]).toBe('')
    expect(getConfig).not.toHaveBeenCalled()
    const ollamaInput = doc.querySelector('input[placeholder="http://127.0.0.1:11434"]')
    expect(ollamaInput?.disabled).toBe(true)
  })

  it('clears MinerU localStorage draft when session clears', async () => {
    const draftKey = 'dsh-knowledge:mineru-deployment-draft:v1'
    page = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
      runScripts: 'outside-only',
      url: 'http://localhost/',
      pretendToBeVisual: true,
    })
    page.window.localStorage.setItem(draftKey, JSON.stringify({ root: '/srv/mineru-secret', python: '/usr/bin/python3' }))
    page.window.eval(bundleCode)
    page.window.mountMineru({
      mineruDeploymentStatus: vi.fn(async () => ({ phase: 'absent', active: false, service: 'stopped' })),
      getConfig: vi.fn(async () => ({ mineruPythonIndexUrl: 'https://pypi.org/simple' })),
    })
    await vi.waitFor(() => expect(page.window.localStorage.getItem(draftKey)).toContain('/srv/mineru-secret'))
    page.window.triggerSessionClear()
    await vi.waitFor(() => expect(page.window.localStorage.getItem(draftKey)).toBeNull())
  })

  it('does not treat settings permission as sync in KnowledgeSection', async () => {
    const getIndexingStatus = vi.fn(async () => [])
    const getConfig = vi.fn(async () => ({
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
      chunkSize: 512,
      chunkOverlap: 64,
      topK: 5,
      searchMode: 'lexical',
      similarityThreshold: 0.3,
      mmrDiversity: 0.5,
      rrfVectorWeight: 1,
      embeddingBatchSize: 16,
      siblingChunks: 0,
      hfEndpoint: '',
      documentProcessorProvider: 'builtin',
      mineruApiKey: '',
      mineruApiHost: '',
      semanticChunk: false,
      semanticChunkThreshold: 0.5,
      chunkTokenLimit: 0,
      conflictStrategy: 'rename',
      urlRefreshHours: 0,
      localModelCacheDir: '',
      imageCaptionProvider: 'off',
      imageCaptionModel: '',
      imageCaptionBaseUrl: '',
      imageCaptionApiKey: '',
      resumeInterruptedOnStartup: false,
      autoRetrieve: false,
      autoRetrieveWeight: 3,
      localWorkerIdleTimeoutMs: 60000,
    }))
    const api = {
      authStatus: vi.fn(async () => ({
        mode: 'ad',
        signedIn: true,
        canConfigure: true,
        bootstrap: false,
        user: { id: 'setter', name: 'setter', kind: 'ad', groups: ['KB-Settings'], permissions: ['read', 'settings'] },
      })),
      logout: vi.fn(async () => ({ signedOut: true })),
      listBases: vi.fn(async () => [{
        id: 'base-1', name: 'Settings Base', description: '', documentCount: 1, chunkCount: 1, charCount: 10, createdAt: 1, updatedAt: 1,
      }]),
      getConfig,
      listGroups: vi.fn(async () => []),
      getKnowledgeToggle: vi.fn(async () => ({ enabled: true, enabledBaseIds: null })),
      oneDriveStatus: vi.fn(async () => ({ enabled: false, phase: 'idle' })),
      stats: vi.fn(async () => ({ baseId: 'base-1', documentCount: 1, chunkCount: 1, charCount: 10, embedded: false })),
      listDocuments: vi.fn(async () => ([
        { id: 'doc-1', baseId: 'base-1', title: 'Doc 1', sourceType: 'text', charCount: 10, chunkCount: 1, embedded: false, createdAt: 1 },
      ])),
      getIndexingStatus,
    }
    const doc = boot(api)
    await vi.waitFor(() => expect(doc.querySelector('.kb-card')).toBeTruthy())
    doc.querySelector('.kb-card').click()
    await vi.waitFor(() => expect(doc.body.textContent).toContain('Doc 1'))
    expect(getConfig).toHaveBeenCalled()
    expect(getIndexingStatus).not.toHaveBeenCalled()
    expect(doc.querySelector('.kb-add-source')).toBeNull()
    expect(doc.querySelector('button[aria-label="settings"]')).not.toBeNull()
  })
})
