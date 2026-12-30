import { afterEach, expect, it, vi } from 'vitest'
import type { DocumentEvidence, DocumentProcessingInfo, ParsedBlock } from '../src/knowledge/processing-types.js'
import type { ContextChunkExcerpt } from '../src/knowledge/types.js'
import { budgetedDocumentPage, budgetedEvidence } from '../src/tool-knowledge/document-budget.js'
import { renderKnowledgeDocumentPage, renderKnowledgeEvidence } from '../src/tool-knowledge/render.js'
import * as budget from '../src/tool-knowledge/token-budget.js'

afterEach(() => { vi.restoreAllMocks() })
const count = (text: string) => [...text].length
const configure = () => vi.spyOn(budget, 'configuredCounter').mockReturnValue(count)
const processing: DocumentProcessingInfo = {
  provider: 'builtin', completeness: 'partial', revision: 'r4', artifactId: 'a', sourceHash: 'h',
  optionsFingerprint: 'o', parsedAt: 0, warnings: [{ code: 'OCR', message: 'Check the source scan.' }],
}

function excerpt(index: number, text: string): ContextChunkExcerpt {
  return {
    chunkId: 'c' + index, index, text, textStart: 0, textEnd: text.length,
    truncatedStart: false, truncatedEnd: false,
  }
}

function page(text: string) {
  return {
    readMode: 'context' as const, title: 'Manual', processing, chunkCount: 3, chunks: [], truncated: false,
    contextWindow: {
      before: [excerpt(0, 'Earlier.')], anchor: excerpt(1, text), after: [excerpt(2, 'Later.')],
      anchorChunkId: 'c1', anchorIndex: 1, hasMoreBefore: false, hasMoreAfter: false, estimatedTokens: 12,
    },
  }
}

function block(id: string, text: string): ParsedBlock {
  return { id, text, index: 0, textStart: 3100, textEnd: 3100 + text.length, type: 'text', pageIndex: 2 }
}

function evidence(...blocks: ParsedBlock[]): DocumentEvidence {
  return { documentId: 'doc', title: 'Manual', processing, blocks, assets: [], estimatedTokens: 12, truncated: false }
}

it('preserves the unconfigured renderers and ordinary chunk pagination', () => {
  vi.spyOn(budget, 'configuredCounter').mockReturnValue(undefined)
  const p = page('x'.repeat(4000)), e = evidence(block('b', p.contextWindow.anchor.text))
  expect(budgetedDocumentPage(p, { documentId: 'doc', maxTokens: 128 })).toBe(renderKnowledgeDocumentPage(p))
  expect(budgetedEvidence(e, { maxTokens: 128 })).toBe(renderKnowledgeEvidence(e))
  configure()
  const ordinary = { ...p, readMode: 'page' as const }
  expect(budgetedDocumentPage(ordinary, { documentId: 'doc' })).toBe(renderKnowledgeDocumentPage(ordinary))
})

it.each([420, undefined])('keeps a focused anchor, exact UTF-16 range and usable chunk locator at %s', maxTokens => {
  configure()
  const value = page('🧩零'.repeat(1000) + ' ST-497 ' + '🧩一'.repeat(900))
  const original = value.contextWindow.anchor
  value.contextWindow.anchor = { ...original, textStart: 72, textEnd: 72 + original.text.length, truncatedStart: true }
  const before = structuredClone(value)
  const text = budgetedDocumentPage(value, { documentId: 'doc', maxTokens, focus: 'ST-497' })
  expect(count(text)).toBeLessThanOrEqual(maxTokens ?? 1600)
  expect(text).toContain('ST-497')
  expect(text).toContain('chunkOffset=1, chunkLimit=1')
  expect(text).toContain('completeness=partial')
  expect(text).toContain('Check the source scan.')
  const [, start, end, shown] = text.match(/UTF-16 (\d+)-(\d+)\] >>> ([^\n]+)/u)!
  expect(original.text.slice(Number(start) - 72, Number(end) - 72)).toBe(shown)
  expect(text).not.toContain('\uFFFD')
  expect(value).toEqual(before)
})

it('drops distant context before the anchor and offers the first missing chunk on either side', () => {
  configure()
  const p = page('Stable text.')
  p.contextWindow.before = [excerpt(0, 'old '.repeat(400))]
  p.contextWindow.after = [excerpt(2, 'new '.repeat(400))]
  const text = budgetedDocumentPage(p, { documentId: 'doc', maxTokens: 420 })
  expect(text).toContain('>>> Stable text.')
  expect(text).toContain('chunkOffset=0')
  expect(text).toContain('chunkOffset=2')
  expect(text).not.toContain('complete context window')
})

it('continues inside the first displayed block, without skipping to the later service cursor', () => {
  configure()
  const content = '汉字🧩abc'.repeat(150)
  let offset = 12
  while (offset < content.length) {
    const end = Math.min(content.length, offset + 420)
    const data = evidence(block('part', content.slice(offset, end)))
    const value = end < content.length ? { ...data, truncated: true, next: { blockId: 'part', blockOffset: end } } : data
    const before = structuredClone(value)
    const text = budgetedEvidence(value, { maxTokens: 390, blockOffset: offset, blockId: 'part', revision: 'r4', pageIndex: 2 })
    expect(count(text)).toBeLessThanOrEqual(390)
    expect(text).toContain('[warning OCR: Check the source scan.]')
    expect(text).not.toContain('\uFFFD')
    const marker = text.match(/revision="r4", pageIndex=2, blockId="part", blockOffset=(\d+)/u)
    const next = marker ? Number(marker[1]) : content.length
    expect(next).toBeGreaterThan(offset)
    expect(text.split('type=text]\n')[1].split('\n\n[')[0]).toBe(content.slice(offset, next))
    expect(value).toEqual(before)
    offset = next
  }
})

it('uses block-relative offsets across a boundary and retains the default hard limit', () => {
  configure()
  const value = evidence(block('first', 'DONE'), block('second', '🪶'.repeat(2300)))
  const text = budgetedEvidence(value, { blockId: 'first', blockOffset: 42 })
  expect(count(text)).toBeLessThanOrEqual(1600)
  expect(text).toContain('DONE')
  const emitted = text.split('type=text]\n').at(-1)!.split('\n\n[')[0]
  expect(text).toContain('blockId="second", blockOffset=' + emitted.length)
  expect(text).not.toContain('complete evidence selection')
})

it('never invents completeness or an unusable cursor for stale, missing or oversized metadata', () => {
  configure()
  const value = evidence(block('abc', 'first'))
  expect(budgetedEvidence(value, {})).toContain('[end of available evidence selection]')
  expect(budgetedEvidence(value, { revision: 'old' })).toContain('Search again')
  expect(budgetedEvidence({ ...value, processing: undefined }, {})).toContain('No structured processing metadata')
  expect(budgetedEvidence({ ...value, truncated: true }, {})).toContain('Increase maxTokens')
  for (const text of [
    budgetedEvidence(value, { maxTokens: 128 }),
    budgetedDocumentPage(page('first'), { maxTokens: 128, documentId: 'doc' }),
  ]) {
    expect(text).toContain('Increase maxTokens')
    expect(count(text)).toBeLessThanOrEqual(128)
    expect(text).not.toContain('complete')
  }
})

it('budgets optional citations inside budgetedDocumentPage, omits dropped neighbours, and skips retry fallback', () => {
  configure()
  const citations = new Map([
    [0, { label: 'Manual.pdf, p. 1', href: 'http://127.0.0.1:3097/knowledge/documents/doc/raw?inline=1&chunk=c0&processingRevision=r4#page=1' }],
    [1, { label: 'Manual.pdf, p. 2', href: 'http://127.0.0.1:3097/knowledge/documents/doc/raw?inline=1&chunk=c1&processingRevision=r4#page=2' }],
    [2, { label: 'Manual.pdf, p. 3', href: 'http://127.0.0.1:3097/knowledge/documents/doc/raw?inline=1&chunk=c2&processingRevision=r4#page=3' }],
  ])

  // Dropped neighbour chunks must be omitted from the trailer and total tokens must stay <= maxTokens.
  const dropped = page('Stable anchor.')
  dropped.contextWindow.before = [excerpt(0, 'old '.repeat(300))]
  dropped.contextWindow.after = [excerpt(2, 'new '.repeat(300))]
  const withDropped = budgetedDocumentPage(dropped, { documentId: 'doc', maxTokens: 520, citations })
  expect(count(withDropped)).toBeLessThanOrEqual(520)
  expect(withDropped).toContain('>>> Stable anchor.')
  expect(withDropped).toContain('Cite each passage with its supplied link.')
  expect(withDropped).toContain('[chunk 1] [Manual.pdf, p. 2]')
  expect(withDropped).not.toContain('[chunk 0] [Manual.pdf, p. 1]')
  expect(withDropped).not.toContain('[chunk 2] [Manual.pdf, p. 3]')

  // Cropped anchor still fits anchor citation strictly within maxTokens.
  const cropped = page('alpha '.repeat(200) + 'TARGET-99 ' + 'omega '.repeat(200))
  const withCropped = budgetedDocumentPage(cropped, { documentId: 'doc', maxTokens: 520, focus: 'TARGET-99', citations })
  expect(count(withCropped)).toBeLessThanOrEqual(520)
  expect(withCropped).toContain('TARGET-99')
  expect(withCropped).toContain('[chunk 1] [Manual.pdf, p. 2]')
  expect(withCropped).not.toContain('[chunk 0] [Manual.pdf, p. 1]')
  expect(withCropped).not.toContain('[chunk 2] [Manual.pdf, p. 3]')

  // retry(count, limit) never gets citations appended (tight budget or empty truncated anchor).
  const tight = budgetedDocumentPage(page('first'), { documentId: 'doc', maxTokens: 128, citations })
  expect(tight).toContain('Increase maxTokens')
  expect(count(tight)).toBeLessThanOrEqual(128)
  expect(tight).not.toContain('Cite each passage')
  expect(tight).not.toContain('Manual.pdf')

  const emptyTruncated = page('')
  emptyTruncated.contextWindow.anchor = { ...emptyTruncated.contextWindow.anchor, truncatedEnd: true }
  const retried = budgetedDocumentPage(emptyTruncated, { documentId: 'doc', maxTokens: 600, citations })
  expect(retried).toContain('Increase maxTokens')
  expect(retried).not.toContain('Cite each passage')
  expect(retried).not.toContain('Manual.pdf')
})
