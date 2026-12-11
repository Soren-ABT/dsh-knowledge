import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'
import { JSDOM } from 'jsdom'
import { beforeAll, describe, expect, it, vi } from 'vitest'

let fixture
beforeAll(async () => {
  const result = await build({
    stdin: {
      loader: 'tsx', resolveDir: fileURLToPath(new URL('../', import.meta.url)),
      contents: `
        import { createRoot } from 'react-dom/client'
        import { flushSync } from 'react-dom'
        import { KnowledgeOriginal, KnowledgeSource } from './src/ui/client/source-viewer'
        const root = createRoot(document.getElementById('root'))
        window.show = (original = true) => {
          const Viewer = original ? KnowledgeOriginal : KnowledgeSource
          const params = { href: '/knowledge/documents/doc/raw?chunk=c1#page=2', title: 'Plan' }
          flushSync(() => root.render(<Viewer useTabInfo={() => ({ tab: { navigation: { params } } })} />))
        }
        window.cleanup = () => root.unmount()
      `,
    },
    bundle: true, write: false, jsx: 'automatic', platform: 'browser',
    define: { 'process.env.NODE_ENV': '"production"' },
  })
  fixture = result.outputFiles[0].text
})

function browser(api) {
  const { window } = new JSDOM('<div id="root"></div>', {
    url: 'http://localhost/', runScripts: 'outside-only', pretendToBeVisual: true,
  })
  window.HTMLElement.prototype.scrollIntoView = vi.fn()
  Object.defineProperty(window.HTMLElement.prototype, 'clientWidth', { get: () => 524 })
  Object.defineProperty(window.HTMLElement.prototype, 'clientHeight', { get: () => 700 })
  window.fetch = async url => {
    const value = await api(new URL(url, window.location.href))
    return { ok: true, json: async () => ({ ok: true, value }) }
  }
  window.eval(fixture)
  return { window, doc: window.document, close: () => { window.cleanup(); window.close() } }
}

describe('continuous source viewer', () => {
  it('binds every visible page to the same revision and shows boxes only on a loaded cited image', async () => {
    let revision = 1
    const { window, doc, close } = browser(() => ({
      kind: 'pdf', page: 1, pageCount: 3, width: 500, height: 690,
      revision: String(revision), imageUrl: 'page-image', boxes: [{ x: .1, y: .42, w: .3, h: .03 }],
    }))
    const images = () => [...doc.querySelectorAll('.kb-original-page img')]
    const cited = () => doc.querySelector('[data-kb-page="1"] img')
    try {
      window.show()
      await vi.waitFor(() => expect(images()).toHaveLength(3))
      expect(images().every(img => img.src.endsWith('&revision=1'))).toBe(true)
      expect(doc.querySelector('.kb-original-box')).toBeNull()
      Object.defineProperties(cited(), { naturalWidth: { value: 600 }, naturalHeight: { value: 900 } })
      cited().dispatchEvent(new window.Event('load'))
      await vi.waitFor(() => expect(doc.querySelector('.kb-original-box')?.style.top).toBe('42%'))
      expect(doc.querySelector('.kb-original-box').parentElement.dataset.kbPage).toBe('1')
      cited().dispatchEvent(new window.Event('error'))
      await vi.waitFor(() => expect(doc.querySelector('[role=alert]')).not.toBeNull())
      expect(doc.querySelector('.kb-original-box')).toBeNull()
      revision++
      doc.querySelector('[role=alert] button').click()
      await vi.waitFor(() => expect(cited()?.src).toContain('&revision=2'))
      expect(doc.querySelector('.kb-original-box')).toBeNull()
    } finally { close() }
  })
})
