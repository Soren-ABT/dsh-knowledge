import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'
import { beforeAll, describe, expect, it, vi } from 'vitest'

const host = createRequire(new URL('../../dsh/package.json', import.meta.url))
const { JSDOM } = host('jsdom')

let fixture

beforeAll(async () => {
  const result = await build({
    stdin: {
      loader: 'tsx',
      resolveDir: fileURLToPath(new URL('../', import.meta.url)),
      contents: `
        import { createRoot } from 'react-dom/client'
        import { flushSync } from 'react-dom'
        import { en, zh } from './src/ui/client/locales'
        import { BasePipelinePanel } from './src/ui/client/BasePipelinePanel'
        const root = createRoot(document.getElementById('root'))
        window.renderPipeline = (canManage = false, baseId = "b", compact = false, language = en) => {
          flushSync(() => root.render(<BasePipelinePanel t={key => (language === 'zh' ? zh : en)[key]} baseId={baseId} compact={compact} canManage={canManage} onReindexChange={window.onReindexChange} onPauseChange={window.onPauseChange} />))
        }
        window.unmountPipeline = () => root.unmount()
      `,
    },
    nodePaths: [fileURLToPath(new URL('../../dsh/packages/client/ui-react/node_modules/', import.meta.url))],
    bundle: true, write: false, jsx: 'automatic', platform: 'browser',
    define: { 'process.env.NODE_ENV': '"production"' },
  })
  fixture = result.outputFiles[0].text
})

function snapshot(files) {
  return {
    scanning: { total: files, done: true },
    import: null,
    reindex: null,
    embedding: { documents: 0, chunks: 0, vectors: 0, embedded: false, chunkless: 0, repairable: 0 },
    active: [],
  }
}

describe('BasePipelinePanel polling', () => {
  it.each([[false, 'Resuming interrupted documents'], [true, 'paused']])('shows startup recovery before a folder job is admitted (paused %s)', async (paused, expected) => {
    const { window } = new JSDOM('<div id="root"></div>', { runScripts: 'outside-only', url: 'http://localhost/' })
    const value = { ...snapshot(2), recoveringDocuments: true, processing: { paused } }
    window.fetch = async () => Response.json({ ok: true, value })
    window.eval(fixture)
    try {
      window.renderPipeline()
      const doc = window.document
      await vi.waitFor(() => expect(doc.body.textContent).toContain('Importing documents' + expected))
      expect(Boolean(doc.querySelector('progress[aria-label="Importing documents"]:not([value])'))).toBe(!paused)
    } finally { window.unmountPipeline(); window.close() }
  })

  it.each([[0, false, 'Enabled'], [1, false, 'Running'], [0, true, 'Running']])('shows observed activity separately from permission to run (%i documents, integrity %s)', async (documents, running, label) => {
    const page = new JSDOM('<div id="root"></div>', { runScripts: 'outside-only', url: 'http://localhost/', pretendToBeVisual: true })
    const { window } = page
    window.fetch = async () => ({ ok: true, json: async () => ({ ok: true, value: {
      paused: false, phase: 'running', integrity: { running }, active: { documents, imports: 0, reindexes: 0 },
    } }) })
    window.eval(fixture)
    try {
      window.renderPipeline(true, '')
      await vi.waitFor(() => expect(window.document.querySelector('[role=status]')?.textContent).toBe(label))
      expect(window.document.body.textContent).toContain('Pause all')
    } finally { window.unmountPipeline(); window.close() }
  })

  it.each([
    [undefined, undefined, 'idle', false],
    ['embedding', 50, 'idle', false],
    ['queued', undefined, 'waiting', false],
    ['parsing', undefined, '1 active', true],
    ['normalizing', 0, '1 active', true],
    ['parsing', 60, '1 active', false],
  ])('shows extraction activity independently of folder history for %s at %s', async (stage, progress, detail, busy) => {
    const { window } = new JSDOM('<div id="root"></div>', { runScripts: 'outside-only', url: 'http://localhost/' })
    const base = snapshot(1)
    if (stage) base.active.push({ documentId: 'file', title: 'Report', stage, progress })
    window.fetch = async () => Response.json({ ok: true, value: base })
    window.eval(fixture)
    try {
      window.renderPipeline()
      const doc = window.document
      await vi.waitFor(() => expect(doc.body.textContent).toContain('Extracting / OCR pages' + detail))
      expect(Boolean(doc.querySelector('progress[aria-label="Extracting / OCR pages"]:not([value])'))).toBe(busy)
    } finally { window.unmountPipeline(); window.close() }
  })

  it('localizes the scan, controls and repair actions without reporting active OCR', async () => {
    const page = new JSDOM('<div id="root"></div>', { runScripts: 'outside-only', url: 'http://localhost/', pretendToBeVisual: true })
    const { window } = page
    const base = snapshot(1)
    base.embedding.repairable = 1
    base.active = [{ documentId: 'root', title: '资料', stage: 'scanning', progress: 0 }]
    window.fetch = async url => ({ ok: true, json: async () => ({ ok: true,
      value: url.endsWith('/processing') ? { paused: false } : base }) })
    window.eval(fixture)
    try {
      window.renderPipeline(true, 'b', false, 'zh')
      const doc = window.document
      await vi.waitFor(() => expect(doc.body.textContent).toContain('重建缺失的分块'))
      expect(doc.body.textContent).toContain('全部暂停')
      expect(doc.body.textContent).toContain('扫描文件夹')
      expect(doc.querySelector('progress')?.getAttribute('aria-label')).toBe('扫描文件夹')
      expect(doc.body.textContent).not.toMatch(/正在处理 1 项|Pause all|scanning|Extracting/)
    } finally { window.unmountPipeline(); window.close() }
  })

  it('shows indeterminate folder recovery until the scan has counted files and folders', async () => {
    const page = new JSDOM('<div id="root"></div>', { runScripts: 'outside-only', url: 'http://localhost/', pretendToBeVisual: true })
    const { window } = page
    const ticks = []
    window.setInterval = cb => ticks.push(cb)
    const value = { ...snapshot(0), scanning: { total: 0, done: false, unit: 'items' },
      import: { errors: [], total: 0, doneCount: 0, done: false, failed: 0, skipped: 0 } }
    window.fetch = async () => ({ ok: true, json: async () => ({ ok: true, value }) })
    window.eval(fixture)
    try {
      window.renderPipeline()
      const doc = window.document
      await vi.waitFor(() => expect(doc.body.textContent).toContain('Recovering folder import'))
      expect(doc.querySelectorAll('progress:not([value])')).toHaveLength(2)
      expect(doc.body.textContent).not.toContain('0/0 (0 left)')
      Object.assign(value.scanning, { total: 35, done: true })
      Object.assign(value.import, { total: 35, doneCount: 35, done: true })
      ticks.forEach(tick => tick())
      await vi.waitFor(() => expect(doc.body.textContent).toContain('35 items · done'))
      expect(doc.querySelectorAll('progress')).toHaveLength(0)
    } finally { window.unmountPipeline(); window.close() }
  })

  it('waits for worker release and retries a failed stop without resuming', async () => {
    const page = new JSDOM('<div id="root"></div>', { runScripts: 'outside-only', url: 'http://localhost/', pretendToBeVisual: true })
    const { window } = page
    const ticks = []
    let phase = 'draining'
    window.setInterval = cb => ticks.push(cb)
    const posts = []
    window.fetch = async (url, init) => {
      const processing = { paused: true, phase }
      if (init.method === 'POST') posts.push(url)
      return { ok: true, json: async () => ({ ok: true, value: init.method === 'POST' ? { paused: true } : url.endsWith('/processing') ? processing : { ...snapshot(4), processing } }) }
    }
    window.eval(fixture)
    try {
      window.renderPipeline(true)
      const doc = window.document
      await vi.waitFor(() => expect(doc.body.textContent).toContain('Stopping…'))
      expect(doc.querySelector('button').disabled).toBe(true)
      phase = 'stop_failed'
      ticks.forEach(tick => tick())
      await vi.waitFor(() => expect(doc.body.textContent).toContain('Retry stop'))
      doc.querySelector('button').click()
      await vi.waitFor(() => expect(doc.body.textContent).toContain('Resume all'))
      expect(posts).toEqual(['/knowledge/processing/pause'])
    } finally { window.unmountPipeline(); window.close() }
  })

  it('reconciles a stuck pause response with the released status', async () => {
    const page = new JSDOM('<div id="root"></div>', { runScripts: 'outside-only', url: 'http://localhost/', pretendToBeVisual: true })
    const { window } = page
    const timeout = new window.AbortController()
    window.AbortSignal.timeout = () => timeout.signal
    let paused = false
    window.fetch = async (url, init) => {
      if (url.endsWith('/pause')) {
        paused = true
        return new Promise((_, reject) => init.signal.addEventListener('abort', () => reject(new Error('timeout'))))
      }
      return { ok: true, json: async () => ({ ok: true, value: { paused, phase: paused ? 'released' : 'running' } }) }
    }
    window.eval(fixture)
    try {
      window.renderPipeline(true, '')
      const doc = window.document
      await vi.waitFor(() => expect(doc.body.textContent).toContain('Pause all'))
      doc.querySelector('button').click()
      await vi.waitFor(() => expect(doc.body.textContent).toContain('Working…'))
      timeout.abort()
      await vi.waitFor(() => expect(doc.body.textContent).toContain('Resume all'))
      expect(doc.querySelector('button').disabled).toBe(false)
    } finally { window.unmountPipeline(); window.close() }
  })

  it('uses a newer base response when the global control poll fails during shutdown', async () => {
    const page = new JSDOM('<div id="root"></div>', { runScripts: 'outside-only', url: 'http://localhost/', pretendToBeVisual: true })
    const { window } = page
    const ticks = []
    let released = false
    window.setInterval = fn => ticks.push(fn)
    window.fetch = async url => {
      const global = url.endsWith('/processing')
      if (global && released) throw new Error('unreachable')
      const processing = { paused: true, phase: released ? 'released' : 'draining' }
      return { ok: true, json: async () => ({ ok: true, value: global ? processing : { ...snapshot(2), processing } }) }
    }
    window.eval(fixture)
    try {
      window.renderPipeline(true)
      const doc = window.document
      await vi.waitFor(() => expect(doc.body.textContent).toContain('Stopping…'))
      released = true
      ticks.forEach(tick => tick())
      await vi.waitFor(() => expect(doc.body.textContent).toContain('Resume all'))
      expect(doc.body.textContent).toContain('Retry status')
      expect(doc.querySelector('button').disabled).toBe(false)
    } finally { window.unmountPipeline(); window.close() }
  })

  it('keeps global controls usable while the selected base is blocked or fails', async () => {
    const page = new JSDOM('<div id="root"></div>', { runScripts: 'outside-only', url: 'http://localhost/', pretendToBeVisual: true })
    const { window } = page
    let rejectBase
    window.fetch = async url => {
      if (url.includes('/pipeline')) return new Promise((_, reject) => { rejectBase = reject })
      return { ok: true, json: async () => ({ ok: true, value: { paused: url.endsWith('/pause') } }) }
    }
    window.eval(fixture)
    try {
      window.renderPipeline(true)
      const doc = window.document
      await vi.waitFor(() => expect(doc.body.textContent).toContain('Pause all'))
      rejectBase(new Error('offline'))
      await vi.waitFor(() => expect(doc.body.textContent).toContain('Retry progress'))
      doc.querySelector('button').click()
      await vi.waitFor(() => expect(doc.body.textContent).toContain('Resume all'))
    } finally { window.unmountPipeline(); window.close() }
  })

  it('keeps one pause observer while reading a document', async () => {
    const page = new JSDOM('<div id="root"></div>', { runScripts: 'outside-only', url: 'http://localhost/', pretendToBeVisual: true })
    const { window } = page
    const ticks = []
    window.setInterval = cb => ticks.push(cb)
    window.onPauseChange = vi.fn()
    let paused = false
    window.fetch = async () => ({ ok: true, json: async () => ({ ok: true, value: { ...snapshot(4), processing: { paused } } }) })
    window.eval(fixture)
    try {
      window.renderPipeline(false)
      await vi.waitFor(() => expect(window.onPauseChange).toHaveBeenCalledWith(false))
      window.renderPipeline(false, 'b', true)
      expect(window.document.body.textContent).not.toContain('Scanning folders')
      for (paused of [true, false]) {
        ticks[0]()
        await vi.waitFor(() => expect(window.onPauseChange).toHaveBeenLastCalledWith(paused))
      }
      expect(ticks).toHaveLength(1)
    } finally {
      window.unmountPipeline()
      window.close()
    }
  })

  it('shows an admin the active device counts and can resume even without a selected base', async () => {
    const page = new JSDOM('<div id="root"></div>', { runScripts: 'outside-only', url: 'http://localhost/', pretendToBeVisual: true })
    const doc = page.window.document
    const requests = []
    let paused = true
    page.window.fetch = async (url, init) => {
      requests.push([url, init?.method, init?.headers?.['x-dsh-knowledge-management']])
      if (url.endsWith('/resume')) paused = false
      const value = { paused, waitingForSignIn: { jobs: 2, documents: 3 }, embedding: { lanes: [{ device: 'GPU.1', backend: 'cuda', completed: 123, pending: 6, enabled: true }] } }
      return { ok: true, json: async () => ({ ok: true, value }) }
    }
    page.window.eval(fixture)
    page.window.renderPipeline(true, '')
    try {
      await vi.waitFor(() => expect(doc.body.textContent).toContain('Resume all'))
      doc.querySelector('button').click()
      await vi.waitFor(() => expect(doc.body.textContent).toContain('GPU.1 CUDA · 123 · active'))
      expect(requests).toContainEqual(['/knowledge/processing/resume', 'POST', '1'])
      expect(doc.body.textContent).toContain('Pause all')
      expect(doc.body.textContent).toContain('Waiting for sign-in across all bases · 2 jobs · 3 documents')
      expect(doc.body.textContent).not.toContain('Scanning folders')
    } finally {
      page.window.unmountPipeline()
      page.window.close()
    }
  })

  it('refreshes the table on external import start, completion and replacement', async () => {
    const page = new JSDOM('<div id="root"></div>', { runScripts: 'outside-only', url: 'http://localhost/' })
    const { window } = page
    let tick
    window.setInterval = fn => { tick = fn; return 1 }
    window.onReindexChange = vi.fn()
    let value = snapshot(0)
    window.fetch = async () => ({ ok: true, json: async () => ({ ok: true, value }) })
    window.eval(fixture)
    window.renderPipeline(false)
    try {
      await vi.waitFor(() => expect(window.document.body.textContent).toContain('Scanning folders'))
      expect(window.onReindexChange).not.toHaveBeenCalled()
      for (const [count, jobId, done] of [[1, 'a', false], [2, 'a', true], [3, 'b', true]]) {
        value = { ...snapshot(1), import: { jobId, done, failed: 0, errors: [], doneCount: Number(done), total: 1, imported: Number(done), skipped: 0, current: '' } }
        tick()
        await vi.waitFor(() => expect(window.onReindexChange).toHaveBeenCalledTimes(count))
      }
      value = { ...value, embedding: { ...value.embedding, documents: 2 } }
      tick()
      await vi.waitFor(() => expect(window.onReindexChange).toHaveBeenCalledTimes(4))
      value = { ...value, active: [{documentId: 'new', title: 'Upload', stage: 'parsing'}] }
      tick()
      await vi.waitFor(() => expect(window.onReindexChange).toHaveBeenCalledTimes(5))
      value = { ...value, publication: 12 }
      tick()
      await vi.waitFor(() => expect(window.onReindexChange).toHaveBeenCalledTimes(6))
    } finally { window.unmountPipeline(); window.close() }
  })

  it('refreshes the parent after repair acceptance and a fast terminal snapshot', async () => {
    const page = new JSDOM('<div id="root"></div>', { runScripts: 'outside-only', url: 'http://localhost/' })
    const { window } = page
    let tick
    window.setInterval = fn => { tick = fn; return 1 }
    window.onReindexChange = vi.fn()
    let value = snapshot(1)
    value.embedding.repairable = 1
    window.fetch = async url => ({ ok: true, json: async () => ({ ok: true, value: url.endsWith('/reindex') ? { jobId: 'job' } : value }) })
    window.eval(fixture)
    window.renderPipeline(true)
    try {
      await vi.waitFor(() => expect(window.document.body.textContent).toContain('Rebuild missing chunks'))
      Array.from(window.document.querySelectorAll('button')).find(button => button.textContent.includes('Rebuild missing chunks')).click()
      await vi.waitFor(() => expect(window.onReindexChange).toHaveBeenCalledTimes(1))
      value = { ...snapshot(1), reindex: { jobId: 'job', done: true, failed: 0, errors: [] } }
      tick()
      await vi.waitFor(() => expect(window.onReindexChange).toHaveBeenCalledTimes(2))
    } finally { window.unmountPipeline(); window.close() }
  })

  it('ignores an older poll resolving after an acknowledged pause and keeps polling', async () => {
    const page = new JSDOM('<div id="root"></div>', {
      runScripts: 'outside-only', url: 'http://localhost/', pretendToBeVisual: true,
    })
    const doc = page.window.document
    let tick, release
    let calls = 0
    page.window.setInterval = fn => { tick = fn; return 1 }
    const response = value => ({ ok: true, json: async () => ({ ok: true, value }) })
    const state = (count, paused) => ({ ...snapshot(count), processing: { paused, embedding: { lanes: [] } } })
    page.window.fetch = async url => {
      if (url.endsWith('/pause')) return response({ paused: true })
      if (url.endsWith('/processing')) return response({ paused: false })
      if (++calls === 2) return new Promise(resolve => { release = () => resolve(response(state(99, false))) })
      return response(state(calls, calls > 2))
    }
    page.window.eval(fixture)
    page.window.renderPipeline(true)
    try {
      await vi.waitFor(() => expect(doc.body.textContent).toContain('Pause all'))
      tick()
      expect(calls).toBe(2)
      doc.querySelector('button').click()
      await vi.waitFor(() => expect(doc.body.textContent).toContain('Resume all'))
      release()
      await new Promise(resolve => page.window.requestAnimationFrame(() => page.window.requestAnimationFrame(resolve)))
      expect(doc.body.textContent).toContain('Resume all')
      expect(doc.body.textContent).toContain('1 file')
      expect(doc.body.textContent).not.toContain('99 files')
      tick()
      await vi.waitFor(() => expect(doc.body.textContent).toContain('3 files'))
    } finally {
      page.window.unmountPipeline()
      page.window.close()
    }
  })

  it.each([0, 1])('separates scan warnings from %s file failures and explains blocked repair', async failed => {
    const page = new JSDOM('<div id="root"></div>', { runScripts: 'outside-only', url: 'http://localhost/' })
    const value = snapshot(3)
    Object.assign(value.embedding, { repairable: 1, canRepair: false })
    value.import = { total: 3, imported: 3 - failed, skipped: 0, failed, doneCount: 3, etaSeconds: null,
      done: true, partial: true, errors: [{ file: '.', error: 'File limit reached' }] }
    if (failed) value.import.errors.push({ file: 'a.pdf', error: 'parse failed' })
    page.window.fetch = async () => ({ ok: true, json: async () => ({ ok: true, value }) })
    page.window.eval(fixture)
    page.window.renderPipeline(true)
    try {
      const doc = page.window.document
      await vi.waitFor(() => expect(doc.body.textContent).toContain('File limit reached'))
      expect(doc.body.textContent).toContain('requires sync permission')
      expect(doc.body.textContent).not.toContain('Rebuild missing chunks')
      expect(doc.body.textContent.includes('1 failure')).toBe(!!failed)
      expect(doc.body.textContent.includes('a.pdf')).toBe(!!failed)
    } finally {
      page.window.unmountPipeline()
      page.window.close()
    }
  })

  it.each([true, false])('keeps a partial reindex visible even with zero failures (suspended=%s)', async suspended => {
    const page = new JSDOM('<div id="root"></div>', { runScripts: 'outside-only', url: 'http://localhost/' })
    const value = snapshot(4)
    value.reindex = { total: 4, imported: 1, skipped: 0, failed: 0, doneCount: 1, etaSeconds: null,
      done: true, cancelled: false, suspended, partial: true, unprocessed: 3, errors: [], warnings: ['Checkpoint unavailable'] }
    page.window.fetch = async () => ({ ok: true, json: async () => ({ ok: true, value }) })
    page.window.eval(fixture)
    page.window.renderPipeline(true)
    try {
      const doc = page.window.document
      await vi.waitFor(() => expect(doc.body.textContent).toContain('Rebuilding index'))
      expect(doc.body.textContent).toContain(suspended ? 'suspended until sign-in' : 'partial')
      expect(doc.body.textContent).toContain('3 not started')
      expect(doc.body.textContent).toContain('Checkpoint unavailable')
      expect(doc.body.textContent).not.toContain('1 failure')
    } finally {
      page.window.unmountPipeline()
      page.window.close()
    }
  })

  it('shows actual vectors, skips and all failures without offering to repair terminal rows', async () => {
    const page = new JSDOM('<div id="root"></div>', { runScripts: 'outside-only', url: 'http://localhost/' })
    const value = snapshot(105)
    Object.assign(value.embedding, { chunks: 2, vectors: 1, chunkless: 3 })
    value.reindex = { total: 105, imported: 20, skipped: 20, failed: 60, doneCount: 100, etaSeconds: null,
      errors: Array.from({ length: 50 }, () => ({ file: 'file', error: 'error' })) }
    page.window.fetch = async () => ({ ok: true, json: async () => ({ ok: true, value }) })
    page.window.eval(fixture)
    page.window.renderPipeline(true)
    try {
      const doc = page.window.document
      await vi.waitFor(() => expect(doc.body.textContent).toContain('1/2 indexed chunks with vectors'))
      expect(doc.body.textContent).toContain('100/105 (5 left) · 20 skipped · 60 failed')
      expect(doc.body.textContent).toContain('60 failures')
      expect(doc.body.textContent).not.toContain('Rebuild missing chunks')
    } finally {
      page.window.unmountPipeline()
      page.window.close()
    }
  })

  it('does not abort an in-flight poll on the two-second interval', async () => {
    const page = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
      runScripts: 'outside-only', url: 'http://localhost/', pretendToBeVisual: true,
    })
    const doc = page.window.document
    const signals = []
    let release
    page.window.fetch = (_url, init) => {
      signals.push(init.signal)
      return new Promise(resolve => {
        release = () => resolve({ json: async () => ({ ok: true, value: snapshot(1) }) })
      })
    }
    page.window.eval(fixture)
    page.window.renderPipeline()
    try {
      // The 2 s tick must skip while the first request is still pending; the
      // old code aborted it here and started another request.
      await new Promise(resolve => setTimeout(resolve, 2_100))
      expect(signals).toHaveLength(1)
      expect(signals[0].aborted).toBe(false)
      release()
      await vi.waitFor(() => expect(doc.body.textContent).toContain('1 file'), { timeout: 5_000 })
    } finally {
      page.window.unmountPipeline()
      page.window.close()
    }
  }, 15_000)
})
