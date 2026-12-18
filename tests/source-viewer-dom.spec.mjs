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
        import { EvidenceInspector, SourceReferences } from './src/ui/client/processing-evidence'
        import { installKnowledgeSource, KnowledgeOriginal, KnowledgeSource } from './src/ui/client/source-viewer'
        import { zh, en } from './src/ui/client/locales'
        const views = {}
        const root = createRoot(document.getElementById('root'))
        window.show = (original = true, href = '/knowledge/documents/doc/raw?chunk=c1#page=2') => {
          const Viewer = original ? views['dsh-knowledge-original'] ?? KnowledgeOriginal
            : views['dsh-knowledge-source'] ?? KnowledgeSource
          const params = { href, title: 'Plan' }
          flushSync(() => root.render(<Viewer useTabInfo={() => ({ tab: { navigation: { params } } })} />))
        }
        window.references = evidence => {
          const props = { documentId: 'doc', revision: 'rev', t: key => key, onPage: page => { window.preview = page } }
          const api = { readDocumentEvidence: async () => ({
            processing: { revision: 'rev' }, blocks: [{ id: 'b', text: 'Clause', type: 'text', pageIndex: 4 }],
          }) }
          flushSync(() => root.render(evidence
            ? <EvidenceInspector {...props} api={api} />
            : <SourceReferences {...props} spans={[{ revision: 'rev', blockId: 'b', pageIndex: 4 }]} />))
        }
        const cleanups = []
        window.setup = lang => installKnowledgeSource({ inject: (_, install) => install({
          sidebarRightTabs: { register: () => () => {} }, sidebarRight: { openTab: (kind, options) => { window.openedKind = kind; window.openedHref = options.params.href; window.openedChunk = options.params.chunkId } },
          slots: { inject: (_, run) => run(), register: ({key}, component) => { views[key] = component } },
          effect: work => cleanups.push(work()),
        }) }, lang ? key => (lang === 'zh' ? zh : en)[key] : undefined)
        window.cleanup = () => { cleanups.forEach(stop => stop()); root.unmount() }
      `,
    },
    bundle: true, write: false, jsx: 'automatic', platform: 'browser',
    define: { 'process.env.NODE_ENV': '"production"' },
  })
  fixture = result.outputFiles[0].text
})

function browser(api, width = () => 524, origin = 'http://localhost/') {
  const { window } = new JSDOM('<div class="kb-setup-host" data-wide="true"></div><div id="root"></div>', {
    url: origin, runScripts: 'outside-only', pretendToBeVisual: true,
  })
  window.HTMLElement.prototype.scrollIntoView = vi.fn()
  Object.defineProperty(window.HTMLElement.prototype, 'clientWidth', { get: width })
  Object.defineProperty(window.HTMLElement.prototype, 'clientHeight', { get: () => 700 })
  window.fetch = async url => {
    const value = await api(new URL(url, window.location.href))
    return { ok: true, json: async () => ({ ok: true, value }) }
  }
  window.eval(fixture)
  return { window, doc: window.document, close: () => { window.cleanup(); window.close() } }
}

describe('continuous source viewer', () => {
  it('keeps the initial context visible but nests subsequent keys under their own tool', async () => {
    const { window, doc, close } = browser(() => ({}))
    try {
      const line = turn => `<section data-chat-turn="${turn}" data-chat-flow-kind="context"><span data-context-source>dsh-knowledge</span></section>`
      doc.body.insertAdjacentHTML('beforeend', `<div data-chat-flow>
        ${line(1)}
        <div data-chat-turn="1" data-chat-flow-kind="tool-call"><div data-tool="knowledge_search"><button aria-expanded="false"></button></div></div>
        ${line(1)}${line(2)}
      </div>`)
      window.setup()
      const rows = [...doc.querySelectorAll('section')]
      expect(rows.map(r => r.dataset.kbReferenceRow)).toEqual([undefined, 'folded', undefined])
      doc.querySelector('[data-tool] button').setAttribute('aria-expanded', 'true')
      await vi.waitFor(() => expect(rows[1].dataset.kbReferenceRow).toBe('open'))
    } finally { close() }
  })

  it('opens the page for an immediate OCR busy response and keeps it mounted during retry', async () => {
    const page = { kind: 'scan', page: 1, pageCount: 2, width: 600, height: 900,
      revision: 'r1', imageUrl: 'page-image', boxes: [{ x: .1, y: .42, w: .3, h: .03 }] }
    const { window, doc, close } = browser(() => page)
    const ok = window.fetch
    let resolve
    const late = new Promise(done => { resolve = done })
    let attempts = 0
    let navigations = 0
    window.fetch = async url => {
      if (!String(url).includes('quote=')) { navigations++; return ok(url) }
      if (attempts++) return late
      return { status: 429, ok: false, json: async () => ({ ok: false, error: { code: 'ocr_busy' } }) }
    }
    try {
      window.show(true, '/knowledge/documents/doc/raw?chunk=c1&processingRevision=v1&quote=hello#page=2')
      const button = () => [...doc.querySelectorAll('button')].find(el => el.textContent === 'Retry highlight')
      const image = await vi.waitFor(() => {
        expect(button()).toBeTruthy()
        const scan = doc.querySelector('[data-kb-page="1"] img')
        expect(scan).toBeTruthy()
        return scan
      })
      button().click()
      await vi.waitFor(() => expect(doc.body.textContent).toContain('Locating passage'))
      expect(image.isConnected).toBe(true)
      resolve(await ok('/'))
      await vi.waitFor(() => expect(button()).toBeFalsy())
      expect(navigations).toBe(1)
      expect(image.isConnected).toBe(true)
    } finally { close() }
  })

  it.each([429, 403])('keeps an authorized scan only for retryable OCR errors (%i)', async status => {
    let resolve
    const late = new Promise(done => { resolve = done })
    const page = { kind: 'scan', page: 1, pageCount: 2, width: 600, height: 900,
      revision: 'r1', imageUrl: 'page-image', boxes: [] }
    const { window, doc, close } = browser(() => page)
    const ok = window.fetch
    window.fetch = url => String(url).includes('quote=') ? late : ok(url)
    try {
      window.show(true, '/knowledge/documents/doc/raw?chunk=c1&processingRevision=v1&quote=hello#page=2')
      const image = await vi.waitFor(() => {
        expect(doc.body.textContent).toContain('Locating passage')
        const scan = doc.querySelector('[data-kb-page="1"] img')
        expect(scan).toBeTruthy()
        return scan
      })
      resolve({ status, ok: false, json: async () => ({ ok: false, error: {
        code: status === 429 ? 'ocr_busy' : 'forbidden', message: 'Unavailable',
      } }) })
      await vi.waitFor(() => expect(doc.body.textContent).not.toContain('Locating passage'))
      expect(doc.querySelector('.kb-original-box')).toBeNull()
      if (status === 429) {
        expect(doc.body.textContent).toContain('Retry highlight')
        expect(image.isConnected).toBe(true)
      } else {
        expect(doc.body.textContent).not.toContain('Retry highlight')
        expect(image.isConnected).toBe(false)
      }
    } finally { close() }
  })

  it('shows a revision-bound page before slow OCR and keeps the image while adding highlights', async () => {
    let resolve
    const late = new Promise(done => { resolve = done })
    const page = { kind: 'scan', page: 1, pageCount: 2, width: 600, height: 900, imageUrl: 'page-image',
      revision: 'r1', boxes: [{ x: .1, y: .42, w: .3, h: .03 }] }
    const { window, doc, close } = browser(url => url.searchParams.has('quote') ? late : page)
    try {
      window.show(true, '/knowledge/documents/doc/raw?chunk=c1&processingRevision=v1&quote=hello#page=2')
      const image = () => doc.querySelector('[data-kb-page="1"] img')
      await vi.waitFor(() => expect(image()).toBeTruthy())
      const first = image()
      Object.defineProperties(first, { naturalWidth: { value: 600 }, naturalHeight: { value: 900 } })
      first.dispatchEvent(new window.Event('load'))
      await vi.waitFor(() => expect(doc.body.textContent).toContain('Locating passage'))
      expect(doc.querySelector('.kb-original-box')).toBeNull()
      resolve(page)
      await vi.waitFor(() => expect(doc.querySelector('.kb-original-box')?.style.top).toBe('42%'))
      expect(image()).toBe(first)
    } finally { close() }
  })

  it.each([false, true])('keeps the cited page through OCR reflow unless the reader scrolls (%s)', async readerScroll => {
    let resolve
    const late = new Promise(done => { resolve = done })
    const page = { kind: 'no-match', page: 1, pageCount: 3, width: 500, height: 800,
      publication: 'p1', revision: 'r1', imageUrl: 'page-image', boxes: [] }
    const { window, doc, close } = browser(url => url.searchParams.has('excerpt') ? late : page)
    try {
      window.show(true, '/knowledge/documents/doc/raw?chunk=c1&processingRevision=v1&excerpt=735-842#page=2')
      await vi.waitFor(() => expect(doc.images).toHaveLength(3))
      for (const image of doc.images) {
        Object.defineProperties(image, { naturalWidth: { value: 500 }, naturalHeight: { value: 800 } })
        image.dispatchEvent(new window.Event('load'))
      }
      await vi.waitFor(() => expect(doc.querySelectorAll('.kb-original-placeholder').length).toBe(0))
      expect(doc.body.textContent).toContain('Page 2 of 3')
      const panel = doc.querySelector('.kb-original-scroll')
      const note = () => doc.querySelector('.kb-original-note')
      Object.defineProperty(panel, 'clientHeight', { get: () => note() ? 620 : 700 })
      // Simulate the dialog resetting its scroll offset as the OCR note appears.
      const observer = new window.MutationObserver(() => {
        if (!note()) return
        observer.disconnect()
        if (readerScroll) panel.dispatchEvent(new window.WheelEvent('wheel', { bubbles: true, deltaY: -900 }))
        panel.scrollTop = 0
        panel.dispatchEvent(new window.Event('scroll'))
      })
      observer.observe(panel.parentElement, { childList: true })
      resolve({ ...page, kind: 'scan', reason: 'OCR word boxes', boxes: [{ x: .1, y: .4, w: .2, h: .05 }] })
      await vi.waitFor(() => expect(note()?.textContent).toBe('OCR word boxes'))
      await vi.waitFor(() => expect(doc.body.textContent).toContain(readerScroll ? 'Page 1 of 3' : 'Page 2 of 3'))
      expect(doc.querySelector('a[data-knowledge-source-external]').hash).toBe(readerScroll ? '#page=1' : '#page=2')
      expect(doc.querySelector('[data-kb-page="1"] .kb-original-box')?.style.top).toBe('40%')
      // Page 2 begins after one 800 px page, its gap and the strip padding.
      expect(panel.scrollTop).toBeCloseTo(readerScroll ? 0 : 800 + 14 + 12 + .425 * 800 - 620 / 2)
    } finally { close() }
  })

  it('keeps loaded images ready when a slow quote lookup corrects the preview page', async () => {
    let resolve
    const late = new Promise(done => { resolve = done })
    const page = { kind: 'no-match', page: 0, pageCount: 2, width: 500, height: 700,
      revision: 'r1', imageUrl: 'page-image', boxes: [] }
    const { window, doc, close } = browser(url => url.searchParams.has('quote') ? late : page)
    try {
      window.show(true, '/knowledge/documents/doc/raw?chunk=c1&processingRevision=v1&quote=hello#page=1')
      await vi.waitFor(() => expect(doc.images).toHaveLength(2))
      const images = [...doc.images]
      for (const image of images) {
        Object.defineProperties(image, { naturalWidth: { value: 500 }, naturalHeight: { value: 700 } })
        image.dispatchEvent(new window.Event('load'))
      }
      await vi.waitFor(() => expect(doc.querySelectorAll('.kb-original-placeholder').length).toBe(0))
      resolve({ ...page, kind: 'pdf', page: 1, boxes: [{ x: .1, y: .42, w: .3, h: .03 }] })
      await vi.waitFor(() => expect(doc.body.textContent).toContain('Page 2 of 2'))
      // The page label updates before the image effects settle.
      await new Promise(done => window.requestAnimationFrame(done))
      expect(doc.querySelectorAll('.kb-original-placeholder').length).toBe(0)
      expect(doc.querySelector('[data-kb-page="1"] .kb-original-box')?.style.top).toBe('42%')
      expect(images.every(image => image.isConnected)).toBe(true)
    } finally { close() }
  })

  it.each([
    ['en', 'Original document', 'Page 2 of 3', 'Page 2 of Plan', 'Return to citation', 'Extracted text', 'Retry page'],
    ['zh', '原始文档', '第 2 页，共 3 页', '《Plan》第 2 页', '返回引用位置', '提取的文本', '重试此页'],
  ])('localizes registered original and transcript viewers in %s', async (lang, label, page, alt, back, text, retry) => {
    const { window, doc, close } = browser(url => {
      if (url.pathname === '/knowledge/auth/status') return { signedIn: true }
      if (url.pathname.endsWith('/citation-view')) return {
        kind: 'no-match', reason: 'The cited passage belongs to a different page.',
        page: 1, pageCount: 3, width: 500, height: 690, revision: 'r1', imageUrl: 'page-image', boxes: [],
      }
      return { start: 0, end: 8, total: 8, text: 'evidence', line: 1, title: 'Plan', revision: 'r1', focus: { start: 0, end: 8 } }
    })
    try {
      window.setup(lang)
      window.show()
      await vi.waitFor(() => expect(doc.body.textContent).toContain(page))
      expect(doc.querySelector('.kb-original-note').textContent).toBe(lang === 'zh'
        ? '引用的段落位于其他页面。' : 'The cited passage belongs to a different page.')
      expect(doc.querySelector('[role=region]').getAttribute('aria-label')).toBe(label)
      expect(doc.body.textContent).toContain(back)
      const img = () => [...doc.images].find(image => image.alt === alt)
      await vi.waitFor(() => expect(img()).toBeTruthy())
      img().dispatchEvent(new window.Event('error'))
      await vi.waitFor(() => expect(doc.body.textContent).toContain(retry))
      const transcript = () => expect(doc.querySelector('[role=region]').getAttribute('aria-label')).toBe(text)
      ;[...doc.querySelectorAll('button')].find(el => el.textContent === text).click()
      await vi.waitFor(transcript)
      await vi.waitFor(() => expect(doc.body.textContent).toContain(back))
      window.show(false)
      await vi.waitFor(transcript)
      await vi.waitFor(() => expect(doc.body.textContent).toContain(back))
    } finally { close() }
  })

  it.each(['evidence', 'chunks'])('keeps %s page links in Preview while the chat viewer is active', async panel => {
    const { window, doc, close } = browser(() => ({ ready: true }))
    try {
      window.setup()
      window.references(panel === 'evidence')
      await vi.waitFor(() => expect(doc.querySelector('a[href$="#page=5"]')).toBeTruthy())
      const link = doc.querySelector('a[href$="#page=5"]')
      expect(new URL(link.href).searchParams.get('processingRevision')).toBe('rev')
      link.click()
      expect(window.preview).toBe(4)
      expect(window.openedHref).toBeUndefined()
    } finally { close() }
  })

  it.each([true, false])('offers a new search instead of repeating an obsolete revision (PDF %s)', async pdf => {
    const { window, doc, close } = browser(() => ({}))
    window.fetch = async () => ({
      ok: false, status: 409, json: async () => ({ ok: false, error: { reason: 'superseded_citation', message: 'Search again' } }),
    })
    try {
      window.show(pdf, '/knowledge/documents/doc/raw?inline=1&processingRevision=old#page=5')
      await vi.waitFor(() => expect(doc.body.textContent).toContain('Search again'))
      expect(doc.body.textContent).not.toContain('Reload citation')
    } finally { close() }
  })

  it.each([true, false])('only warns about missing text when an unquoted chunk failed to resolve (found %s)', async found => {
    const { window, doc, close } = browser(() => ({ start: 0, end: 8, total: 8, text: 'evidence',
      line: 1, title: 'Report', revision: 'projection', ...(found && { pageOffset: 0 }) }))
    try {
      window.show(false, '/knowledge/documents/doc/raw?chunk=c1&processingRevision=rev-one')
      await vi.waitFor(() => expect(doc.body.textContent).toContain('evidence'))
      expect(doc.body.textContent.includes('The cited passage could not be located')).toBe(!found)
    } finally { close() }
  })

  it('renders complete embedded HTML tables while leaving fenced samples literal', async () => {
    const html = '<table><tr><td colspan="2">Total</td><td><strong>81</strong></td></tr></table>'
    const text = '# Ledger\n\n' + html + '\n\n```html\n<p>Sample</p>\n```'
    const { window, doc, close } = browser(() => ({
      start: 0, end: text.length, text, total: text.length, line: 1, revision: 'r', title: 'Sheet.md',
      focus: { start: text.indexOf('81'), end: text.indexOf('81') + 2 },
    }))
    try {
      window.show(false)
      await vi.waitFor(() => expect(doc.querySelector('.kb-html-block td strong mark')?.textContent).toBe('81'))
      expect(doc.querySelector('td').colSpan).toBe(2)
      expect(doc.querySelector('pre code').textContent).toBe('<p>Sample</p>')
    } finally { close() }
  })

  it('opens the current web document and switches back to the indexed quotation', async () => {
    const text = '| Site | Date |\n| --- | --- |\n| Cedar | **May 16** |'
    const start = text.indexOf('May 16')
    const webUrl = 'https://example.com/notice'
    const requests = []
    const { window, doc, close } = browser(url => {
      requests.push(url)
      if (url.pathname.endsWith('/citation-view')) return {
        kind: 'original', revision: 'r', publication: 'pub', page: 0, pageCount: 0,
        original: { kind: 'web', format: 'html', webUrl, text: '<h1>Current notice</h1>' },
      }
      return { start: 0, end: text.length, text, total: text.length, line: 1, revision: 'r', publication: 'pub',
        isWeb: true, webUrl, format: 'markdown', title: 'Notice', focus: { start, end: start + 6 } }
    })
    try {
      window.show(true)
      await vi.waitFor(() => expect(doc.querySelector('iframe')?.srcdoc).toContain('<h1>Current notice</h1>'))
      expect(requests[0].searchParams.get('original')).toBe('1')
      expect(doc.querySelector('iframe').getAttribute('sandbox')).toBe('')
      expect(doc.querySelector('header a').href).toBe(webUrl)
      doc.querySelector('header button').click()
      await vi.waitFor(() => expect(doc.querySelector('td strong mark.kb-cited')?.textContent).toBe('May 16'))
      expect(doc.querySelector('th').textContent).toBe('Site')
      expect(doc.querySelector('iframe')).toBeNull()
      expect(doc.querySelector('header a').href).toBe(webUrl)
      expect(doc.body.textContent).toContain('Download indexed copy')
      expect(requests[1].searchParams.get('revision')).toBe('r')
      expect(requests[1].searchParams.get('chunkId')).toBe('c1')
    } finally { close() }
  })

  it('loads the exact HTML upload through its publication-bound original link', async () => {
    const { window, doc, close } = browser(() => ({
      kind: 'original', revision: 'r', publication: 'source123', page: 0, pageCount: 0, original: { kind: 'html-file' },
    }))
    try {
      window.show(true)
      await vi.waitFor(() => expect(doc.querySelector('iframe')).toBeTruthy())
      const src = new URL(doc.querySelector('iframe').src)
      expect(src.pathname).toBe('/knowledge/documents/doc/raw')
      expect(src.searchParams.get('publication')).toBe('source123')
      expect(src.searchParams.get('inline')).toBe('1')
      expect(doc.querySelector('iframe').getAttribute('sandbox')).toBe('')
    } finally { close() }
  })

  it('shows the indexed copy with a retry when the live webpage cannot load', async () => {
    const { window, doc, close } = browser(url => url.pathname.endsWith('/citation-view')
      ? { kind: 'original', revision: 'r', publication: 'version', page: 0, pageCount: 0, original: { kind: 'web' } }
      : { start: 0, end: 6, total: 6, text: 'Stored', title: 'News', line: 1, revision: 'r' })
    try {
      window.show(true)
      await vi.waitFor(() => expect(doc.body.textContent).toContain('Stored'))
      expect(doc.querySelector('[role=status]').textContent).toContain('Showing the indexed copy')
      expect(doc.querySelector('iframe')).toBeNull()
    } finally { close() }
  })

  it('forwards a Recall page identity to both the preview and the transcript', async () => {
    const requests = []
    const { window, doc, close } = browser(url => {
      requests.push(url)
      return url.pathname.endsWith('/citation-view') ? { kind: 'unsupported', page: 4, pageCount: 5, boxes: [] }
        : { start: 0, end: 8, total: 8, text: 'evidence', line: 1, title: 'Report', revision: 'projection' }
    })
    try {
      window.show(true, '/knowledge/documents/doc/raw?inline=1&processingRevision=rev-one#page=5')
      await vi.waitFor(() => expect(doc.body.textContent).toContain('evidence'))
      expect(requests.at(-1).searchParams.get('page')).toBe('4')
      expect(doc.body.textContent).toContain('Page 5 could not be located')
      expect(requests.map(url => url.searchParams.get('processingRevision'))).toEqual(['rev-one', 'rev-one'])
    } finally { close() }
  })

  it.each(['', '&chunk=c1'])('leaves a pasted publication link to the original endpoint (%s)', async suffix => {
    const { window, doc, close } = browser(() => ({ ready: true }))
    try {
      window.setup()
      const link = doc.createElement('a')
      link.href = '/knowledge/documents/doc/raw?publication=v1' + suffix + '#page=3'
      doc.body.append(link)
      let intercepted
      link.addEventListener('click', event => {
        intercepted = event.defaultPrevented
        event.preventDefault() // avoid actual navigation in JSDOM
      })
      link.click()
      expect(intercepted).toBe(false)
      expect(window.openedHref).toBeUndefined()
    } finally { close() }
  })

  it.each(['0', '2x', '-1', '100002', '10000000'])('flags invalid original page %s without loading another page', async page => {
    const load = vi.fn()
    const { window, doc, close } = browser(load)
    try {
      window.show(true, '/knowledge/documents/doc/raw#page=' + page)
      await vi.waitFor(() => expect(doc.body.textContent).toContain('Invalid page number'))
      expect(load).not.toHaveBeenCalled()
    } finally { close() }
  })

  it('rejects malformed page fragments even with a chunk', async () => {
    const load = vi.fn()
    const { window, doc, close } = browser(load)
    try {
      window.show(true, '/knowledge/documents/doc/raw?chunk=c1#page=not-a-number')
      await vi.waitFor(() => expect(doc.body.textContent).toContain('Invalid page number'))
      expect(load).not.toHaveBeenCalled()
    } finally { close() }
  })

  it('explains a permanent PDF limit without offering a futile retry', async () => {
    const { window, doc, close } = browser(url => url.pathname.endsWith('/text-window')
      ? { start: 0, end: 8, total: 8, text: 'evidence', line: 1, title: 'Report', revision: 'r' }
      : { kind: 'unsupported', page: 0, pageCount: 0, boxes: [], reason: 'Page limit exceeded' })
    try {
      window.show(true, '/knowledge/documents/doc/raw?chunk=c1')
      await vi.waitFor(() => expect(doc.body.textContent).toContain('evidence'))
      expect(doc.body.textContent).toContain('Page limit exceeded')
      expect(doc.body.textContent).not.toContain('Retry original')
    } finally { close() }
  })

  it.each([true, false])('pins the external original to the displayed publication (PDF %s)', async pdf => {
    const { window, doc, close } = browser(() => pdf
      ? { kind: 'pdf', page: 2, pageCount: 3, revision: 'page', publication: 'published', width: 500, height: 690, imageUrl: 'page-image', boxes: [] }
      : { start: 0, end: 8, total: 8, text: 'evidence', line: 1, title: 'Report', revision: 'projection', publication: 'published' })
    try {
      window.show(pdf)
      const anchor = () => doc.querySelector('a[data-knowledge-source-external]')
      await vi.waitFor(() => expect(anchor()).toBeTruthy())
      const href = new URL(anchor().href)
      expect(href.searchParams.get('publication')).toBe('published')
      expect(href.searchParams.get('chunk')).toBe('c1')
      expect(href.hash).toBe(pdf ? '#page=3' : '#page=2')
    } finally { close() }
  })

  it('ignores an oversized hint and retries a failed original alongside extracted text', async () => {
    let attempts = 0
    const { window, doc, close } = browser(url => {
      if (url.pathname.endsWith('/text-window')) {
        return { start: 0, end: 8, total: 8, text: 'evidence', line: 1, title: 'Report', revision: 'r' }
      }
      expect(url.searchParams.has('hint')).toBe(false)
      expect(url.searchParams.has('page')).toBe(false)
      if (!attempts++) return { kind: 'unsupported', page: 0, pageCount: 0, boxes: [], retryable: true, reason: 'Worker busy' }
      return { kind: 'pdf', page: 0, pageCount: 1, revision: 'r', width: 500, height: 690, imageUrl: 'page-image', boxes: [] }
    })
    try {
      window.show(true, '/knowledge/documents/doc/raw?chunk=c1#page=100002')
      await vi.waitFor(() => expect(doc.body.textContent).toContain('evidence'))
      expect(doc.body.textContent).toContain('Worker busy')
      doc.querySelector('[role=alert] button').click()
      await vi.waitFor(() => expect(doc.querySelector('.kb-original-page img')).not.toBeNull())
      expect(doc.body.textContent).not.toContain('Worker busy')
    } finally { close() }
  })

  it('recovers a saved loopback port typo only for a complete citation on this listener', async () => {
    const origin = 'http://127.0.0.1:3098'
    const { window, doc, close } = browser(() => ({}), undefined, origin)
    try {
      const anchor = doc.createElement('a')
      const path = '/knowledge/documents/A/raw?inline=1&chunk=abc&processingRevision=r2'
      anchor.href = 'http://127.0.0.1.3098' + path
      doc.body.append(anchor)
      window.setup()
      anchor.click()
      expect(window.openedHref).toBe(origin + path)
      expect(new URL(doc.querySelector('.kb-original-link').href).origin).toBe(origin)
      for (const invalid of ['http://127.0.0.1.3099' + path, 'https://example.org' + path, anchor.href + '&bad=1']) {
        anchor.href = invalid
        await vi.waitFor(() => expect(doc.querySelector('.kb-original-link')).toBeNull())
      }
    } finally { close() }
  })

  it('uses the preceding quote for adjacent citations and respects explicit introductions', async () => {
    const { window, doc } = browser(() => ({}))
    try {
      const row = doc.createElement('p')
      const link = '<a href="/knowledge/documents/A/raw?inline=1&chunk=c1#page=1">Manual</a>'
      row.innerHTML = '“First rule applies daily.” ' + link + ' “Second rule applies weekly.” ' +
        link.replace('c1', 'c2') + ' “Prior text here.” ' + link.replace('c1', 'c3') + ': “New rule applies.”'
      doc.body.append(row)
      window.setup()
      const expected = ['First rule applies daily.', 'Second rule applies weekly.', 'New rule applies.']
      const links = row.querySelectorAll('a')
      expect(links).toHaveLength(6)
      for (const [i, anchor] of links.entries()) {
        anchor.click()
        expect(new URL(window.openedHref).searchParams.get('quoteHint')).toBe(expected[Math.floor(i / 2)])
      }
      window.cleanup()
    } finally { window.close() }
  })

  it('unifies adjacent legacy footers, retains distinct pages and leaves prose untouched', async () => {
    const { window, doc } = browser(() => ({}))
    try {
      const answer = doc.createElement('div')
      const item = n => '<li><a href="/knowledge/documents/d/raw?inline=1&chunk=c' + n + '#page=' + n + '">Record ' + n + '</a></li>'
      const footer = (cited, other) => '<p>Cited</p><ul>' + cited + '</ul><p>Also retrieved</p><ul>' + other + '</ul>'
      answer.innerHTML = footer(item(1) + item(2), item(3)) + '<p>Sources</p>' + footer(item(1), item(2) + item(4))
      const before = answer.innerHTML
      doc.body.append(answer)
      window.setup()
      const buttons = () => answer.querySelectorAll('.kb-retrieved-toggle:not([hidden])')
      expect(buttons()).toHaveLength(1)
      expect(buttons()[0].textContent).toBe('Also retrieved (2)')
      expect(answer.querySelectorAll('ul')[2].querySelectorAll('li')).toHaveLength(2)
      buttons()[0].click()
      const visible = () => [...answer.querySelectorAll('li')].filter(li => !li.closest('[hidden]'))
      expect(visible().map(li => li.querySelector('a').textContent).sort()).toEqual(['Record 1','Record 2','Record 3','Record 4'])
      const original = answer.querySelector('li')
      const note = doc.createTextNode(' This qualification matters.')
      original.append(note)
      await vi.waitFor(() => expect(buttons()).toHaveLength(2))
      expect(original.closest('[hidden]')).toBeNull()
      note.remove()
      await vi.waitFor(() => expect(buttons()).toHaveLength(1))
      window.cleanup()
      expect(answer.innerHTML).toBe(before)
    } finally { window.close() }
  })

  it('preserves each passage and revision across differently capitalized saved footers', () => {
    const { window, doc } = browser(() => ({}))
    try {
      const answer = doc.createElement('div')
      const item = (rev, detail = '') =>
        '<li><a href="/knowledge/documents/d/raw?inline=1&chunk=c1&processingRevision=' + rev + detail + '#page=1">Record</a></li>'
      const footer = (title, links) => '<p>Cited</p><ul>' + links + '</ul><p>' + title + '</p><ul>' + item('other') + '</ul>'
      answer.innerHTML = footer('ALSO RETRIEVED', item('r1', '&excerpt=precise') + item('r1', '&quote=second')) +
        '<p>Sources</p>' + footer('Also retrieved', item('r1') + item('r2'))
      const initial = answer.innerHTML
      doc.body.append(answer)
      window.setup()
      const buttons = answer.querySelectorAll('.kb-retrieved-toggle')
      expect(buttons).toHaveLength(2)
      expect(window.getComputedStyle(buttons[0]).display).toBe('none')
      expect(buttons[1].textContent).toBe('Also retrieved (1)')
      const urls = [...answer.querySelectorAll('li')].filter(li => !li.closest('[hidden]'))
        .map(li => new URL(li.querySelector('a').href).searchParams)
      expect(urls.map(u => [u.get('processingRevision'), u.get('excerpt'), u.get('quote')])).toEqual([
        ['r2', null, null], ['r1', 'precise', null], ['r1', null, 'second'],
      ])
      window.cleanup()
      expect(answer.innerHTML).toBe(initial)
    } finally { window.close() }
  })

  it('recovers a saved quote after the filename for inline and Cited links, without changing history', async () => {
    const { window, doc } = browser(() => ({}))
    try {
      const answer = doc.createElement('div')
      const path = '/knowledge/documents/A/raw?inline=1&chunk=c1&processingRevision=v1#page=2'
      const link = '<a href="' + path + '">Commissioning.pdf, p. 2</a>'
      const prefix = '<ul><li>' + link + ' **: "Both <em>conditions</em> apply."</li></ul>'
      answer.innerHTML = prefix + '<p>Sources</p><p><strong>Cited</strong></p><ul><li>' + link +
        '</li></ul><p>Also retrieved</p><ul><li>' + link + '</li></ul>'
      const before = answer.innerHTML
      doc.body.append(answer)
      window.setup()
      expect(answer.innerText ?? answer.textContent).not.toContain('**:')
      const button = answer.querySelector('.kb-retrieved-toggle')
      expect(button.textContent).toBe('Also retrieved (1)')
      expect(button.getAttribute('aria-expanded')).toBe('false')
      expect(answer.querySelectorAll('ul')[1].hidden).toBe(false)
      expect(answer.querySelectorAll('ul')[2].hidden).toBe(true)
      button.click()
      expect(answer.querySelectorAll('ul')[2].hidden).toBe(false)
      expect(button.getAttribute('aria-expanded')).toBe('true')
      const links = answer.querySelectorAll('a')
      expect(links).toHaveLength(6)
      for (const [i, anchor] of links.entries()) {
        anchor.click()
        expect(window.openedKind).toBe(i % 2 ? 'dsh-knowledge-original' : 'dsh-knowledge-source')
        expect(new URL(window.openedHref).searchParams.get('quoteHint')).toBe(i < 4 ? 'Both conditions apply.' : null)
        expect(anchor.href).not.toContain('quoteHint')
      }
      const second = doc.createElement('p')
      second.innerHTML = '“A different passage.” ' + link
      answer.prepend(second)
      links[2].click()
      expect(new URL(window.openedHref).searchParams.has('quoteHint')).toBe(false)
      second.remove()
      window.cleanup()
      expect(answer.innerHTML).toBe(before)
    } finally { window.close() }
  })

  it('repairs a saved Sources list from its own inline links, including cleanup and ambiguous names', async () => {
    const { window, doc } = browser(() => ({ ready: true }))
    try {
      const answer = doc.createElement('div')
      const path = '/knowledge/documents/A/raw?inline=1&chunk=c1&processingRevision=v1'
      const original = '[A.txt] — date ([source: Aster; id=A])'
      answer.innerHTML = '<p><a href="' + path + '">A.txt</a></p><p><strong>Sources:</strong></p><ul><li>' + original +
        '</li><li>[B.txt]</li><li>[A.txt] ([source: x; docId=B])</li><li>[A.txt] ([source: x; id=B])</li><li>[A.txt] ([source: x; id=A; chunkId=c2])</li></ul>'
      doc.body.append(answer)
      window.setup()
      const link = () => answer.querySelector('li a[href*="chunk="]')
      expect(link().getAttribute('href')).toBe('http://localhost' + path)
      expect(answer.querySelector('li').textContent).not.toContain('id=A')
      expect(answer.querySelectorAll('li a[href*="chunk="]')).toHaveLength(1)
      link().click()
      expect(window.openedHref).toContain('chunk=c1')
      const duplicate = answer.querySelector('p a').cloneNode(true)
      duplicate.href = path.replace('c1', 'c2')
      answer.querySelector('p').append(duplicate)
      await vi.waitFor(() => expect(link()).toBeNull())
      expect(answer.querySelector('li').textContent).toBe(original)
      duplicate.remove()
      await vi.waitFor(() => expect(link()).not.toBeNull())
      window.cleanup()
      expect(answer.querySelector('li').textContent).toBe(original)
    } finally { window.close() }
  })

  it('tracks href-only citation changes and removes generated links on removal and disposal', async () => {
    const { window, doc } = browser(() => ({ ready: true }))
    try {
      const anchor = doc.createElement('a')
      anchor.href = '/knowledge/documents/A/raw?chunk=c1'
      doc.body.append(anchor)
      window.setup()
      const generated = () => doc.querySelector('.kb-original-link')
      expect(generated().pathname).toContain('/A/')
      anchor.href = '/knowledge/documents/B/raw?chunk=c2'
      await vi.waitFor(() => expect(generated().pathname).toContain('/B/'))
      anchor.remove()
      await vi.waitFor(() => expect(generated()).toBeNull())
      doc.body.append(anchor)
      await vi.waitFor(() => expect(generated()).toBeTruthy())
      anchor.href = '/knowledge/documents/C/raw?chunk=c3'
      window.cleanup()
      await new Promise(resolve => window.requestAnimationFrame(resolve))
      expect(generated()).toBeNull()
    } finally { window.close() }
  })

  it.each(['quoteHint', 'quote'])('preserves a supplied %s on both citation links', async field => {
    const { window, doc, close } = browser(() => ({ ready: true }))
    try {
      const row = doc.createElement('p')
      row.innerHTML = '<a href="/knowledge/documents/doc/raw?chunk=c1&' + field + '=Shipping+takes+five+days.">chunk</a>'
      const quote = doc.createElement('blockquote')
      quote.textContent = 'Returns take ten days.'
      doc.body.append(quote, row)
      window.setup()
      await vi.waitFor(() => expect(row.querySelector('.kb-original-link')).toBeTruthy())
      for (const link of row.querySelectorAll('a')) {
        link.click()
        expect(new URL(window.openedHref).searchParams.get(field)).toBe('Shipping takes five days.')
      }
    } finally { close() }
  })

  it.each(['inline=1&quote=two%20words', 'quote=two+words&inline=1'])('pairs an equivalent supplied original %s', async query => {
    const { window, doc, close } = browser(() => ({ ready: true }))
    try {
      const row = doc.createElement('p')
      const href = '/knowledge/documents/doc/raw?' + query
      row.innerHTML = '<a href="/knowledge/documents/doc/raw?inline=1&chunk=c1&quote=two%20words">chunk</a>'
        + '<a href="' + href + '">original</a>'
      doc.body.append(row)
      const original = row.lastElementChild
      window.setup()
      expect(row.children).toHaveLength(2)
      original.click()
      expect(window.openedChunk).toBe('c1')
      expect(original.getAttribute('href')).toBe(href)
    } finally { close() }
  })

  it.each(['', '&excerpt=0-60'])('pairs a narrowed citation with a supplied original %s', async suffix => {
    const { window, doc, close } = browser(() => ({ ready: true }))
    try {
      const row = doc.createElement('p')
      const base = '/knowledge/documents/doc/raw?inline=1&processingRevision=r1'
      row.innerHTML = '<a href="' + base + '&chunk=c1&excerpt=5-18#page=2">chunk</a>'
        + '<a href="' + base + suffix + '#page=2">original</a>'
      doc.body.append(row)
      const original = row.lastElementChild
      window.setup()
      await vi.waitFor(() => expect(new URL(original.href).searchParams.get('excerpt')).toBe('5-18'))
      expect(row.children).toHaveLength(2)
      original.click()
      expect(window.openedChunk).toBe('c1')
      expect(window.openedHref).toContain('excerpt=5-18')
      row.firstElementChild.href = base + '&chunk=c1&excerpt=30-42#page=2'
      await vi.waitFor(() => expect(new URL(original.href).searchParams.get('excerpt')).toBe('30-42'))
      expect(row.children).toHaveLength(2)
      row.firstElementChild.href = base + '&chunk=c1&excerpt=30-42#page=3'
      await vi.waitFor(() => expect(row.children).toHaveLength(3))
      expect(original.getAttribute('href')).toBe(base + suffix + '#page=2')
    } finally { close() }
  })

  it.each(['', '   '])('preserves an explicitly blank exact quote %j in both tabs', async quote => {
    const requests = new Map()
    const { window, doc, close } = browser(url => {
      requests.set(url.pathname.split('/').pop(), url.searchParams)
      if (url.pathname.endsWith('/citation-view')) return {
        kind: 'no-match', page: 0, pageCount: 1, width: 500, height: 690, revision: 'r1', boxes: [],
      }
      return { start: 0, end: 8, total: 8, text: 'evidence', line: 1, title: 'Plan', revision: 'r1' }
    })
    try {
      const href = '/knowledge/documents/doc/raw?inline=1&chunk=c1&quote=' + encodeURIComponent(quote)
      const row = doc.createElement('p')
      row.innerHTML = '<a href="' + href + '">chunk</a>'
      const preceding = doc.createElement('blockquote')
      preceding.textContent = 'A different phrase next to the citation'
      doc.body.append(preceding, row)
      window.setup()
      await vi.waitFor(() => expect(row.querySelector('.kb-original-link')).toBeTruthy())
      const link = new URL(row.querySelector('.kb-original-link').href)
      expect(link.searchParams.has('quoteHint')).toBe(false)
      for (const [original, route] of [[false, 'text-window'], [true, 'citation-view']]) {
        window.show(original, href + '&excerpt=0-8')
        await vi.waitFor(() => expect(requests.has(route)).toBe(true))
        expect(requests.get(route).get('quote')).toBe(quote)
        expect(requests.get(route).has('quoteHint')).toBe(false)
      }
    } finally { close() }
  })

  it('retains exactly the supplied original when it streams in after a citation', async () => {
    const { window, doc, close } = browser(() => ({ ready: true }))
    try {
      const row = doc.createElement('p')
      row.innerHTML = '<a href="/knowledge/documents/doc/raw?chunk=c1#page=2">chunk</a>'
      const quote = doc.createElement('blockquote')
      quote.textContent = 'The first excerpt'
      doc.body.append(quote, row)
      window.setup()
      await vi.waitFor(() => expect(row.querySelector('.kb-original-link')).toBeTruthy())
      const supplied = doc.createElement('a')
      supplied.href = '/knowledge/documents/doc/raw#page=2'
      supplied.textContent = 'Original'
      row.append(supplied)
      await vi.waitFor(() => expect(row.querySelector('.kb-original-link')).toBeNull())
      expect(row.children).toHaveLength(2)
      expect(row.lastElementChild).toBe(supplied)
      expect(new URL(supplied.href).searchParams.get('quoteHint')).toBe('The first excerpt')
      quote.firstChild.data = 'The revised excerpt'
      await vi.waitFor(() => expect(new URL(supplied.href).searchParams.get('quoteHint')).toBe('The revised excerpt'))
      expect(row.children).toHaveLength(2)
      quote.remove()
      await vi.waitFor(() => expect(new URL(supplied.href).searchParams.has('quoteHint')).toBe(false))
      expect(row.children).toHaveLength(2)
    } finally { close() }
  })

  it.each(['status', 'ensure'])('clears open views on expired setup %s and leaves permission denials local', async action => {
    const { window, doc, close } = browser(() => {})
    const events = []
    window.addEventListener('dsh-knowledge-session', event => events.push(event.detail))
    const model = { ready: false, canStart: true, steps: [{ label: 'Model', state: 'pending' }] }
    const banner = () => doc.querySelector('.kb-setup-banner')
    let tick
    window.setInterval = work => { tick = work; return 1 }
    window.fetch = vi.fn(async () => ({ ok: true, json: async () => ({ ok: true, value: model }) }))
    try {
      window.setup()
      for (const status of [403, 401]) {
        await vi.waitFor(() => expect(banner()?.querySelector('button')).toBeTruthy())
        window.fetch.mockResolvedValueOnce({ status })
        if (action === 'status') tick()
        else banner().querySelector('button').click()
        await new Promise(resolve => setTimeout(resolve, 0))
        if (status === 403) {
          expect(events).toEqual([])
          if (action === 'status') tick()
        }
      }
      expect(events).toEqual(['clear'])
      expect(banner()).toBeNull()
    } finally { close() }
  })

  it('explains manual accelerator repair and only offers setup for other pending work', async () => {
    const { window, doc, close } = browser(() => {})
    let tick
    window.setInterval = work => { tick = work; return 1 }
    const steps = [
      { label: 'Embedding', state: 'error', manualRepair: true, detail: 'Accelerator files changed. Reopen the runtime.' },
      { label: 'OCR', state: 'ready' },
    ]
    const banner = () => doc.querySelector('.kb-setup-banner')
    window.fetch = vi.fn(async () => ({ ok: true, json: async () => ({ ok: true, value: { ready: false, canStart: true, steps } }) }))
    try {
      window.setup()
      await vi.waitFor(() => expect(banner()?.textContent).toContain('Accelerator files changed'))
      expect(banner().querySelector('button')).toBeNull()
      steps[1].state = 'pending'
      tick()
      await vi.waitFor(() => expect(banner().querySelector('button')).toBeTruthy())
      window.fetch.mockResolvedValueOnce({ ok: true, json: async () => ({ ok: true, value: { ready: false, started: [] } }) })
      banner().querySelector('button').click()
      await vi.waitFor(() => expect(banner().textContent).toContain('Could not start setup'))
    } finally { close() }
  })

  it('resumes setup polling and enables retry after stalled status and setup requests', async () => {
    const { window, doc, close } = browser(() => {})
    let tick, deadline
    window.setInterval = work => { tick = work; return 1 }
    window.AbortSignal.timeout = () => {
      deadline = new window.AbortController()
      return deadline.signal
    }
    const value = { ready: false, canStart: true, steps: [{ label: 'Embedding', state: 'pending', progress: 0 }] }
    const stalled = (_, { signal }) => new Promise((_, reject) =>
      signal.addEventListener('abort', () => reject(signal.reason), { once: true }))
    window.fetch = vi.fn().mockImplementationOnce(stalled)
      .mockResolvedValueOnce({ ok: true, json: async () => ({ ok: true, value }) }).mockImplementationOnce(stalled)
    const button = () => doc.querySelector('.kb-setup-banner button')
    try {
      window.setup()
      deadline.abort()
      await new Promise(resolve => setTimeout(resolve, 0))
      tick()
      await vi.waitFor(() => expect(button()).toBeTruthy())
      button().click()
      expect(button().disabled).toBe(true)
      deadline.abort()
      await vi.waitFor(() => expect(button().disabled).toBe(false))
      expect(doc.querySelector('.kb-setup-banner').textContent).toContain('Could not start setup')
    } finally { close() }
  })

  it('shows bounded first-run download progress and clears the banner when ready', async () => {
    const { window, doc, close } = browser(() => {})
    let tick
    window.setInterval = work => { tick = work; return 1 }
    const steps = [
      { label: 'Embedding', state: 'ready', progress: 100 },
      { label: 'Reranker', state: 'downloading', progress: 42 },
      { label: 'OCR', state: 'pending', progress: 0, optional: true },
    ]
    const value = { ready: false, canStart: true, steps }
    window.fetch = vi.fn(async () => ({ ok: true, json: async () => ({ ok: true, value }) }))
    const bar = () => doc.querySelector('.kb-setup-banner progress')
    try {
      window.setup()
      await vi.waitFor(() => expect(bar()?.value).toBe(71))
      expect(bar().getAttribute('aria-label')).toContain('downloading models')
      expect(doc.querySelector('.kb-setup-banner button')).toBeNull()
      steps[1].progress = 100
      tick()
      await vi.waitFor(() => expect(bar()?.value).toBe(99))
      steps[1].state = 'ready'
      value.ready = true
      tick()
      await vi.waitFor(() => expect(bar()).toBeNull())
      value.ready = false
      steps[1].state = 'pending'
      steps[1].progress = 0
      window.document.dispatchEvent(new window.Event('knowledge-setup-refresh'))
      await vi.waitFor(() => expect(doc.querySelector('.kb-setup-banner button')).toBeTruthy())
      expect(window.fetch.mock.calls.every(([path]) => path === '/knowledge/setup-status')).toBe(true)
    } finally { close() }
  })

  it('starts onboarding after sign-in, retries temporary failures and clears pending renders on logout', async () => {
    const { window, doc, close } = browser(() => {})
    let tick
    window.setInterval = work => { tick = work; return 1 }
    window.clearInterval = () => { tick = undefined }
    const session = detail => window.dispatchEvent(new window.CustomEvent('dsh-knowledge-session', { detail }))
    const status = { ok: true, value: { ready: false, steps: [{ label: 'Model', state: 'pending' }] } }
    const banner = () => doc.querySelector('.kb-setup-banner')
    window.fetch = vi.fn().mockResolvedValueOnce({ status: 401 }).mockResolvedValueOnce({ status: 503 })
      .mockResolvedValue({ ok: true, json: async () => status })
    try {
      window.setup()
      await vi.waitFor(() => expect(tick).toBeUndefined())
      session('refresh')
      await new Promise(resolve => setTimeout(resolve, 0))
      tick()
      await vi.waitFor(() => expect(banner()?.textContent).toContain('Model'))
      expect(banner().querySelector('button')).toBeNull()
      status.value.canStart = true
      tick()
      await vi.waitFor(() => expect(banner().querySelector('button')).toBeTruthy())
      window.fetch.mockResolvedValueOnce({ status: 409 })
      banner().querySelector('button').click()
      await vi.waitFor(() => expect(banner().textContent).toContain('paused'))
      tick()
      await new Promise(resolve => setTimeout(resolve, 0))
      expect(banner().textContent).toContain('paused')
      tick()
      session('clear')
      await new Promise(resolve => setTimeout(resolve, 0))
      expect(banner()).toBeNull()
      expect(tick).toBeUndefined()
    } finally { close() }
  })

  it.each([true, false])('checks the session after an image fails, signed in %s', async signedIn => {
    let checks = 0
    const { window, doc, close } = browser(url => {
      if (url.pathname === '/knowledge/auth/status') { checks++; return { signedIn } }
      return { kind: 'pdf', page: 1, pageCount: 3, revision: 'r1', width: 500, height: 690, imageUrl: 'page-image', boxes: [] }
    })
    try {
      window.show()
      const images = () => [...doc.querySelectorAll('.kb-original-page img')]
      await vi.waitFor(() => expect(images()).toHaveLength(3))
      for (const img of images().slice(1)) img.dispatchEvent(new window.Event('error'))
      await vi.waitFor(() => expect(doc.body.textContent).toContain(signedIn ? 'Retry page' : 'Sign in to view this source'))
      expect(checks).toBe(1)
      expect(images()).toHaveLength(signedIn ? 1 : 0)
      if (!signedIn) expect(doc.body.textContent).not.toContain('Retry page')
    } finally { close() }
  })

  it('unmounts protected pages on same-window and sibling-tab sign-out', async () => {
    const { window, doc, close } = browser(() => ({
      kind: 'pdf', page: 1, pageCount: 1, revision: 'r1', width: 500, height: 690, imageUrl: 'page-image', boxes: [],
    }))
    const image = () => doc.querySelector('.kb-original-page img')
    try {
      window.show()
      await vi.waitFor(() => expect(image()).toBeTruthy())
      const key = 'dsh-knowledge-session'
      window.dispatchEvent(new window.CustomEvent(key, { detail: 'clear' }))
      await vi.waitFor(() => expect(image()).toBeNull())
      window.dispatchEvent(new window.StorageEvent('storage', { key, newValue: 'refresh:1' }))
      await vi.waitFor(() => expect(image()).toBeTruthy())
      window.dispatchEvent(new window.StorageEvent('storage', { key, newValue: 'clear:2' }))
      await vi.waitFor(() => expect(image()).toBeNull())
    } finally { close() }
  })

  it.each([true, false])('offers reload when the citation JSON stalls, original %s', async original => {
    const { window, doc, close } = browser(() => {})
    const timeout = new window.AbortController()
    window.AbortSignal.timeout = () => timeout.signal
    window.fetch = vi.fn((_, { signal }) => new Promise((_, reject) => {
      signal.addEventListener('abort', () => reject(new Error('deadline reached')))
    }))
    try {
      window.show(original)
      await vi.waitFor(() => expect(window.fetch).toHaveBeenCalled())
      timeout.abort()
      await vi.waitFor(() => expect(doc.body.textContent).toContain('deadline reached'))
      expect(doc.body.textContent).toContain('Reload citation')
    } finally { close() }
  })

  it('keeps an anchored short PDF page in view on a height-only resize', async () => {
    const { window, doc, close } = browser(() => ({
      kind: 'pdf', page: 10, pageCount: 30, width: 500, height: 100, revision: 'r1',
      imageUrl: 'page-image', boxes: [{ x: .1, y: .49, w: .4, h: .02 }],
    }))
    try {
      window.show()
      await vi.waitFor(() => expect(doc.querySelector('[data-kb-page="10"] img')).toBeTruthy())
      const scroller = doc.querySelector('.kb-original-scroll')
      const previous = scroller.scrollTop
      Object.defineProperty(scroller, 'clientHeight', { value: 200 })
      window.dispatchEvent(new window.Event('resize'))
      await vi.waitFor(() => expect(scroller.scrollTop).toBeCloseTo(previous + 250))
      expect(doc.querySelector('.kb-original-bar').textContent).toContain('Page 11 of 30')
    } finally { close() }
  })

  it('admits four page images at a time and frees the slot on load', async () => {
    const { window, doc, close } = browser(() => ({
      kind: 'pdf', page: 12, pageCount: 40, width: 1000, height: 110, revision: 'r1',
      imageUrl: 'page-image', boxes: [],
    }))
    try {
      window.show()
      const images = () => Array.from(doc.querySelectorAll('.kb-original-page img'))
      await vi.waitFor(() => expect(images()).toHaveLength(4))
      expect(doc.querySelectorAll('.kb-original-page').length).toBeGreaterThan(4)
      const cited = doc.querySelector('[data-kb-page="12"] img')
      expect(cited).toBeTruthy()
      Object.defineProperties(cited, { naturalWidth: { value: 1000 }, naturalHeight: { value: 110 } })
      cited.dispatchEvent(new window.Event('load'))
      await vi.waitFor(() => expect(images()).toHaveLength(5))
    } finally { close() }
  })

  it('anchors the citation while a preceding page grows, then follows the reader', async () => {
    const { window, doc, close } = browser(() => ({
      kind: 'pdf', page: 1, pageCount: 3, width: 500, height: 500, revision: 'r1',
      imageUrl: 'page-image', boxes: [{ x: .1, y: .01, w: .3, h: .02 }],
    }))
    try {
      window.show()
      await vi.waitFor(() => expect(doc.querySelector('[data-kb-page="0"] img')).toBeTruthy())
      const panel = doc.querySelector('.kb-original-scroll')
      const image = doc.querySelector('[data-kb-page="0"] img')
      const resize = height => {
        Object.defineProperties(image, { naturalWidth: { value: 500 }, naturalHeight: { configurable: true, value: height } })
        image.dispatchEvent(new window.Event('load'))
      }
      const top = panel.scrollTop
      panel.dispatchEvent(new window.Event('scroll'))
      resize(3500)
      await vi.waitFor(() => expect(panel.scrollTop).toBeCloseTo(top + 3000))
      expect(doc.querySelector('.kb-original-bar').textContent).toContain('Page 2 of 3')
      panel.scrollTop = 150
      panel.dispatchEvent(new window.Event('scroll'))
      resize(4000)
      await vi.waitFor(() => expect(panel.scrollTop).toBeGreaterThan(150))
      expect(panel.scrollTop).toBeLessThan(300)
    } finally { close() }
  })

  it('targets the last slide at the bottom and lets readers select a neighboring slide', async () => {
    let transcript
    const { window, doc, close } = browser(url => {
      if (url.pathname.endsWith('/text-window')) {
        transcript = url.searchParams
        return { start: 0, end: 5, total: 5, text: 'slide', line: 1, title: 'Deck', revision: 'r1' }
      }
      return { kind: 'pdf', publication: 'p1', page: 1, pageCount: 10, width: 320, height: 180,
        revision: 'r1', imageUrl: 'page-image', boxes: [] }
    }, () => 344)
    try {
      window.show(true, '/knowledge/documents/doc/raw?chunk=c1#page=2')
      await vi.waitFor(() => expect(doc.body.textContent).toContain('Page 2 of 10'))
      const panel = doc.querySelector('.kb-original-scroll')
      Object.defineProperty(panel, 'clientHeight', { value: 900 })
      Object.defineProperty(panel, 'scrollHeight', { value: 1976 })
      window.dispatchEvent(new window.Event('resize'))
      panel.scrollTop = panel.scrollHeight - panel.clientHeight
      panel.dispatchEvent(new window.Event('scroll'))
      await vi.waitFor(() => expect(doc.body.textContent).toContain('Page 10 of 10'))
      const link = () => doc.querySelector('a[data-knowledge-source-external]').hash
      expect(link()).toBe('#page=10')
      panel.querySelector('[data-kb-page="8"] button').click()
      await vi.waitFor(() => expect(link()).toBe('#page=9'))
      ;[...doc.querySelectorAll('button')].find(node => node.textContent === 'Extracted text').click()
      await vi.waitFor(() => expect(transcript?.get('page')).toBe('8'))
    } finally { close() }
  })

  it('returns from a neighboring page transcript to the quoted passage in both views', async () => {
    const queries = []
    const { window, doc, close } = browser(url => {
      if (url.pathname.endsWith('/citation-view')) return {
        kind: 'pdf', page: 1, pageCount: 2, width: 500, height: 500, revision: 'r1',
        imageUrl: 'page-image', boxes: [{ x: .1, y: .42, w: .3, h: .03 }],
      }
      queries.push(Object.fromEntries(url.searchParams))
      const common = { start: 0, end: 8, total: 8, line: 1, title: 'Plan.pdf', revision: 'r1' }
      return url.searchParams.has('chunkId') ? { ...common, text: 'a quote.', focus: { start: 2, end: 7 } }
        : { ...common, text: 'next row', pageOffset: 0 }
    })
    const button = label => [...doc.querySelectorAll('button')].find(node => node.textContent === label)
    try {
      window.show(true, '/knowledge/documents/doc/raw?chunk=c1&processingRevision=v1&quote=quote#page=2')
      const panel = () => doc.querySelector('.kb-original-scroll')
      await vi.waitFor(() => expect(panel()?.scrollTop).toBeGreaterThan(0))
      const citedTop = panel().scrollTop
      panel().scrollTop = 0
      panel().dispatchEvent(new window.Event('scroll'))
      await vi.waitFor(() => expect(doc.body.textContent).toContain('Page 1 of 2'))
      button('Extracted text').click()
      await vi.waitFor(() => expect(doc.body.textContent).toContain('next row'))
      button('Return to citation').click()
      await vi.waitFor(() => expect(doc.querySelector('mark.kb-cited')?.textContent).toBe('quote'))
      expect(queries).toEqual([
        { page: '0', processingRevision: 'v1', revision: 'r1' },
        { page: '1', processingRevision: 'v1', revision: 'r1', chunkId: 'c1', quoteOnly: '1', quote: 'quote' },
      ])
      button('Back to original').click()
      await vi.waitFor(() => expect(panel()?.scrollTop).toBeCloseTo(citedTop))
      expect(doc.body.textContent).toContain('Page 2 of 2')
    } finally { close() }
  })

  it.each([524, 300])('restores the reading page after a transcript round trip at width %i', async nextWidth => {
    let width = 524
    let transcript
    const { window, doc, close } = browser(url => {
      if (url.pathname.endsWith('/text-window')) {
        transcript = url.searchParams
        return { start: 0, end: 8, total: 8, text: 'evidence', line: 1, title: 'Report', revision: 'r1' }
      }
      return { kind: 'pdf', publication: 'p1', page: 1, pageCount: 50, width: 500, height: 500, revision: 'r1',
        imageUrl: 'page-image', boxes: [{ x: .1, y: .5, w: .2, h: .02 }] }
    }, () => width)
    const button = label => [...doc.querySelectorAll('button')].find(node => node.textContent === label)
    const panel = () => doc.querySelector('.kb-original-scroll')
    try {
      window.show(true, '/knowledge/documents/doc/raw?chunk=c1&quote=test&quoteHint=hint&processingRevision=rev#page=2')
      await vi.waitFor(() => expect(panel()?.scrollTop).toBeGreaterThan(0))
      panel().scrollTop = 9800
      panel().dispatchEvent(new window.Event('scroll'))
      await vi.waitFor(() => expect(doc.body.textContent).toContain('Page 20 of 50'))
      expect(doc.querySelector('a[data-knowledge-source-external]').hash).toBe('#page=20')
      button('Extracted text').click()
      await vi.waitFor(() => expect(transcript).toBeTruthy())
      expect(Object.fromEntries(transcript)).toEqual({ page: '19', processingRevision: 'rev', revision: 'r1' })
      width = nextWidth
      button('Back to original').click()
      await vi.waitFor(() => expect(panel()?.scrollTop).toBeGreaterThan(4500))
      expect(doc.body.textContent).toContain('Page 20 of 50')
      if (width === 524) expect(panel().scrollTop).toBeCloseTo(9800)
      button('Return to citation').click()
      await vi.waitFor(() => expect(doc.body.textContent).toContain('Page 2 of 50'))
      expect(panel().scrollTop).toBeLessThan(1000)
    } finally { close() }
  })

  it('preserves a late reading position when shrinking spacers clamps scrollTop', async () => {
    const { window, doc, close } = browser(() => ({
      kind: 'pdf', page: 81, pageCount: 90, width: 500, height: 690, revision: 'r1',
      imageUrl: 'page-image', boxes: [{ x: .1, y: .42, w: .3, h: .03 }],
    }))
    try {
      window.show()
      await vi.waitFor(() => expect(doc.querySelector('[data-kb-page="81"]')).not.toBeNull())
      const panel = doc.querySelector('.kb-original-scroll')
      let top = panel.scrollTop
      expect(top).toBeGreaterThan(50000)
      Object.defineProperty(panel, 'scrollTop', {
        get: () => Math.min(top, parseFloat(panel.firstElementChild.style.height) < 40000 ? 32000 : 64000),
        set: value => { top = value },
      })
      Object.defineProperty(panel, 'clientWidth', { value: 274 })
      window.dispatchEvent(new window.Event('resize'))
      await vi.waitFor(() => expect(top).toBeLessThan(32000))
      expect(doc.querySelector('.kb-original-bar').textContent).toContain('Page 82 of 90')
      expect(doc.querySelector('[data-kb-page="81"]')).not.toBeNull()
    } finally { close() }
  })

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
      const previous = cited()
      const scroll = doc.querySelector('.kb-original-scroll')
      const top = scroll.scrollTop
      doc.querySelector('[role=alert] button').click()
      await vi.waitFor(() => expect(cited()?.src).toContain('&revision=1'))
      expect(cited()).not.toBe(previous)
      expect(scroll.scrollTop).toBe(top)
      cited().dispatchEvent(new window.Event('error'))
      await vi.waitFor(() => expect(doc.querySelector('[role=alert]')).not.toBeNull())
      revision++
      doc.querySelector('[role=alert] button:last-child').click()
      await vi.waitFor(() => expect(cited()?.src).toContain('&revision=2'))
      expect(doc.querySelector('.kb-original-box')).toBeNull()
    } finally { close() }
  })

  it('stops prefetching after five whitespace windows and highlights only the cited words across lines', async () => {
    const calls = []
    const initial = 'before exact\nquote after'
    const { window, doc, close } = browser(url => {
      calls.push(url)
      const at = Number(url.searchParams.get('after') ?? 0)
      const text = at ? '  \n\n  ' : initial
      return { start: at, end: at + text.length, text, total: 10000, line: 1, title: 'Report', revision: 'r',
        ...(at ? {} : { focus: { start: 7, end: 18 } }) }
    })
    try {
      window.show(false)
      await vi.waitFor(() => expect(calls.length).toBeGreaterThanOrEqual(5))
      await new Promise(resolve => window.setTimeout(resolve, 40))
      expect(calls).toHaveLength(5)
      expect(doc.querySelector('mark.kb-cited')?.textContent).toBe('exact\nquote')
    } finally { close() }
  })

  it('recenters the highlighted text after a width change until the reader scrolls', async () => {
    const { window, doc, close } = browser(() => ({
      start: 0, end: 12, text: 'quoted words', total: 12, line: 1, revision: 'r', title: 'Test', focus: { start: 0, end: 6 },
    }))
    let resize, width = 600
    window.ResizeObserver = class {
      constructor(callback) { resize = callback }
      observe(panel) {
        Object.defineProperty(panel, 'clientWidth', { get: () => width })
        Object.defineProperty(panel, 'clientHeight', { value: 450 })
      }
      disconnect() {}
    }
    try {
      window.show(false)
      const center = window.HTMLElement.prototype.scrollIntoView
      await vi.waitFor(() => expect(center).toHaveBeenCalledOnce())
      width = 300
      resize()
      await vi.waitFor(() => expect(center).toHaveBeenCalledTimes(2))
      const panel = doc.querySelector('[role=region]')
      panel.scrollTop = 500
      panel.dispatchEvent(new window.Event('scroll'))
      width = 500
      resize()
      await new Promise(resolve => setTimeout(resolve, 25))
      expect(center).toHaveBeenCalledTimes(2)
    } finally { close() }
  })

  it('centers and fills a sparse text pane when it becomes visible', async () => {
    const { window, doc, close } = browser(url => {
      const start = Number(url.searchParams.get('after') ?? 0)
      return { start, end: start + 100, text: 'exact quote' + ' '.repeat(89), total: 1200,
        line: 1, title: 'Report', revision: 'r', focus: { start: 0, end: 5 } }
    })
    let resize, height = 0
    window.ResizeObserver = class {
      constructor(callback) { resize = callback }
      observe(panel) { Object.defineProperty(panel, 'clientHeight', { get: () => height }) }
      disconnect() {}
    }
    try {
      window.show(false)
      await vi.waitFor(() => expect(doc.querySelectorAll('[data-text-start]')).toHaveLength(1))
      expect(window.HTMLElement.prototype.scrollIntoView).not.toHaveBeenCalled()
      height = 700
      resize()
      await vi.waitFor(() => expect(doc.querySelectorAll('[data-text-start]')).toHaveLength(5))
      expect(window.HTMLElement.prototype.scrollIntoView).toHaveBeenCalledTimes(1)
    } finally { close() }
  })

  it('keeps sparse headings scrollable without fetching the opposite edge on anchor restoration', async () => {
    const calls = []
    const { window, doc, close } = browser(url => {
      calls.push(url)
      const at = Number(url.searchParams.get('after') ?? 0)
      return { start: at, end: at + 100, text: '# Heading ' + at + '\n'.repeat(85), total: 1200,
        line: 1, title: 'Report', revision: 'r' }
    })
    try {
      window.show(false)
      // React may commit the fifth response after the fifth fetch starts.
      const panel = doc.querySelector('[role=region]')
      const nodes = () => [...panel.querySelectorAll('[data-text-start]')]
      await vi.waitFor(() => expect(nodes()).toHaveLength(5))
      const height = parseFloat(nodes()[0].style.minHeight) / 100 * panel.clientHeight
      expect(height * nodes().length).toBeGreaterThan(panel.clientHeight)
      Object.defineProperty(panel, 'scrollHeight', { get: () => height * nodes().length })
      for (const node of nodes()) {
        node.getBoundingClientRect = () => ({ top: nodes().indexOf(node) * height - panel.scrollTop,
          bottom: (nodes().indexOf(node) + 1) * height - panel.scrollTop })
      }
      panel.scrollTop = panel.scrollHeight - panel.clientHeight
      panel.dispatchEvent(new window.Event('scroll'))
      await vi.waitFor(() => expect(nodes()[0].dataset.textStart).toBe('100'))
      panel.dispatchEvent(new window.Event('scroll'))
      await new Promise(resolve => window.setTimeout(resolve, 40))
      expect(calls).toHaveLength(6)
      expect(nodes()).toHaveLength(5)
    } finally { close() }
  })

  it.each(['append', 'prepend'])('protects visible windows when reversing a slow %s', async direction => {
    const sparse = direction === 'prepend'
    const height = sparse ? 455 : 700
    let finish
    const delayed = new Promise(resolve => { finish = resolve })
    const calls = []
    const { window, doc, close } = browser(async url => {
      const query = url.searchParams
      const at = query.has('before') ? Number(query.get('before')) - 100 : Number(query.get('after') ?? 0)
      calls.push(at)
      if (sparse ? query.has('before') : at === 600) await delayed
      return { start: at, end: at + 100, text: 'x'.repeat(100), total: sparse ? 600 : 1200, line: 1, title: 'Report', revision: 'r' }
    })
    try {
      window.show(false)
      const panel = doc.querySelector('[role=region]')
      const nodes = () => [...panel.querySelectorAll('[data-text-start]')]
      await vi.waitFor(() => expect(nodes()).toHaveLength(5))
      Object.defineProperty(panel, 'scrollHeight', { get: () => height * nodes().length })
      window.HTMLElement.prototype.getBoundingClientRect = function () {
        const i = nodes().indexOf(this)
        const top = i < 0 ? 0 : i * height - panel.scrollTop
        return { top, bottom: top + height }
      }
      const scroll = position => {
        panel.scrollTop = position
        panel.dispatchEvent(new window.Event('scroll'))
      }
      const bottom = panel.scrollHeight - panel.clientHeight
      scroll(bottom)
      await vi.waitFor(() => expect(nodes()[0].dataset.textStart).toBe('100'))
      const end = nodes().at(-1)
      scroll(sparse ? 0 : bottom)
      await vi.waitFor(() => expect(calls.at(-1)).toBe(sparse ? 0 : 600))
      await vi.waitFor(() => expect(doc.querySelector('[role=status]')).toBeTruthy())
      scroll(sparse ? bottom : 0)
      finish()
      if (sparse) {
        await vi.waitFor(() => expect(doc.querySelector('[role=status]')).toBeNull())
        expect(nodes().at(-1) === end).toBe(true)
        expect(panel.scrollTop).toBe(bottom)
        expect(calls.slice(-2)).toEqual([500, 0])
      } else {
        await vi.waitFor(() => expect(nodes()[0].dataset.textStart).toBe('0'))
        expect(calls.slice(-2)).toEqual([600, 0])
      }
    } finally { finish(); close() }
  })

  it('shows both lines of a CR-only source and marks the second', async () => {
    const text = 'first\rsecond'
    const { window, doc, close } = browser(() => ({ start: 0, end: text.length, total: text.length, text,
      revision: 'r', title: 'Report.txt', line: 1, focus: { start: 6, end: 12 } }))
    try {
      window.show(false)
      await vi.waitFor(() => expect(doc.querySelector('mark')?.textContent).toBe('second'))
      expect(doc.querySelector('[data-line-start="1"]').dataset.lineEnd).toBe('2')
    } finally { close() }
  })

  it('shows a source range next to the pointer on a long rendered code block', async () => {
    const text = ['```', ...Array(500).fill('example'), '```'].join('\n')
    const { window, doc, close } = browser(() => ({ start: 0, end: text.length, total: text.length, text,
      revision: 'r', title: 'Report.md', line: 1 }))
    try {
      window.show(false)
      await vi.waitFor(() => expect(doc.querySelector('pre')).toBeTruthy())
      const block = doc.querySelector('pre').closest('.kb-md-block')
      block.getBoundingClientRect = () => ({ top: -9000 })
      block.dispatchEvent(new window.MouseEvent('mousemove', { bubbles: true, clientY: 170 }))
      await vi.waitFor(() => expect(block.querySelector('.kb-line-badge')?.textContent).toBe('Lines 1–502'))
      expect(parseInt(block.querySelector('.kb-line-badge').style.top)).toBeGreaterThan(9100)
    } finally { close() }
  })

  it.each([
    ['data.JSON', '{"formula":"2*3*4",\n', '"value":"**literal**"}'],
    ['policy.docx', '>= 500 units\n', '- 500'],
    ['invoice.pdf', '- 25\n', '> 500'],
    ['Report', '> 50 units\n', '- **literal**', 'text'],
  ])('preserves literal %s in the initial window and adjacent text', async (title, first, last, format) => {
    const { window, doc, close } = browser(url => {
      const common = { total: first.length + last.length, revision: 'r', title, format }
      if (url.searchParams.has('after')) return { ...common, start: first.length, end: common.total, text: last, line: 2 }
      return { ...common, start: 0, end: first.length, text: first, line: 1 }
    })
    try {
      window.show(false)
      await vi.waitFor(() => expect([...doc.querySelectorAll('.kb-md-block')].map(block => block.textContent)).toEqual([first, last]))
      expect(doc.querySelector('.kb-md-block em, .kb-md-block strong')).toBeNull()
    } finally { close() }
  })

  it.each(['xlsx', 'txt'])('locates a late hovered %s row inside an exact highlight', async ext => {
    const text = Array.from({ length: 500 }, (_, i) => 'row ' + i + '\tvalue').join('\n')
    const start = text.indexOf('row 399')
    const { window, doc, close } = browser(() => ({ start: 0, end: text.length, total: text.length, text,
      revision: 'r', title: 'Report.' + ext, line: 1, focus: { start, end: start + 7 } }))
    try {
      window.show(false)
      await vi.waitFor(() => expect(doc.querySelector('mark')).toBeTruthy())
      const mark = doc.querySelector('mark')
      const block = mark.closest('.kb-md-block')
      block.getBoundingClientRect = () => ({ top: -9000 })
      doc.caretPositionFromPoint = () => ({ offsetNode: mark.firstChild, offset: 3 })
      mark.dispatchEvent(new window.MouseEvent('mousemove', { bubbles: true, clientY: 170 }))
      await vi.waitFor(() => expect(block.querySelector('.kb-line-badge')?.textContent).toBe('L400'))
      expect(parseInt(block.querySelector('.kb-line-badge').style.top)).toBeGreaterThan(9100)
      expect(mark.parentElement.textContent).toBe(text)
    } finally { close() }
  })

  it.each(['xlsx', 'txt'])('retains tabs and line breaks around an adjacent %s citation', async ext => {
    const { window, doc, close } = browser(url => {
      const common = { total: 16, revision: 'r', title: 'Report.' + ext }
      if (url.searchParams.has('before')) return { ...common, start: 0, end: 8, text: 'A\tB\nX\tY\n', line: 1 }
      return { ...common, start: 8, end: 16, text: 'M\tN\nO\tP\n', line: 3, focus: { start: 10, end: 11 } }
    })
    try {
      window.show(false)
      await vi.waitFor(() => expect(doc.querySelector('[data-text-start="0"]')).toBeTruthy())
      const prev = doc.querySelector('[data-text-start="0"] .kb-md-block > div')
      expect(prev.style.whiteSpace).toBe('pre-wrap')
      expect(prev.textContent).toBe('A\tB\nX\tY\n')
      expect(doc.querySelector('mark').textContent).toBe('N')
    } finally { close() }
  })

  it('loads adjacent text automatically, keeps the highlight and rejects revision drift', async () => {
    const calls = []
    const { window, doc, close } = browser(url => {
      const params = url.searchParams
      calls.push(url)
      const common = { total: 20, revision: 'good', title: 'Report' }
      if (params.has('before')) return { ...common, start: 0, end: 5, text: 'past\n', line: 1 }
      if (params.has('after')) return { ...common, start: 15, end: 20, text: 'wrong', line: 3, revision: 'stale' }
      return { ...common, start: 5, end: 15, text: 'highlight\n', line: 2, focus: { start: 5, end: 14 } }
    })
    try {
      window.show(false)
      await vi.waitFor(() => expect(doc.querySelector('[role=alert]')?.textContent).toContain('source changed'))
      expect(calls.map(url => url.pathname)).toEqual(Array(3).fill('/knowledge/documents/doc/text-window'))
      expect(calls[0].searchParams.get('chunkId')).toBe('c1')
      expect(calls[1].searchParams.get('before')).toBe('5')
      expect(calls[2].searchParams.get('after')).toBe('15')
      expect(calls.slice(1).every(url => url.searchParams.get('revision') === 'good')).toBe(true)
      expect(doc.body.textContent).toContain('past')
      expect(doc.body.textContent).not.toContain('wrong')
      expect(doc.querySelector('.kb-cited')?.textContent).toContain('highlight')
      expect(window.HTMLElement.prototype.scrollIntoView).toHaveBeenCalledTimes(1)
    } finally { close() }
  })
})
