import { createRequire } from 'node:module'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'
import { afterEach, beforeAll, expect, it, vi } from 'vitest'
import { en, zh } from '../src/ui/client/locales.js'

const sdk = process.env.DSH_SDK_DIR || fileURLToPath(new URL('../../dsh/', import.meta.url))
const { JSDOM } = createRequire(join(sdk, 'package.json'))('jsdom')
const passage = 'Handover on May 10.\n\nCedar clearance takes effect on May 16.'
const first = { baseId: 'kb', docId: 'a', chunkId: 'a1', title: 'Handover.pdf', index: 0, rank: 1,
  start: 7, end: 7 + passage.length, revision: 'r1', fingerprint: 'a'.repeat(64) }
const second = { ...first, docId: 'b', chunkId: 'b1', title: 'Clearance.pdf', rank: 2, fingerprint: 'b'.repeat(64) }
const excerpt = { title: 'Current title', index: 0, before: '', passage, after: '', hasPdf: true, pages: [0, 2] }
const image = (page = 2) => ({ page, count: 4, png: 'AA==', match: page === 2 ? 'text' : 'none',
  boxes: page === 2 ? [[0.1, 0.2, 0.7, 0.3]] : [] })
let fixture, page

beforeAll(async () => {
  // Mount the real turn controls and compact reader. The host SDK supplies React and jsdom.
  const result = await build({
    stdin: {
      loader: 'tsx', resolveDir: fileURLToPath(new URL('../', import.meta.url)),
      contents: `
        import { createRoot } from 'react-dom/client'
        import { flushSync } from 'react-dom'
        import { KnowledgeApi, SourceReadError } from './src/ui/client/api'
        import { installTurnSources } from './src/ui/client/turn-sources'
        window.api = new KnowledgeApi()
        window.SourceReadError = SourceReadError
        const root = createRoot(document.getElementById('root'))
        window.mount = (locale, refs, delivered, reply) => {
          let Tail
          const slots = { inject: (_, install) => install(), register: (_, component) => { Tail = component } }
          installTurnSources({ effect: f => f() }, slots, window.api, key => locale[key])
          const snapshots = { 'tool-call': [],
            'turn-tail': reply ? [{ closing: { status: 'settled', blocks: [{ kind: 'text', text: reply }] } }] : [],
            context: [{ source: { kind: 'dsh-knowledge', knowledgeSources: refs },
              content: [{ type: 'text', text: delivered }] }],
          }
          const nodes = { turnDataSource: (_, key) => ({ getSnapshot: () => snapshots[key], subscribe: () => () => {} }) }
          flushSync(() => root.render(<Tail turn={{ turn: 1 }} inputActions={window.readerInput} useChat={select => select({ nodes })} />))
        }
        window.unmount = () => root.unmount()
      `,
    },
    nodePaths: [join(sdk, 'packages/client/ui-react/node_modules'), join(sdk, 'apps/web/node_modules')],
    bundle: true, write: false, jsx: 'automatic', platform: 'browser',
    define: { 'process.env.NODE_ENV': '"production"' },
  })
  fixture = result.outputFiles[0].text
})

afterEach(() => {
  page.window.unmount()
  page.window.close()
})

function render({ refs = [first], locale = en, data = excerpt, delivered = '', reply = '', input } = {}) {
  page = new JSDOM('<div id="root"></div>', { runScripts: 'outside-only', url: 'http://localhost/', pretendToBeVisual: true })
  const { window } = page
  const doc = window.document
  window.HTMLDialogElement.prototype.showModal = function () { this.open = true }
  window.HTMLDialogElement.prototype.close = function () { this.open = false }
  window.HTMLElement.prototype.scrollIntoView = vi.fn()
  window.eval(fixture)
  window.readerInput = input
  const api = window.api
  api.sourceWindow = vi.fn(async () => data)
  api.sourcePage = vi.fn(async (_ref, _signal, n) => image(n))
  window.mount(locale, refs, delivered, reply)
  const get = selector => doc.querySelector(selector)
  const opener = get('.kb-source-open')
  const atPage = n => vi.waitFor(() => expect(get('.kb-source-page')?.dataset.page).toBe(String(n)))
  const open = async () => {
    expect(api.sourceWindow).not.toHaveBeenCalled()
    opener.focus()
    opener.click()
    await vi.waitFor(() => expect(get('mark')?.textContent).toBe(data.passage))
  }
  return { doc, window, api, get, opener, open, atPage }
}

function quoteFixture({ two = true, locale = zh } = {}) {
  const short = 'Cedar clearance'
  const long = passage.slice(passage.indexOf(short))
  const ref = { ...first, displayStart: 0 }
  const reader = render({ refs: [ref, second], locale, delivered: passage,
    reply: '“' + short + '”' + (two ? ' and “' + long + '”' : '') })
  reader.api.sourceWindow.mockImplementation(async item => ({
    ...excerpt, title: item.title,
    passage: item.focus ? passage.slice(item.focus.start - item.start, item.focus.end - item.start) : passage,
  }))
  const marked = text => vi.waitFor(() => expect(reader.get('mark')?.textContent).toBe(text))
  return { ...reader, short, long, marked }
}

function crossDocuments() {
  const quote = 'Handover on May 10.'
  const other = 'The permit expires at noon.'
  const refs = [
    { ...first, displayStart: 0 },
    { ...second, title: 'Further reading.pdf' },
    { ...first, start: 200, end: 239, rank: 3, fingerprint: 'c'.repeat(64) },
    { ...first, baseId: 'other', title: 'handover.PDF', rank: 4, fingerprint: 'd'.repeat(64),
      displayStart: passage.length + 1, end: first.start + other.length },
    { ...second, baseId: 'old', title: 'Other archive.pdf', rank: 5, fingerprint: 'e'.repeat(64) },
  ]
  const ui = render({ refs, locale: zh, delivered: passage + '\n' + other, reply: '“' + quote + '” and “' + other + '”' })
  const menu = async () => {
    const trigger = ui.get('.kb-source-jump')
    if (!ui.get('.kb-reader-menu')) trigger.click()
    await vi.waitFor(() => expect(ui.get('.kb-reader-menu')).toBeTruthy())
    return ui.get('.kb-reader-menu')
  }
  const jump = async n => {
    const list = await menu()
    list.querySelector('[data-position="' + n + '"]').click()
    await vi.waitFor(() => expect(ui.get('.kb-reader-menu')).toBeNull())
  }
  const groups = async () => [...(await menu()).querySelectorAll('[role=group]')].map(g => g.getAttribute('aria-label'))
  const marked = text => vi.waitFor(() => expect(ui.get('mark')?.textContent).toBe(text))
  ui.api.sourceWindow.mockImplementation(async ref => ({
    ...excerpt, title: ref.title, passage: ref.focus ? (ref.baseId === 'other' ? other : quote) : ref.title,
  }))
  return { ...ui, quote, other, groups, jump, marked }
}

it('jumps between quoted documents with the same name without loading intervening results', async () => {
  const { doc, get, api, opener, quote, other, groups, jump, marked } = crossDocuments()
  const openers = [...doc.querySelectorAll('.kb-quote-open')]
  expect(openers.map(b => b.querySelector('.kb-literal-doc').textContent)).toEqual(['文档 1 · Handover.pdf', '文档 3 · handover.PDF'])
  expect(openers[1].getAttribute('aria-label')).toContain('文档 3')
  expect(api.sourceWindow).not.toHaveBeenCalled()
  opener.click()
  await marked(quote)
  const select = get('.kb-source-jump')
  expect(await groups()).toEqual(['文档 1 · Handover.pdf', 'Further reading.pdf', '文档 3 · handover.PDF', 'Other archive.pdf'])
  const menu = get('.kb-reader-menu')
  const options = [...menu.querySelectorAll('[role=menuitemradio]')]
  expect(options.map(o => o.dataset.position)).toEqual(['0', '2', '1', '3', '4'])
  expect(options[0].textContent).toBe('索引块 1 · 片段 1 · 回答中的引文')
  expect(options[1].textContent).toBe('索引块 1 · 片段 2 · 检索片段')
  expect(options[3].getAttribute('aria-label')).toContain('文档 3')
  expect(menu.textContent).not.toContain(quote)
  expect(menu.outerHTML).not.toContain(first.fingerprint)
  await jump(0)
  await jump(3)
  await marked(other)
  expect(get('h3').textContent).toBe('文档 3 · handover.PDF')
  expect(get('.kb-source-steps span').textContent).toBe('本轮 4 / 5')
  expect(doc.activeElement).toBe(select)
  expect(get('.kb-source-open[aria-current=true]')).toBe(openers[1])
  expect(api.sourceWindow.mock.calls.map(([ref]) => ref.baseId)).toEqual(['kb', 'other'])
  expect(api.sourcePage).not.toHaveBeenCalled()
  get('.kb-source-reveal').click()
  await vi.waitFor(() => expect(doc.activeElement).toBe(openers[1]))
})

it('changes documents during a pending page, hides revoked choices and skips stale ranges without refetching', async () => {
  const { doc, get, api, opener, quote, other, groups, jump, marked, window } = crossDocuments()
  const delayed = Promise.withResolvers()
  api.sourcePage.mockImplementationOnce(() => delayed.promise)
  opener.click()
  await marked(quote)
  get('.kb-source-original').click()
  await vi.waitFor(() => expect(api.sourcePage).toHaveBeenCalledOnce())
  await jump(3)
  await marked(other)
  expect(api.sourcePage.mock.calls[0][1].aborted).toBe(true)
  delayed.resolve(image())
  window.fetch = vi.fn(async () => Response.json({ ok: true, value: { enabled: true, enabledBaseIds: ['kb', 'other'] } }))
  await api.setKnowledgeToggle({ enabled: true })
  await vi.waitFor(async () => expect(await groups()).not.toContain('Other archive.pdf'))
  expect(get('mark').textContent).toBe(other)
  expect(get('img')).toBeNull()
  expect(api.sourceWindow).toHaveBeenCalledTimes(2)
  api.sourceWindow.mockRejectedValueOnce(new window.SourceReadError(409))
  await jump(2)
  await vi.waitFor(() => expect(get('[role=alert]')?.textContent).toContain(zh.readerStale))
  expect(doc.activeElement).toBe(get('.kb-source-return'))
  expect(await groups()).toEqual(['Further reading.pdf', '文档 3 · handover.PDF'])
  expect(get('h3').textContent).toBe(zh.readerUntitled)
  expect(get('.kb-source-scopes')).toBeNull()
  await jump(3)
  await marked(other)
  get('.kb-source-steps button:last-child').click()
  await marked('Further reading.pdf')
  expect(api.sourceWindow.mock.calls.map(([ref]) => ref.rank)).toEqual([1, 4, 3, 4, 2])
})

it('keeps the lightweight single-document reader and returns to the local disclosure if its opener disappears', async () => {
  const refs = ['a', 'b', 'c', 'd'].map((token, index) => ({
    ...first, index, rank: index + 1, chunkId: token, fingerprint: token.repeat(64),
  }))
  const { doc, window, get } = render({ refs })
  const more = get('.kb-source-more')
  more.click()
  await vi.waitFor(() => expect(doc.querySelectorAll('.kb-source-open')).toHaveLength(4))
  const last = doc.querySelectorAll('.kb-source-open')[3]
  last.click()
  await vi.waitFor(() => expect(get('mark')).toBeTruthy())
  expect(get('.kb-source-jump')).toBeNull()
  more.click()
  await vi.waitFor(() => expect(last.isConnected).toBe(false))
  get('.kb-source-return').dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
  await vi.waitFor(() => expect(doc.activeElement).toBe(more))
})

it('distinguishes quoted ranges with a shared start and returns to the currently selected quote', async () => {
  const { short, long, marked, doc, get, api, atPage } = quoteFixture()
  const quotes = [...doc.querySelectorAll('.kb-quote-open')]
  expect(quotes).toHaveLength(2)
  expect(get('.kb-quote-caption').textContent).toContain(zh.readerLiteralHint)
  expect(doc.querySelectorAll('.kb-source-open:not(.kb-quote-open)')).toHaveLength(1)
  expect(api.sourceWindow).not.toHaveBeenCalled()
  quotes[1].click()
  await marked(long)
  const current = () => [...doc.querySelectorAll('.kb-quote-open[aria-current=true]')]
  expect(current()).toEqual([quotes[1]])
  expect(get('.kb-source-steps span').textContent).toBe('本轮 1 / 2')
  const scopes = [...doc.querySelectorAll('.kb-source-scopes button')]
  expect(scopes.map(b => b.textContent)).toEqual(['检索片段', '引文 1', '引文 2'])
  expect(scopes.map(b => b.getAttribute('aria-pressed'))).toEqual(['false', 'false', 'true'])
  scopes[2].click()
  expect(api.sourceWindow).toHaveBeenCalledOnce()
  scopes[0].click()
  await marked(passage)
  expect(current()).toEqual([])
  expect(get('.kb-source-find')).toBeTruthy()
  expect(api.sourceWindow.mock.calls.at(-1)[0].focus).toBeUndefined()
  scopes[1].focus()
  scopes[1].click()
  await marked(short)
  expect(doc.activeElement).toBe(scopes[1])
  expect(current()).toEqual([quotes[0]])
  expect(get('.kb-source-find')).toBeNull()
  get('.kb-source-steps button:last-child').click()
  await marked(passage)
  expect(get('.kb-source-scopes')).toBeNull()
  get('.kb-source-steps button:first-child').click()
  await marked(short)
  expect(current()).toEqual([quotes[0]])
  expect(api.sourcePage).not.toHaveBeenCalled()
  get('.kb-source-original').click()
  await atPage(3)
  const start = first.start + passage.indexOf(short)
  expect(api.sourcePage.mock.calls[0][0].focus).toEqual({ start, end: start + short.length })
  get('.kb-source-return').click()
  await vi.waitFor(() => expect(doc.activeElement).toBe(quotes[0]))
})

it('discards an older PDF result when switching to a whole passage, and removes the controls on revocation', async () => {
  const { api, get, opener, marked, short, window, doc } = quoteFixture({ two: false, locale: en })
  const pending = Promise.withResolvers()
  api.sourcePage.mockImplementationOnce(() => pending.promise)
  opener.click()
  await marked(short)
  expect(get('.kb-source-scopes button:last-child').textContent).toBe(en.readerLiteral)
  get('.kb-source-original').click()
  await vi.waitFor(() => expect(api.sourcePage).toHaveBeenCalledOnce())
  const select = get('.kb-source-scopes button')
  select.focus()
  select.click()
  await marked(passage)
  expect(api.sourcePage.mock.calls[0][1].aborted).toBe(true)
  pending.resolve(image())
  await new Promise(resolve => window.requestAnimationFrame(resolve))
  expect(get('img')).toBeNull()
  expect(get('mark').textContent).toBe(passage)
  window.fetch = vi.fn(async () => Response.json({ ok: true, value: { enabled: false, enabledBaseIds: [] } }))
  await api.setKnowledgeToggle({ enabled: false })
  await vi.waitFor(() => expect(get('.kb-source-scopes')).toBeNull())
  expect(get('mark')).toBeNull()
  expect(doc.activeElement).toBe(get('.kb-source-return'))
})

it('does not label repeated text, a bare rank or a model-authored link as a matching quote', async () => {
  const repeated = passage + '\n' + passage
  const ref = { ...first, displayStart: 0, end: first.start + repeated.length }
  const { get, open } = render({ refs: [ref], delivered: repeated, reply: '“Handover on May 10.” [1](https://example.invalid)' })
  expect(get('.kb-quote-open')).toBeNull()
  expect(get('.kb-quote-caption')).toBeNull()
  expect(get('a')).toBeNull()
  await open()
  expect(get('.kb-source-scopes')).toBeNull()
})

it('disambiguates other passages from the quoted document with the original chunk number', async () => {
  const other = { ...second, title: first.title, docId: first.docId, index: 5 }
  const { get, api } = render({ refs: [{ ...first, displayStart: 0 }, other], locale: zh,
    delivered: passage, reply: '“Handover on May 10.”' })
  const plain = get('.kb-source-open:not(.kb-quote-open)')
  expect(plain.textContent).toContain('索引块 6')
  expect(plain.getAttribute('aria-label')).toContain('索引块 6')
  expect(api.sourceWindow).not.toHaveBeenCalled()
})

it('treats focus from raw turn metadata as a plain result until the reply matches it', async () => {
  const focus = { start: first.start, end: first.start + 19 }
  const ref = { ...first, focus, displayStart: 0 }
  const { open, get, api, atPage } = render({ refs: [ref], delivered: passage, reply: 'See [1].' })
  await open()
  expect(get('.kb-quote-open')).toBeNull()
  expect(get('.kb-source-body').textContent).not.toContain(en.readerLiteralHint)
  expect(get('.kb-source-find')).toBeTruthy()
  expect(api.sourceWindow.mock.calls[0][0].focus).toBeUndefined()
  expect(ref.focus).toBe(focus)
  get('.kb-source-original').click()
  await atPage(3)
  expect(get('.kb-source-relocate').textContent).toBe(en.readerBackToPassage)
})

it('keeps ordinary results visible without claiming a unique match beyond the text budget', async () => {
  const delivered = passage + ' '.repeat(131_072)
  const { open, get } = render({ refs: [{ ...first, displayStart: 0 }], delivered, reply: '“Handover on May 10.”' })
  await open()
  expect(get('.kb-quote-open')).toBeNull()
  expect(get('.kb-source-scopes')).toBeNull()
})

it('omits a redundant scope switch when the quote covers the entire returned passage', async () => {
  const text = 'Handover on May 10.'
  const ref = { ...first, displayStart: 0, end: first.start + text.length }
  const { open, get, api } = render({ refs: [ref], delivered: text, data: { ...excerpt, passage: text }, reply: '“' + text + '”' })
  await open()
  expect(get('.kb-quote-open').getAttribute('aria-current')).toBe('true')
  expect(get('.kb-source-scopes')).toBeNull()
  expect(api.sourceWindow).toHaveBeenCalledOnce()
})

it('uses only recorded pages, sends zero-based requests and restores the exact quote rather than the first page', async () => {
  const focus = { start: first.start, end: first.start + 19 }
  const { doc, api, get, open, atPage } = render({ refs: [{ ...first, displayStart: 0 }], locale: zh,
    delivered: passage, reply: '“' + passage.slice(0, 19) + '”',
    data: { ...excerpt, passage: passage.slice(0, 19), pages: [0, 0, -1, 2, 1.2] } })
  await open()
  const pages = [...doc.querySelectorAll('.kb-recorded-pages button')]
  expect(pages.map(b => b.textContent)).toEqual(['原文第 1 页', '原文第 3 页'])
  get('.kb-source-excerpt').click()
  expect(api.sourceWindow).toHaveBeenCalledOnce()
  expect(api.sourcePage).not.toHaveBeenCalled()
  pages[0].click()
  await atPage(1)
  expect(get('.kb-source-prev').disabled).toBe(true)
  expect(get('.kb-source-box')).toBeNull()
  expect(get('.kb-source-relocate').textContent).toBe(zh.readerBackToQuote)
  get('.kb-source-relocate').click()
  await atPage(3)
  expect(get('.kb-source-box')).toBeTruthy()
  get('.kb-source-original').click()
  get('.kb-source-relocate').click()
  expect(api.sourcePage.mock.calls.map(([ref, , n]) => [ref.focus, n])).toEqual([[focus, 0], [focus, undefined]])
})

it('preserves the chosen paragraph and zoom during manual navigation and resets them for the next source', async () => {
  const { doc, api, get, open, atPage } = render({ refs: [first, second] })
  await open()
  get('.kb-source-find summary').click()
  get('.kb-source-find button:last-child').click()
  await atPage(3)
  expect(doc.activeElement).toBe(get('.kb-source-original'))
  get('.kb-source-body [aria-pressed=false]').click()
  await vi.waitFor(() => expect(get('.kb-source-page').style.width).toBe('200%'))
  get('.kb-source-next').click()
  await atPage(4)
  expect(get('.kb-source-next').disabled).toBe(true)
  expect(get('.kb-source-page').style.width).toBe('200%')
  expect(get('.kb-source-relocate').textContent).toBe(en.readerBackToPassage)
  get('.kb-source-relocate').click()
  await atPage(3)
  expect(get('.kb-source-page').style.width).toBe('200%')
  expect(api.sourcePage.mock.calls.map(([, , n]) => n)).toEqual([undefined, 3, undefined])
  for (const [ref] of api.sourcePage.mock.calls) expect(ref.focus).toEqual({ start: first.start + passage.indexOf('Cedar'), end: first.end })
  get('.kb-source-steps button:last-child').click()
  await vi.waitFor(() => expect(get('mark')).toBeTruthy())
  get('.kb-source-original').click()
  await atPage(3)
  expect(api.sourcePage.mock.calls.at(-1)[0]).toEqual(second)
  expect(get('.kb-source-page').style.width).toBe('100%')
})

it.each([{ pages: [] }, { pages: [0, 1, 2, 3] }])('does not offer PDF rendering for a text-only source ($pages)', async ({ pages }) => {
  const { api, get, open } = render({ data: { ...excerpt, pages, hasPdf: false } })
  await open()
  expect(get('.kb-source-original')).toBeNull()
  expect(get('.kb-recorded-pages button')).toBeNull()
  if (pages.length) {
    expect(get('details.kb-recorded-pages').open).toBe(false)
    expect(get('.kb-recorded-pages').textContent).toContain('Source page 4')
  } else expect(get('.kb-recorded-pages')).toBeNull()
  expect(api.sourcePage).not.toHaveBeenCalled()
})

it('aborts superseded reads, drops late pages and returns focus to the invoking turn after Escape', async () => {
  const { api, doc, get, open, opener, window } = render({ refs: [first, second] })
  const pending = Promise.withResolvers()
  api.sourcePage.mockImplementationOnce(() => pending.promise)
  await open()
  get('.kb-source-original').click()
  await vi.waitFor(() => expect(api.sourcePage).toHaveBeenCalledOnce())
  const signal = api.sourcePage.mock.calls[0][1]
  get('.kb-source-original').click()
  api.sourceWindow.mockResolvedValueOnce({ ...excerpt, title: 'Next source', passage: 'Other words', pages: [] })
  get('.kb-source-steps button:last-child').click()
  await vi.waitFor(() => expect(get('mark')?.textContent).toBe('Other words'))
  expect(signal.aborted).toBe(true)
  pending.resolve(image())
  await new Promise(resolve => window.requestAnimationFrame(resolve))
  expect(get('h3').textContent).toBe('Next source')
  expect(get('.kb-recorded-pages')).toBeNull()
  expect(get('img')).toBeNull()
  expect(api.sourcePage).toHaveBeenCalledOnce()
  get('.kb-source-return').dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
  await vi.waitFor(() => expect(doc.activeElement).toBe(opener))
  expect(get('dialog')).toBeNull()
})

it('clears a rendered page, metadata and controls on scope removal, even while focused on the page', async () => {
  const { api, doc, get, open, atPage, window } = render()
  await open()
  get('.kb-source-original').click()
  await atPage(3)
  get('.kb-source-viewport').focus()
  window.fetch = vi.fn(async () => Response.json({ ok: true, value: { enabled: false, enabledBaseIds: [] } }))
  await api.setKnowledgeToggle({ enabled: false })
  await vi.waitFor(() => expect(get('[role=alert]')?.textContent).toContain(en.readerMissing))
  expect(doc.activeElement).toBe(get('.kb-source-return'))
  expect(get('img')).toBeNull()
  expect(get('.kb-source-original')).toBeNull()
  expect(get('h3').textContent).toBe(en.readerUntitled)
  expect(get('.kb-source-error button')).toBeNull()
})

it('keeps an in-flight PDF hidden when the enabled library changes before its response arrives', async () => {
  const { api, get, open, window } = render()
  const pending = Promise.withResolvers()
  api.sourcePage.mockImplementationOnce(() => pending.promise)
  await open()
  get('.kb-recorded-pages button:first-child').click()
  await vi.waitFor(() => expect(api.sourcePage).toHaveBeenCalledOnce())
  window.fetch = vi.fn(async () => Response.json({ ok: true, value: { enabled: true, enabledBaseIds: ['other'] } }))
  await api.setKnowledgeToggle({ enabled: true })
  expect(api.sourcePage.mock.calls[0][1].aborted).toBe(true)
  pending.resolve(image(0))
  await new Promise(resolve => window.requestAnimationFrame(resolve))
  expect(get('[role=alert]').textContent).toContain(en.readerMissing)
  expect(get('img')).toBeNull()
  expect(get('mark')).toBeNull()
  expect(get('.kb-recorded-pages')).toBeNull()
  expect(get('.kb-source-original')).toBeNull()
})

it('retries a busy preview on the requested page but stops on a changed revision', async () => {
  const { api, get, open, window } = render()
  api.sourcePage.mockRejectedValueOnce(new window.SourceReadError(429)).mockRejectedValueOnce(new window.SourceReadError(409))
  await open()
  get('.kb-recorded-pages button:last-child').click()
  await vi.waitFor(() => expect(get('[role=alert]')?.textContent).toContain(en.readerBusy))
  get('.kb-source-error button').click()
  await vi.waitFor(() => expect(get('[role=alert]')?.textContent).toContain(en.readerStale))
  expect(api.sourcePage.mock.calls.map(([, , n]) => n)).toEqual([2, 2])
  expect(get('.kb-source-error button')).toBeNull()
  expect(get('.kb-source-original')).toBeNull()
})

it('keeps exact excerpt offsets when previewing Markdown and never executes embedded markup', async () => {
  const before = '# Notes\n\n'
  const text = '## Setup\n\n<img src="x"> & example'
  const { get, open, api } = render({ locale: zh, data: { ...excerpt, title: 'Notes.md', index: 1,
    before, passage: text, after: '\n\n## Next', hasPdf: false, pages: [] } })
  await open()
  expect(get('.kb-source-text [role=heading]').textContent).toBe('# Notes')
  expect(get('mark [role=heading]').getAttribute('aria-level')).toBe('2')
  expect(get('mark').textContent).toBe(text)
  expect(get('img')).toBeNull()
  get('.kb-source-modes button:last-child').click()
  await vi.waitFor(() => expect(get('.kb-source-text').dataset.format).toBe('raw'))
  expect(get('.kb-source-text').textContent).toBe(before + text + '\n\n## Next')
  expect(get('.kb-source-text [role=heading]')).toBeNull()
  expect(api.sourceWindow).toHaveBeenCalledOnce()
})

it('scopes Ctrl+F to the reader, ignores obsolete results and returns to the excerpt with Escape', async () => {
  const { window, doc, api, get, open, opener } = render()
  const pending = Promise.withResolvers()
  const key = (el, key, ctrlKey = false) => el.dispatchEvent(new window.KeyboardEvent('keydown', {
    key, ctrlKey, cancelable: true, bubbles: true,
  }))
  const slice = { start: 0, text: 'Welcome', total: 7, partial: false, reconstructed: false }
  api.sourceText = vi.fn(async (_source, options) => {
    if (options.query === 'lost') return pending.promise
    if (options.query) return { ...slice, highlight: [0, 4], matches: 1, occurrence: 0 }
    return slice
  })
  await open()
  opener.focus()
  expect(key(opener, 'f', true)).toBe(true)
  const back = get('.kb-source-return')
  back.focus()
  expect(key(back, 'f', true)).toBe(false)
  await vi.waitFor(() => expect(get('.kb-document-bar input')).toBeTruthy())
  const field = get('.kb-document-bar input')
  const enter = value => {
    Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set.call(field, value)
    field.dispatchEvent(new window.Event('input', { bubbles: true }))
  }
  await vi.waitFor(() => expect(doc.activeElement).toBe(field))
  enter('lost')
  await vi.waitFor(() => expect(api.sourceText.mock.calls.at(-1)[1]).toEqual({ query: 'lost' }))
  const signal = api.sourceText.mock.calls.at(-1)[2]
  enter('Welc')
  await vi.waitFor(() => expect(get('.kb-document-body mark')?.textContent).toBe('Welc'))
  expect(signal.aborted).toBe(true)
  pending.resolve({ ...slice, text: 'wrong source' })
  await new Promise(resolve => window.requestAnimationFrame(resolve))
  expect(get('.kb-document-body').textContent).not.toContain('wrong source')
  key(field, 'Escape')
  await vi.waitFor(() => expect(get('.kb-document-bar input')).toBeNull())
  key(get('.kb-document-body'), 'Escape')
  await vi.waitFor(() => expect(get('.kb-document-body')).toBeNull())
  expect(get('mark').textContent).toBe(passage)
})

it('copies only the visible selection and reports denied clipboard access', async () => {
  const { window, get, open } = render({ data: { ...excerpt, before: 'Earlier. ', after: ' Later.', index: 0 } })
  const writeText = vi.fn().mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error('denied'))
  Object.defineProperty(window.navigator, 'clipboard', { value: { writeText } })
  await open()
  expect(writeText).not.toHaveBeenCalled()
  get('.kb-source-copy').click()
  await vi.waitFor(() => expect(get('[role=status]').textContent).toBe(en.readerCopied))
  expect(writeText).toHaveBeenCalledWith(passage)
  get('.kb-source-copy').click()
  await vi.waitFor(() => expect(get('[role=status]').textContent).toBe(en.readerCopyError))
  expect(get('mark').textContent).toBe(passage)
})

it('accepts only valid one-based PDF jumps and lets Escape cancel an edit before closing', async () => {
  const { get, window, open, atPage, api } = render()
  await open()
  get('.kb-source-original').click()
  await atPage(3)
  const input = get('.kb-source-paginator input')
  const submit = () => input.form.dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true }))
  input.value = '99'
  submit()
  expect(api.sourcePage).toHaveBeenCalledOnce()
  input.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
  expect(input.value).toBe('3')
  input.value = '1'
  submit()
  await atPage(1)
  expect(api.sourcePage.mock.calls[1][2]).toBe(0)
  expect(get('.kb-source-prev').disabled).toBe(true)
})

it('remembers PDF and text positions within a turn without retaining an inactive page', async () => {
  const { doc, window, api, get, open, atPage } = render({refs:[first,second]})
  await open()
  const tabs = () => [...doc.querySelectorAll('[role=tab]')]
  expect(tabs().length).toBe(2)
  const scroll = (el, y) => {
    el.scrollTop = y
    el.dispatchEvent(new window.Event('scroll'))
  }
  scroll(get('.kb-source-body'), 218)
  tabs()[1].click()
  await vi.waitFor(() => expect(tabs()[1].getAttribute('aria-selected')).toBe('true'))
  await vi.waitFor(() => expect(get('.kb-source-original')).toBeTruthy())
  get('.kb-source-original').click()
  await atPage(3)
  get('.kb-source-zoom').click()
  get('.kb-source-next').click()
  await atPage(4)
  scroll(get('.kb-source-viewport'), 333)
  tabs()[0].click()
  await vi.waitFor(() => expect(get('.kb-source-body').scrollTop).toBe(218))
  expect(get('img')).toBeNull()
  tabs()[1].click()
  await atPage(4)
  get('.kb-source-page img').dispatchEvent(new window.Event('load'))
  expect(get('.kb-source-page').style.width).toBe('200%')
  expect(get('.kb-source-viewport').scrollTop).toBe(333)
  expect(api.sourcePage.mock.calls.at(-1)[0]).toEqual(second)
  expect(api.sourcePage.mock.calls.at(-1)[2]).toBe(3)
  get('.kb-reader-tab[data-current=true] .kb-reader-close').click()
  await vi.waitFor(() => expect(tabs().length).toBe(1))
  get('.kb-source-jump').click()
  await vi.waitFor(() => expect(get('[data-position="1"]')).toBeTruthy())
  get('[data-position="1"]').click()
  await atPage(4)
  expect(tabs().length).toBe(2)
})

it('dismisses the file menu with Escape and keeps the reader mounted', async () => {
  const { doc, window, get, open, api } = render({refs:[first,second]})
  await open()
  const key = key => doc.activeElement.dispatchEvent(new window.KeyboardEvent('keydown', { key, bubbles:true, cancelable:true }))
  const trigger = get('.kb-source-jump')
  trigger.click()
  await vi.waitFor(() => expect(doc.activeElement).toBe(get('[data-position="0"]')))
  key('ArrowDown')
  expect(doc.activeElement).toBe(get('[data-position="1"]'))
  key('Escape')
  await vi.waitFor(() => expect(get('.kb-reader-menu')).toBeNull())
  expect(doc.activeElement).toBe(trigger)
  expect(get('mark').textContent).toBe(passage)
  expect(api.sourceWindow).toHaveBeenCalledOnce()
})

it('quotes only a live in-reader selection into a draft, allowing a rejected insertion to be retried', async () => {
  const input = { insertQuote: vi.fn().mockReturnValueOnce(false).mockReturnValueOnce(true), focus:vi.fn(), submit:vi.fn() }
  const { doc, window, get, open } = render({input})
  await open()
  window.Range.prototype.getBoundingClientRect = () => ({top:40,left:5,bottom:60})
  const select = el => {
    const range = doc.createRange()
    range.selectNodeContents(el)
    const sel = doc.getSelection()
    sel.removeAllRanges()
    sel.addRange(range)
    doc.dispatchEvent(new window.Event('selectionchange'))
  }
  select(get('h3'))
  expect(get('.kb-reader-ask')).toBeNull()
  select(get('mark'))
  await vi.waitFor(() => expect(get('.kb-reader-ask')).toBeTruthy())
  get('.kb-reader-ask').click()
  await vi.waitFor(() => expect(get('.kb-reader-feedback').textContent).toBe(en.readerDraftError))
  expect(input.insertQuote).toHaveBeenCalledWith(excerpt.title + '\n' + passage)
  get('.kb-reader-ask').click()
  await vi.waitFor(() => expect(get('.kb-source-viewer')).toBeNull())
  expect(input.submit).not.toHaveBeenCalled()
  expect(input.insertQuote).toHaveBeenCalledTimes(2)
})
