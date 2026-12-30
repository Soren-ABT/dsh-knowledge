import { describe, expect, it } from 'vitest'
import { documentGrep } from '../src/knowledge/document-grep.js'
import { renderKnowledgeReadResult } from '../src/tool-knowledge/render.js'

describe('documentGrep (worker-isolated regex search)', () => {
  it('checks whole lines, bounds snippets and flags incomplete grep counts', async () => {
    const scan = (text: string, pattern: string) => documentGrep(text, pattern, false, 2, new AbortController().signal)
    const line = 'x'.repeat(5000) + 'invoice\r\n'
    expect((await scan(line, 'invoice$')).matches[0]).toMatchObject({ line: 1, charStart: 5000, charEnd: 5007 })
    expect((await scan(line, 'x$')).totalMatches).toBe(0)
    const wide = (await scan(line, '^.+$')).matches[0]!
    expect(wide.charEnd).toBe(5007)
    expect(wide.snippet.length).toBeLessThan(2200)
    expect(await scan('x\n'.repeat(50000), 'x')).toMatchObject({ totalMatches: 50000, truncated: false })
    const capped = await scan('x\n'.repeat(50001), 'x')
    expect(capped).toMatchObject({ totalMatches: 50000, truncated: true })
    expect(renderKnowledgeReadResult({ title: 'ledger', ...capped })).toContain('at least 50000')
  })

  it('rejects oversized patterns and pre-aborted signals immediately', async () => {
    await expect(documentGrep('abc', 'a'.repeat(2049), true, 10)).rejects.toThrow(/2048/)
    const controller = new AbortController()
    controller.abort(new DOMException('Stopped', 'AbortError'))
    await expect(documentGrep('abc', 'a', true, 10, controller.signal)).rejects.toMatchObject({ name: 'AbortError' })
  })

  it('bounds concurrency to 2 workers and releases slots after abort or timeout', async () => {
    const slowText = 'a'.repeat(800) + '!'
    const c1 = new AbortController()
    const c2 = new AbortController()
    const p1 = documentGrep(slowText, '^(a+)+$', false, 5, c1.signal, 5000)
    const p2 = documentGrep(slowText, '^(a+)+$', false, 5, c2.signal, 5000)
    await expect(documentGrep('hello', 'hello', false, 5)).rejects.toThrow(/busy/)
    const settle = Promise.all([
      expect(p1).rejects.toMatchObject({ name: 'AbortError' }),
      expect(p2).rejects.toMatchObject({ name: 'AbortError' }),
    ])
    c1.abort(new DOMException('cancelled-1', 'AbortError'))
    c2.abort(new DOMException('cancelled-2', 'AbortError'))
    await settle
    // Slots must be released immediately after worker teardown.
    const followUp = await documentGrep('hello world', 'world', false, 5)
    expect(followUp.totalMatches).toBe(1)
    expect(followUp.matches[0]).toMatchObject({ line: 1, charStart: 6, charEnd: 11 })
  })
})
