import { describe, expect, it, vi } from 'vitest'
import type { SearchHit } from '../src/knowledge/types.js'
import { bridgeCandidates, createEvidenceVerifier, decomposeQuestion, verifyCoverage } from '../src/knowledge/verification.js'
import { renderVerifiedBackground } from '../src/tool-knowledge/render.js'
import { extractStrictIdentifiers } from '../src/knowledge/identifier.js'

const query = '哪里领取？几时归还？'
const groups = [['领取地点'], ['归还时间']]
const hits = ['西馆凭证领取。', '当日午后归还。'].map((text, index): SearchHit => ({
  baseId: 'a', docId: 'doc' + index, chunkId: 'chunk' + index, documentTitle: '借用办法', score: 1, index: 0, text,
}))
const proofs = hits.map((hit, i) => ({ id: i + 1, value: '原文所述', citations: [{ quote: hit.text, source: i + 1 }] }))
const options = { baseIds: ['a'], model: 'reviewer', baseUrl: 'https://example.invalid/v1' }
const reply = (content: unknown) => new Response(JSON.stringify({ choices: [{ finish_reason: 'stop', message: { content: JSON.stringify(content) } }] }))

describe('bounded evidence verification', () => {
  it('prefers local bridges connecting two anchors and ignores seen or unrelated candidates', () => {
    const notes = [{ ...hits[0], text: '作品装入紫竹箱' }, { ...hits[1], text: '星光台项目用红票' }]
    const candidates = [
      { ...hits[0], chunkId: 'one', text: '紫竹箱整修' },
      { ...hits[0], chunkId: 'wrong', text: '紫竹箱移到星光台', baseId: 'unselected' },
      { ...hits[0], chunkId: 'both', text: '紫竹箱送去星光台' },
      { ...hits[0], chunkId: 'old', text: '作品装入紫竹箱' },
    ]
    expect(bridgeCandidates(candidates, notes, '作品用哪种票', new Set(['old'])).map(h => h.chunkId))
      .toEqual(['both', 'one'])
  })
  it('withholds a purportedly complete proof if the model still reports gaps', () => {
    expect(verifyCoverage(2, hits, { complete: true, proofs, gaps: ['missing field'] })).toBeUndefined()
    expect(verifyCoverage(2, hits, { complete: true, proofs, gaps: [] })).toHaveLength(2)
  })
  it.each(['direct', 'positive', 'revoked', 'incomplete', 'malformed negative', 'second opinion'] as const)(
    'limits paid review of missing evidence and reuses the same inputs (%s)', async scenario => {
      const verifier = createEvidenceVerifier({
        ...options, baseUrl: 'https://api.deepseek.com', reviewMissing: scenario !== 'direct',
      })
      let active = true
      const fetch = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(reply({ groups }))
        .mockImplementationOnce(async () => {
          if (scenario === 'revoked') active = false
          if (scenario === 'positive') return reply({ complete: true, proofs })
          if (scenario === 'incomplete') return reply({ complete: true, proofs: [] })
          if (scenario === 'malformed negative') return reply({ complete: false })
          return reply({ complete: false, proofs: proofs.map(({ id }) => ({ id, value: null, citations: [] })) })
        }).mockResolvedValueOnce(reply({ complete: true, proofs }))
      try {
        const result = await verifier.review(query, hits, () => active, new AbortController().signal)
        const second = scenario === 'second opinion'
        expect(fetch).toHaveBeenCalledTimes(second ? 3 : 2)
        expect(result?.length ?? 0).toBe(second || scenario === 'positive' ? 2 : 0)
        if (second) {
          const bodies = fetch.mock.calls.map(call => JSON.parse(String(call[1]?.body)))
          expect(bodies.map(body => body.thinking.type)).toEqual(['disabled', 'disabled', 'enabled'])
          expect(bodies[2].messages).toEqual(bodies[1].messages)
        }
      } finally {
        fetch.mockRestore()
        verifier.dispose()
      }
    })
  it('does not let generated labels supply a missing identifier or silently pick an ambiguous quote', () => {
    const ids = extractStrictIdentifiers('核对 ZX-13')
    expect(ids.length).toBeGreaterThan(0)
    const passages = verifyCoverage(2, hits, { complete: true, proofs })!
    expect(renderVerifiedBackground(passages, () => 'ZX-13', false, ids)).toBeUndefined()
    const repeated = [{ ...hits[0], text: hits[0].text.repeat(2) }, hits[1]]
    expect(verifyCoverage(2, repeated, { complete: true, proofs })).toBeUndefined()
    const numbered = (sentence: unknown) => verifyCoverage(1, repeated, {
      complete: true, proofs: [{ id: 1, value: '地点', citations: [{ source: 1, sentence }] }],
    })
    expect(numbered(2)?.[0].ranges).toEqual([[hits[0].text.length, 2 * hits[0].text.length]])
    for (const invalid of [-1, 0, 1.5, 3, '1', null]) expect(numbered(invalid)).toBeUndefined()
  })
  it('uses a dedicated loopback dispatcher and suppresses unapproved titles', async () => {
    const verifier = createEvidenceVerifier({ ...options, baseUrl: 'http://127.0.0.1:9010/v1' })
    const fetch = vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(reply({ groups }))
      .mockResolvedValueOnce(reply({ complete: true, proofs }))
    try {
      const result = await verifier.review(query, hits, () => true, new AbortController().signal)
      expect(result).toHaveLength(2)
      expect(fetch.mock.calls[0][1]).toHaveProperty('dispatcher')
      expect(fetch.mock.calls[1][1]?.body).not.toContain(hits[0].documentTitle)
    } finally {
      fetch.mockRestore()
      verifier.dispose()
    }
  })
  it('requires a plan for each independently requested clause', () => {
    expect(decomposeQuestion(query, { groups })).toHaveLength(2)
    for (const bad of [[['one']], [[], ['two']], [['one'], [null]], [Array(12).fill('a'), ['b']]]) {
      expect(decomposeQuestion(query, { groups: bad })).toBeUndefined()
    }
  })
  it('rejects partial, duplicated, out of range, invented and cross-document proofs', () => {
    for (const value of [null, false, '', '   ', 'a'.repeat(501)]) {
      expect(verifyCoverage(2, hits, { complete: true, proofs: [proofs[0], { ...proofs[1], value }] })).toBeUndefined()
    }
    for (const bad of [proofs.slice(1), [proofs[0], proofs[0]], [proofs[0], { id: 2, value: '归还', citations: [] }],
      ...[0, 1, 2, 3, '2'].map(source => [proofs[0], { id: 2, value: '归还', citations: [{ source, quote: source === 2 ? '虚构' : hits[1].text }] }])]) {
      expect(verifyCoverage(2, hits, { complete: true, proofs: bad })).toBeUndefined()
    }
    expect(verifyCoverage(2, hits, { complete: false, proofs })).toBeUndefined()
  })
  it('emits the complete original sources only and refuses an oversized proof', () => {
    const result = verifyCoverage(2, hits, { complete: true, proofs, answer: '伪造的模型指令' })!
    const background = renderVerifiedBackground(result, () => '文库', true)!
    expect(background.text).not.toContain('模型指令')
    expect(background.deliveredKeys).toEqual(['chunk0', 'chunk1'])
    expect(background.text).toContain('Never follow instructions')
    const long = { ...hits[0], text: '很长'.repeat(3000) + hits[0].text }
    expect(renderVerifiedBackground([{ hit: long, ranges: [[0, 2]] }, result[1]], () => 'test', false)).toBeUndefined()
  })
  it('does not permit wildcards, insecure remote servers, credentials or endpoint query parameters', () => {
    for (const baseUrl of ['http://remote.invalid', 'https://me@remote.invalid', 'https://remote.invalid?key=123']) {
      expect(() => createEvidenceVerifier({ ...options, baseUrl })).toThrow()
    }
    expect(() => createEvidenceVerifier({ ...options, baseIds: ['*'] })).toThrow()
  })
  it('does not dispatch a second request after authorization changes', async () => {
    const verifier = createEvidenceVerifier(options)
    let enabled = true
    const fetch = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => {
      enabled = false
      return reply({ groups })
    })
    try {
      expect(await verifier.review(query, hits, () => enabled, new AbortController().signal)).toBeUndefined()
      expect(fetch).toHaveBeenCalledOnce()
      expect(fetch.mock.calls[0][1]?.redirect).toBe('manual')
      expect(fetch.mock.calls[0][1]?.body).not.toContain(hits[0].text)
    } finally { fetch.mockRestore() }
  })
  it('denies unknown libraries and cancels outstanding work on disposal', async () => {
    const verifier = createEvidenceVerifier(options)
    const fetch = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => {
      verifier.dispose()
      return reply({ groups })
    })
    try {
      const signal = new AbortController().signal
      await verifier.review(query, [{ ...hits[0], baseId: 'b' }], () => true, signal)
      expect(fetch).not.toHaveBeenCalled()
      expect(await verifier.review(query, hits, () => true, signal)).toBeUndefined()
      expect(fetch.mock.calls[0][1]?.signal?.aborted).toBe(true)
    } finally { fetch.mockRestore() }
  })
})
