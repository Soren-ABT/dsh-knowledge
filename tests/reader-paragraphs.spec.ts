import { describe, expect, it } from 'vitest'
import type { SourceReference } from '../src/knowledge/source-reference.js'
import { pageChoices } from '../src/ui/client/reader-paragraphs.js'

function source(body: string): SourceReference {
  return { baseId: 'b', docId: 'd', chunkId: 'a', rank: 4, index: 2, title: 'A', start: 19,
    end: 19 + body.length, fingerprint: '0'.repeat(64) }
}

describe('manual PDF paragraph choices', () => {
  it('retains UTF-16 positions, non-ASCII space, blank lines, tabs and wrapped content', () => {
    const pieces = ['01 🌉 Special regulations.', 'Full text\nwith line wrap.', '  该记录在 2026 年 1 月起生效。  ']
    const body = pieces.join('\r\n \t\r\n')
    const s = source(body)
    const entries = pageChoices(s, body)
    expect(entries.map(p => p.n)).toEqual([1, 2, 3])
    expect(entries.map(p => body.slice(p.start - s.start, p.end - s.start))).toEqual(pieces.map(p => p.trim()))
  })
  it('never widens a quote, guesses on repeat, or follows a mismatched range', () => {
    const tiny = 'One unique line.'
    const body = tiny + '\n\n' + tiny + '\n\n8'
    const s = source(body)
    expect(pageChoices(s, body)).toEqual([])
    const clear = body + '\n\nThe exact amount is $19.'
    const c = source(clear)
    expect(pageChoices(c, clear).map(p => p.n)).toEqual([4])
    expect(pageChoices({ ...c, focus: { start: 19, end: 37 } }, clear)).toEqual([])
    expect(pageChoices(s, clear)).toEqual([])
  })
  it('keeps selections bounded and never makes the preview text the lookup key', () => {
    const body = 'a'.repeat(72) + '🌉abc' + '\n\n' + '1'.repeat(2049)
    const s = source(body)
    const entries = pageChoices(s, body)
    expect(entries).toHaveLength(1)
    expect(entries[0].label.endsWith('🌉…')).toBe(true)
    expect(entries[0].end).toBe(s.start + 77)
    const many = Array.from({ length: 13 }, (_, i) => 'Full line with index ' + i).join('\n\n')
    expect(pageChoices(source(many), many)).toEqual([])
    expect(pageChoices(source('one line here'), 'one line here')).toEqual([])
  })
})
