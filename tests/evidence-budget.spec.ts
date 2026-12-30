import { describe, expect, it, vi } from 'vitest'
import { composeContextWindow, estimateContextTokens, serializeContextWindow } from '../src/knowledge/context.js'
import { passageFocus } from '../src/knowledge/passage-focus.js'
import { compileLexicalQuery } from '../src/knowledge/lexical-query.js'
import { evidenceConstraint } from '../src/tool-knowledge/auto-retrieve-query.js'
import type { KnowledgeService } from '../src/knowledge/index.js'
import type { SearchHit, SearchResult } from '../src/knowledge/types.js'
import { buildAutoRetrieveMessage } from '../src/tool-knowledge/auto-retrieve.js'
import { displayQuery, evidenceParts, selectPassages } from '../src/tool-knowledge/evidence-passages.js'
import { linkedEvidence, linkedIdentifier } from '../src/tool-knowledge/linked-evidence.js'
import { renderAutoRetrieveHit, renderKnowledgeSearchResult } from '../src/tool-knowledge/render.js'

function hit(text: string, overrides: Partial<SearchHit> = {}): SearchHit {
  return { baseId: 'a', docId: 'doc', chunkId: 'chunk', score: 0.8, index: 3, documentTitle: 'Guide', text, ...overrides }
}

function result(query: string, ...hits: SearchHit[]): SearchResult {
  return { query, hits, total: hits.length, mode: 'lexical', reranked: false, elapsedMs: 0 }
}

function preview(value: SearchResult, maxTokens = 256) {
  return renderKnowledgeSearchResult(value, undefined, { maxTokens })
}

describe('source-preserving selection', () => {
  it('distinguishes short grammatical tokens in prose from deliberate codes', () => {
    expect(compileLexicalQuery('How did I end up choosing this material for our project?').short).toEqual([])
    expect(compileLexicalQuery('Please look up the US P2 reference in the manual').short).toEqual(['US', 'P2'])
    expect(compileLexicalQuery('up').short).toEqual(['up'])
  })

  it('checks the requested service or object separately from the place name', () => {
    const where = evidenceConstraint('在滨江学生活动中心哪里可以办理借书证？')
    expect(where('滨江学生活动中心有三层。')).toBe(false)
    expect(where('借书证请到一楼柜台办理。')).toBe(true)
    const feature = evidenceConstraint('北校区体育馆有没有给访客准备专用的储物柜？')
    expect(feature('北校区体育馆允许访客入内。')).toBe(false)
    expect(feature('北校区体育馆为访客配备储物柜。')).toBe(true)
  })

  it('does not spend the selection passes on copies of a locator', () => {
    const body = 'HD-705 维修资格细则。'.repeat(8) + '背景。'.repeat(140) + 'HD-705 维修资格细则为一级技工。'
    const text = preview(result('HD-705 维修资格', hit(body)))
    expect(text).toContain('一级技工')
    expect(text.split('HD-705').length).toBe(3)
  })

  it('matches productive English word endings without matching arbitrary substrings', () => {
    const body = 'All photo loans are documented. ' + 'Note. '.repeat(200) + 'Only postage is payable.'
    expect(preview(result('What do visitors pay for photo loans?', hit(body)))).toContain('Only postage is payable.')
    expect(displayQuery(hit('Release policy. 租赁条款。'), 'lease', ['租赁'])).toBe('租赁')
    expect(displayQuery(hit('P20 归档。续费条款。'), 'P2', ['续费'])).toBe('续费')
  })

  it('focuses on the complete identifier and a useful later occurrence in original UTF-16 offsets', () => {
    const prefix = 'İ🪴P20 维修目录。P2 编号。' + '无关项'.repeat(120)
    const text = prefix + 'P2 维修周期为七日。'
    expect(passageFocus(text, 'P2 维修周期')).toEqual({ start: prefix.length, end: prefix.length + 2 })
    const long = '123456 另一个编号。' + '备注'.repeat(300) + 'INC-123456 已关闭。'
    expect(preview(result('INC-123456', hit(long)), 128)).toContain('已关闭')
  })

  it('keeps two distant facts in source order, with remapped block offsets and partial history keys', () => {
    const a = '文本。'.repeat(135) + '鲸湾开放到九点。'
    const b = '背景。'.repeat(135) + '松林入口在东门。'
    const entry = hit(a + b, {
      sourceSpans: [a, b].map((s, i) => ({
        revision: 'r1', blockType: 'text', blockId: 'frag' + i, pageIndex: 2 + i,
        blockStart: 10, blockEnd: 10 + s.length, chunkStart: i ? a.length : 0, chunkEnd: (i ? a.length : 0) + s.length,
      })),
    })
    const query = '松林入口和鲸湾开放'
    const parts = selectPassages(evidenceParts(entry), undefined, query, 128)!
    expect(parts).toHaveLength(2)
    for (const [i, part] of parts.entries()) {
      expect(part.rendered).toContain('p.' + (3 + i) + ' text:frag' + i)
      const { text, textStart, textEnd, sourceSpans } = part.excerpt
      expect(entry.text.slice(textStart, textEnd)).toBe(text)
      for (const span of sourceSpans!) {
        expect([a, b][span.pageIndex! - 2].slice(span.blockStart - 10, span.blockEnd - 10))
          .toBe(text.slice(span.chunkStart, span.chunkEnd))
      }
    }
    const auto = renderAutoRetrieveHit(entry, 'test', query)
    expect(auto.evidenceKeys).toHaveLength(2)
    for (const key of auto.evidenceKeys) {
      const [id, start, end] = JSON.parse(key)
      expect(id).toBe('chunk')
      expect(auto.evidence).toContain(entry.text.slice(start, end))
    }
    expect(auto.anchorText).not.toContain('frag')
  })

  it('keeps table units and selected rows from the same rectangle', () => {
    const text = '| Product | USD |\n| --- | --- |\n| P20 | 150 |\n\n'
      + '| Product | EUR |\n| --- | --- |\n| P2 | 35 |\n| P21 | 105 |\n\n' + 'Background. '.repeat(200)
    const shown = preview(result('P2', hit(text)), 128)
    expect(shown).toContain('Product | EUR')
    expect(shown).toContain('P2 | 35')
    expect(shown).not.toContain('USD')
    expect(shown).not.toContain('P21')
  })

  it.each([
    ['B-2 shipping', 'Shipping', 'For B-2 shipping is free.'],
    ['Is B-2 free for schools?', 'B-2', 'B-2 is free for schools.'],
  ])('keeps the exception outside a general price table for %s', (query, row, exception) => {
    const text = '| Item | Price |\n|---|---|\n| Tax | 2 dollars |\n| ' + row + ' | 10 dollars |\n\n'
      + 'Other. '.repeat(240) + exception
    const rendered = preview(result(query, hit(text)))
    expect(rendered).toContain(exception)
    expect(rendered).toContain('Item | Price')
  })

  it('does not treat code as separate factual sentences', () => {
    const body = '~~~ts\nif (flag) {\n cleanup();\n}\n~~~'
    expect(selectPassages(evidenceParts(hit(body)), undefined, 'cleanup', 20)).toBeUndefined()
  })
})

describe('native display limits', () => {
  it('collapses identical visible intervals without merging documents, revisions or the full-context view', () => {
    const entries = [hit('An introduction.'), hit('The schedule is on the noticeboard.', { index: 4, chunkId: 'second' })]
    const chunks = entries.map(entry => ({ ...entry, id: entry.chunkId }))
    const docs = entries.map((entry, i) => ({ ...entry, contextWindow: composeContextWindow(chunks, chunks[i]) }))
    const request = result('schedule', ...docs)
    const compact = renderKnowledgeSearchResult(request)
    expect(compact).toContain('1/2 hits shown')
    expect(compact).toContain('chunkId=second; chunkIndex=4')
    expect(compact.match(/The schedule is on the noticeboard\./g)).toHaveLength(1)
    expect(renderKnowledgeSearchResult(request, undefined, { fullContext: true })).toContain('2/2 hits shown')
    for (const change of [{ docId: 'different' }, { baseId: 'different' }, { processingRevision: 'r2' }]) {
      const different = result('schedule', docs[0], { ...docs[1], ...change })
      expect(renderKnowledgeSearchResult(different)).toContain('2/2 hits shown')
    }
  })

  it('preserves an entire semantic window and the opt-in full window when they fit', () => {
    const entry = hit('Alarm raised. ' + 'Further details. '.repeat(105) + 'The gauge was replaced.')
    const chunk = { ...entry, id: entry.chunkId }
    const contextWindow = composeContextWindow([chunk], chunk)
    const canonical = serializeContextWindow(contextWindow)
    const request = result('alarm', { ...entry, contextWindow })
    expect(renderKnowledgeSearchResult(request)).not.toContain(canonical)
    expect(renderKnowledgeSearchResult(request, undefined, { fullContext: true })).toContain(canonical)
    expect(renderKnowledgeSearchResult({ ...request, mode: 'vector' })).toContain(canonical)
    expect(renderKnowledgeSearchResult({ ...request, mode: 'hybrid', hits: [{ ...request.hits[0], vectorScore: 0.9 }] }))
      .toContain(canonical)
  })

  it('reserves body space even for metadata-only queries with a long heading', () => {
    const entry = hit('Covers all orders from 8:30 until noon.', { documentTitle: 'Delivery opening hours', heading: 'Guide-'.repeat(130) })
    const chunk = { ...entry, id: entry.chunkId }
    const windowed = { ...entry, contextWindow: composeContextWindow([chunk], chunk) }
    expect(preview(result(entry.documentTitle, windowed), 128)).toContain('8:30 until noon')
    const auto = renderAutoRetrieveHit(windowed, 'Library', entry.documentTitle, 128)
    expect(auto.matchText).toContain('8:30 until noon')
    expect(auto.matchText).not.toContain('Guide-')
  })

  it('keeps the explanation after the opening keywords in a short narrative', () => {
    const body = 'The parade ended at a different gate. ' + 'Afterwards it was very quiet. '.repeat(16)
      + 'The old entrance had flooded.'
    const response = preview(result('Why did the parade end at another gate?', hit(body),
      hit('Less relevant remarks.', { docId: 'also' })), 256)
    expect(response).toContain('The old entrance had flooded.')
  })

  it('keeps valid Unicode and a total budget including warnings, IDs and continuation', () => {
    const id = '🪴'.repeat(200)
    const entry = hit('多语言🔐'.repeat(350), { documentTitle: id, heading: id, processingRevision: 'rev7' })
    const oversized = hit('not attributable', { docId: '导'.repeat(190), chunkId: '码'.repeat(190) })
    const request: SearchResult = {
      ...result('🔐', oversized, entry, ...Array.from({ length: 8 }, () => entry)),
      rerank: { configured: true, provider: 'local', model: 'test', status: 'degraded', attempted: true,
        applied: false, candidateCount: 5, error: { code: 'busy', message: id, retryable: true } },
    }
    for (const cap of [128, 129, 172, 200, 256, 399, 640, 1280, 8192]) {
      for (const text of [preview(request, cap), preview(result('中🪴'.repeat(1000)), cap)]) {
        expect(estimateContextTokens(text)).toBeLessThanOrEqual(cap)
        expect(text).not.toMatch(/[\ud800-\udfff]/u)
      }
    }
    expect(preview(request, 128)).toContain('1/10 hits shown')
    expect(preview(result('search', oversized), 128)).toContain('Increase maxTokens')
    expect(preview(result('search', oversized), 128)).not.toContain(oversized.text)
  })

  it('distinguishes a failed lane from a successful empty match', () => {
    const output = preview({
      ...result('x'.repeat(2000)),
      retrieval: { requestedMode: 'lexical', effectiveMode: 'lexical',
        lexical: { attempted: true, succeeded: false, returnedCount: 0 },
        vector: { attempted: false, succeeded: false, returnedCount: 0 } },
    }, 128)
    expect(output).toContain('Retrieval failed')
    expect(output).not.toContain('no matches')
  })
})

describe('one explicit link inside the result set', () => {
  const query = '月桥展会的展品撤场后送去哪个场馆，它在城市的哪个区域？'
  const leader = hit('月桥展会的展品撤场后转交场馆“青云馆”。')
  const target = hit('青云馆位于城市东南区域。', { docId: 'second', documentTitle: '青云馆', chunkId: 'other', score: 0.2 })
  it('requires a displayed reference and one unambiguous target in the same base', () => {
    expect(linkedEvidence(query, leader, leader.text, [target])).toBe(target)
    expect(linkedEvidence(query, leader, '', [target])).toBeUndefined()
    expect(linkedEvidence(query, leader, leader.text, [{ ...target, baseId: 'b' }])).toBeUndefined()
    expect(linkedEvidence(query, leader, leader.text, [{ ...target, text: '位于城市东南区域。' }])).toBeUndefined()
    expect(linkedEvidence(query, leader, leader.text, [target, { ...target, docId: 'third' }])).toBeUndefined()
  })
  it('reserves the final seat before a long distractor, preserving source ranks', () => {
    const text = preview(result(query, leader, hit('备注'.repeat(200), { docId: 'skip' }), target), 170)
    expect(text).toContain('东南区域')
    expect(text).not.toContain('docId=skip')
    expect(text).toContain('[3]')
  })
  it('follows an unambiguous exact key only when both sources substantiate the link', () => {
    const question = 'Which lot did the audit approve and what are its shipping rules?'
    const audit = hit('The audit approved lot QP-207.')
    const rules = hit('Shipping rules for QP-207 require signed delivery.', { docId: 'terms' })
    const join = (...hits: SearchHit[]) => linkedIdentifier(question, audit, audit.text, hits)
    expect(join(rules)?.key).toBe('QP-207')
    expect(join({ ...rules, text: rules.text.replace('207', '207A') })).toBeUndefined()
    expect(join({ ...rules, text: 'QP-207 has been approved.' })).toBeUndefined()
    expect(join({ ...rules, baseId: 'other' })).toBeUndefined()
    expect(join(rules, { ...rules, docId: 'obsolete' })).toBeUndefined()
    expect(linkedIdentifier(question, audit, 'The audit approved lot…', [rules])).toBeUndefined()
  })
  it.each([1, 2])('respects the automatic seat limit %i without making a second search', async weight => {
    const search = vi.fn(async () => ({ hits: [leader, target] }))
    const service = {
      isEnabled: () => true, getConfig: () => ({ autoRetrieve: true }),
      getConfigFor: () => ({ autoRetrieve: true, autoRetrieveWeight: weight }),
      resolveInvocationScope: () => ({ all: [{ id: 'a', name: '会展' }], enabled: [{ id: 'a', name: '会展' }] }),
      search, rerankSettings: () => undefined, warn: vi.fn(),
    } as unknown as KnowledgeService
    const response = await buildAutoRetrieveMessage(service, { id: crypto.randomUUID(), inject() {} }, query)
    expect(search).toHaveBeenCalledOnce()
    expect(response?.message.content[0].text).toContain('转交')
    expect(response?.message.content[0].text.includes('东南区域')).toBe(weight === 2)
  })
})
