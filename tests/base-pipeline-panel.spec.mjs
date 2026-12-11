import { delimiter } from 'node:path'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'
import { beforeAll, describe, expect, it, vi } from 'vitest'

// The pinned DSH checkout supplies React and jsdom for the browser panel. Skip
// when the sibling checkout is unavailable, matching the other panel suite.
const host = createRequire(new URL('../../dsh/package.json', import.meta.url))
let JSDOM
try {
  ({ JSDOM } = host('jsdom'))
} catch {
  JSDOM = undefined
}
const hasJsdom = JSDOM !== undefined
let fixture

beforeAll(async () => {
  if (!hasJsdom) return
  const result = await build({
    stdin: {
      loader: 'tsx',
      resolveDir: fileURLToPath(new URL('../', import.meta.url)),
      contents: `
        import { createRoot } from 'react-dom/client'
        import { flushSync } from 'react-dom'
        import { BasePipelinePanel } from './src/ui/client/BasePipelinePanel'
        const root = createRoot(document.getElementById('root'))
        window.renderPipeline = (canManage = false, baseId = "b") => {
          flushSync(() => root.render(<BasePipelinePanel baseId={baseId} canManage={canManage} />))
        }
        window.unmountPipeline = () => root.unmount()
      `,
    },
    nodePaths: [fileURLToPath(new URL('../../dsh/packages/client/web/node_modules/', import.meta.url)), ...(process.env.NODE_PATH?.split(delimiter) ?? [])],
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
    embedding: { documents: 0, chunks: 0, embedded: false, chunkless: 0 },
    active: [],
  }
}

describe.skipIf(!hasJsdom)('BasePipelinePanel polling', () => {
  it('shows an admin the active device counts and can resume even without a selected base', async () => {
    const page = new JSDOM('<div id="root"></div>', { runScripts: 'outside-only', url: 'http://localhost/', pretendToBeVisual: true })
    const doc = page.window.document
    const requests = []
    let paused = true
    page.window.fetch = async (url, init) => {
      requests.push([url, init?.method, init?.headers?.['x-dsh-knowledge-management']])
      if (url.endsWith('/resume')) paused = false
      const value = { paused, embedding: { lanes: [{ device: 'GPU.1', backend: 'cuda', completed: 123, pending: 6, enabled: true }] } }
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
      expect(doc.body.textContent).not.toContain('Scanning folders')
    } finally {
      page.window.unmountPipeline()
      page.window.close()
    }
  })

  it('ignores a slow older response that resolves after a newer poll', async () => {
    const page = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
      runScripts: 'outside-only', url: 'http://localhost/', pretendToBeVisual: true,
    })
    const doc = page.window.document
    let calls = 0
    page.window.fetch = () => {
      calls += 1
      const call = calls
      if (call === 1) {
        // The initial poll is deliberately slower than the 2s interval poll.
        return new Promise(resolve => {
          setTimeout(() => resolve({ json: async () => ({ ok: true, value: snapshot(1) }) }), 2500)
        })
      }
      return Promise.resolve({ json: async () => ({ ok: true, value: snapshot(2) }) })
    }
    page.window.eval(fixture)
    page.window.renderPipeline()
    try {
      // The second poll has published by now.
      await vi.waitFor(() => expect(doc.body.textContent).toContain('2 files'), { timeout: 5_000 })
      expect(calls).toBeGreaterThanOrEqual(2)
      // The first response resolves here. Without a sequence guard it would
      // replace the newer snapshot and the panel would regress to "1 files".
      await new Promise(resolve => setTimeout(resolve, 800))
      expect(doc.body.textContent).toContain('2 files')
    } finally {
      page.window.unmountPipeline()
      page.window.close()
    }
  }, 15_000)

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
      await vi.waitFor(() => expect(doc.body.textContent).toContain('1 files'), { timeout: 5_000 })
    } finally {
      page.window.unmountPipeline()
      page.window.close()
    }
  }, 15_000)
})
