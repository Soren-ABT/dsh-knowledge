import { describe, expect, it, vi } from 'vitest'
import { createAnswerCheck } from '../src/tool-knowledge/answer-check.js'
import { contradictsArithmetic } from '../src/tool-knowledge/answer-arithmetic.js'
import { createEvidenceVerifier, verifyCoverage } from '../src/knowledge/verification.js'
import { renderVerifiedBackground } from '../src/tool-knowledge/render.js'
import type { SearchHit } from '../src/knowledge/types.js'

const hits = ['蓝票换方盒。红票换圆盒。', '每只方盒装12片。'].map((text, i): SearchHit => ({
  baseId: 'local', docId: 'd' + i, chunkId: 'c' + i, documentTitle: 'private-path', index: 0, text, score: 1,
}))
const query = '蓝票换什么盒？两盒有几片？'
const facts = [{ id: 1, question: '票型对应哪种盒' }, { id: 2, question: '两盒共多少片' }]
const proofs = facts.map(({ id }) => ({ id, value: 'provider-suggestion', citations: hits.slice(0, id).map((_, i) => ({ source: i + 1, whole: true })) }))
const passages = verifyCoverage(2, hits, { complete: true, proofs }, facts)!
const rendered = renderVerifiedBackground(passages, () => 'local', true)!
const checker = createAnswerCheck(query, passages, rendered.sections)!
const first = { ids: [1], text: '换方盒。', refs: [[1, 1]] }
const second = { ids: [2], text: '两盒 2×12=24 片。', refs: [[1, 1], [2, 1]] }
const draft = { parts: [first, second], answer: 'extraneous' }

describe('end-to-end evidence dependencies', () => {
  it('binds local quotations, excluding hidden paths, proof text and free summaries', () => {
    expect(checker.prompt.user).not.toMatch(/private-path|provider-suggestion/)
    expect(rendered.text).not.toContain('provider-suggestion')
    expect(JSON.parse(checker.prompt.user).requirements[1].sources).toEqual([1, 2])
    expect(checker.check(draft)).toMatchObject({ ok: true, result: {
      answer: first.text + '\n' + second.text, citations: [{ quote: '蓝票换方盒。' }, { quote: hits[1].text }],
    } })
    const shortOnly = createAnswerCheck(query, passages, [['蓝票换方盒。'], [hits[1].text]])!
    expect(shortOnly.prompt.user).not.toContain('圆盒')
    expect(shortOnly.check({ parts: [first, { ...second, refs: [[1, 2], [2, 1]] }] }).ok).toBe(false)
  })
  it('requires all fact IDs, the bridge source, valid local sentence numbers and correct explicit arithmetic', () => {
    for (const bad of [[], [first], [first, first], [first, { ...second, ids: [2, 3] }],
      [first, { ...second, text: '2 × 12 = 22片' }], [first, { ...second, refs: [[2, 1]] }],
      ...[[1, 0], [1, '1'], [3, 1], [2, 2], [1, 1, 1]].map(ref => [first, { ...second, refs: [...second.refs, ref] }])]) {
      expect(checker.check({ parts: bad }).ok).toBe(false)
    }
    expect(checker.check({ parts: null })).toEqual({ ok: false, reason: 'abstained' })
  })
  it('binds an audit to the actual draft and rejects partial approval or an invalid revision', () => {
    const copy = structuredClone(draft)
    const audit = checker.audit(copy)
    copy.parts[0].text = 'tampered'
    expect(audit.prompt.user).not.toContain('extraneous')
    expect(audit.finish({ status: 'pass', confirmed: [1, 2] })).toStrictEqual(checker.check(draft))
    for (const confirmed of [[1], [1, 1], [1, 3], [1, '2'], null]) {
      expect(audit.finish({ status: 'pass', confirmed }).ok).toBe(false)
    }
    const incomplete = checker.audit({ parts: [first] })
    expect(incomplete.finish({ status: 'abstain' })).toEqual({ ok: false, reason: 'abstained' })
    expect(incomplete.finish({ status: 'pass', confirmed: [1, 2] }).ok).toBe(false)
    expect(incomplete.finish({ status: 'revise', confirmed: [1, 2], replacement: draft }).ok).toBe(true)
    expect(audit.finish({ status: 'revise', confirmed: [1, 2], replacement: { parts: [first] } }).ok).toBe(false)
  })
  it('retains a required sentence through expansion and rejects a different sentence in the same source', () => {
    const evidence = verifyCoverage(1, hits, {
      complete: true, proofs: [{ id: 1, value: '圆盒', citations: [{ source: 1, sentence: 2 }] }],
    }, [{ id: 1, question: '红票换什么' }])!
    const rendered = renderVerifiedBackground(evidence, () => 'local', true)!
    const check = createAnswerCheck('红票换什么', evidence, rendered.sections, rendered.origins)!
    expect(check.check({ parts: [{ ids: [1], text: '圆盒', refs: [[1, 1]] }] })).toEqual({ ok: false, reason: 'unbound' })
    expect(check.check({ parts: [{ ids: [1], text: '圆盒', refs: [[1, 2]] }] }).ok).toBe(true)
    const cropped = createAnswerCheck('红票换什么', evidence, [['红票换圆盒。']], [['蓝票换方盒。'.length]])!
    expect(JSON.parse(cropped.prompt.user).requirements[0].requiredRefs).toEqual([[1, 1]])
  })
  it('cannot expand a short proof into an unbounded chunk or combine citation schemes', () => {
    const valid = { complete: true, proofs }
    expect(verifyCoverage(2, [{ ...hits[0], text: 'x'.repeat(225) }, hits[1]], valid)).toBeUndefined()
    for (const extra of [{ sentence: 1 }, { quote: hits[0].text }, { whole: 1 }]) {
      const citations = [{ source: 1, whole: true, ...extra }]
      expect(verifyCoverage(1, hits, { complete: true, proofs: [{ ...proofs[0], citations }] })).toBeUndefined()
    }
  })
  it('restores every literal question after a flattened plan without another call', async () => {
    const reviewer = createEvidenceVerifier({ baseUrl: 'https://example.invalid', model: 'test', baseIds: ['local'] })
    const reply = (data: unknown) => new Response(JSON.stringify({ choices: [{ finish_reason: 'stop', message: { content: JSON.stringify(data) } }] }))
    const fetch = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(reply({ groups: [['a', 'b']] }))
      .mockResolvedValueOnce(reply({ complete: true, proofs }))
    try {
      const result = await reviewer.review(query, hits, () => true, new AbortController().signal)
      expect(result?.[0].facts?.map(f => f.question)).toEqual(['蓝票换什么盒', '两盒有几片'])
      expect(fetch).toHaveBeenCalledTimes(2)
    } finally {
      fetch.mockRestore()
      reviewer.dispose()
    }
  })
  it('uses bounded exact decimal arithmetic without evaluating code, dates, units or approximations', () => {
    for (const text of ['2²+1=5', '0.1+0.2=0.3', '（2+3）×4＝20', '12÷3+1=5', '10:30+15=10:45', '2/3≈0.67', '1+1=2,000', '2×10=20%', '1/4=0.25']) {
      expect(contradictsArithmetic(text), text).toBe(false)
    }
    for (const text of ['1+2=3. 4+5=8.', '0.1+0.2=0.31', '算得 2×(1+3)=7 片。', '12÷3+1=4', '1/0=0', '2+3=5=6']) {
      expect(contradictsArithmetic(text), text).toBe(true)
    }
  })
})
