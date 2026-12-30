import { describe, expect, it } from 'vitest'
import {
  readerBatch, readerInputs, readingText, readSupport, reviewEvidence, sameReaderSource,
} from '../src/knowledge/answerability.js'
import { screenEvidence } from '../src/knowledge/evidence-support.js'
import { quantityConstraint } from '../src/knowledge/quantity-evidence.js'
import {
  pooledMargin, readerFeatures, readerMargin, readerScore, readerWindows,
} from '../src/knowledge/reader-calibration.js'
import type { ContextChunkExcerpt, SearchHit, SearchResult } from '../src/knowledge/types.js'

const note: SearchHit = {
  chunkId: 'a', baseId: 'b', docId: 'd', index: 0, text: '渡口的班次由港务处安排。',
  documentTitle: '交通', score: 1,
}
function page(query: string, text = note.text): SearchResult {
  return { query, hits: [{ ...note, text }], mode: 'lexical', reranked: false, total: 1, elapsedMs: 0 }
}

describe('local reader windows and calibration', () => {
  it('uses a bounded first window for each source and spends the last slot on the more distinct window', () => {
    const tok = { encode: (s: string) => ({ ids: Array(Number(s)).fill(7) as number[] }) }
    const jobs = readerBatch(tok, '10', ['505', '1300'])!
    expect(jobs.map(job => job.owner)).toEqual([0, 1, 1])
    for (const job of jobs) {
      expect(job.row).toHaveLength(512)
      expect(job.row.slice(0, job.from)).toEqual([0, ...Array(10).fill(7), 2, 2])
      expect(job.row.at(-1)).toBe(2)
    }
    expect(readerBatch(tok, '193', ['1'])).toBeUndefined()
    expect(readerBatch(tok, '1', ['0'])).toBeUndefined()
    expect(readerBatch(tok, '0', ['1'])).toBeUndefined()
  })

  it('prioritizes uncommon anchors over repeated boilerplate and covers a second query aspect', () => {
    const tokens = [...Array(20).fill(5), ...Array(20).fill(6), 7, 8, 9, ...Array(10).fill(6)]
    const offsets = readerWindows([5, 7, 8, 9], tokens, 12)
    expect(offsets).toHaveLength(2)
    expect(tokens.slice(offsets[0], offsets[0] + 12)).toContain(8)
    expect(tokens.slice(offsets[1], offsets[1] + 12)).toContain(5)
    expect(readerWindows([5], [5, 6], 2)).toEqual([0])
    expect(() => readerWindows([5], tokens, 0)).toThrow('Invalid reader window')
    for (let size = 1; size <= 12; size++) for (let len = 1; len <= 44; len++) {
      const selected = readerWindows([5, 7], tokens.slice(0, len), size)
      expect(new Set(selected).size).toBe(len > size ? 2 : 1)
      expect(selected.every(v => v >= 0 && v <= Math.max(0, len - size))).toBe(true)
    }
  })

  it('pools independently per source and is invariant to duplicated windows', () => {
    expect(pooledMargin([10000, 10000])).toBe(10000)
    expect(pooledMargin([-10000, -10002])).toBeCloseTo(-10000 + Math.log((1 + Math.exp(-2)) / 2), 8)
    expect(pooledMargin([.2, -8])).toBeLessThan(0)
    expect(() => pooledMargin([])).toThrow()
    expect(() => pooledMargin([1, Number.NaN])).toThrow()
    const x = readerFeatures([2, 99, 1, 4, 11], [1, 88, 2, 5, 9], 2, 4, 2)
    expect(x[0]).toBe(6)
    for (const q of ['渡口的班次', 'Who runs the ferry?']) {
      const one = readerMargin(q, note.text, x)
      expect(Number.isFinite(one)).toBe(true)
      expect(readerScore(q, note.text, [x, x]).margin).toBeCloseTo(one, 12)
    }
    const score = (value: number) => readerScore('渡口的班次', note.text, [x], [value]).margin
    expect(score(6)).toBeGreaterThan(score(-6))
    expect(readerScore('渡口的班次', note.text, [x], [6, 6]).margin).toBeCloseTo(score(6), 12)
    expect(() => readerScore('渡口的班次', note.text, [x], [Infinity])).toThrow()
  })

  it('does not treat malformed inputs as negative decisions', async () => {
    expect(() => readerFeatures([0, 2], [1, 2], 1, 2, 0)).toThrow()
    expect(() => readerFeatures([0, Number.NaN], [1, 2], 1, 2, 1)).toThrow()
    expect(() => readerFeatures([0, 1], [1, 2], .5, 2, 2)).toThrow()
    await expect(readSupport('first-relative', 'test', ['p'])).rejects.toThrow('absolute directory')
    await expect(readSupport('different-relative', 'test', ['p'])).rejects.toThrow('absolute directory')
    await expect(readSupport('relative', 'test', Array(4).fill('p'))).rejects.toThrow('passage count')
  })
})

describe('reader eligibility and provenance', () => {
  it('checks compact Han requests while skipping open-ended and linked work', () => {
    expect(readerInputs(page('渡口运营单位'))).toHaveLength(1)
    for (const query of ['为什么渡口要停运？', '比较两个渡口的服务', '谁修建的？造价多少？', '请总结渡口沿革',
      '大雾停航以后，原本准备去外地的旅客应该到哪一个窗口办理退票？']) {
      expect(readerInputs(page(query))).toEqual([])
    }
    expect(readerInputs({ ...page('渡口运营单位'), pairRanked: true })).toEqual([])
    expect(readerInputs({ ...page('渡口运营单位'), hits: [{ ...note, hop: {
      viaChunkId: 'other', focus: '码头', kind: 'name', scoreKind: 'lexical_relevance',
    } }] })).toEqual([])
  })

  it('retains explicit constraints even when a reader is configured', async () => {
    for (const r of [
      page('AB-12 几点开门？', 'AB-123 每天七点开门。'),
      page('“红港”限重多少公斤？', '红港每天共两班。'),
      page('码头联系电话是多少？', '码头联系电话在服务台，服务台有 2 个。'),
      page('码头邮箱地址是多少？', '码头邮箱地址登记在 2020 年的名册里。'),
      page('What time does the ferry leave on Friday?', 'The ferry leaves on Monday at 9:00.'),
    ]) {
      expect(screenEvidence(r, true).status).toBe('insufficient')
      await expect(reviewEvidence(r, 'invalid-path', () => r.hits)).resolves.toBeUndefined()
    }
    expect(screenEvidence(page('码头联系电话是多少？', '码头联系电话 12345。')).status).toBe('candidate')
    expect(screenEvidence(page('When did the lighthouse open?', 'The lighthouse opened in the 1880s.'), true).status).toBe('candidate')
    expect(screenEvidence(page('What happens when the ferry stops?', 'The platform closes when the ferry stops.'), true).status).toBe('candidate')
    expect(screenEvidence(page('When did the ferry stop?', 'The ferry stops at the platform.'), true).status).toBe('insufficient')
  })

  it('matches kilometres in prose and tables without losing other length units', () => {
    const query = '河道的长度是多少公里？'
    const check = quantityConstraint(query)!
    for (const unit of ['公里', '千米', '米', '厘米', '公分', '毫米', '微米', 'km', 'm', 'cm', 'mm', 'μm']) {
      expect(check('河道的长度是 12 ' + unit + '。')).toBe(true)
    }
    expect(check('| 河道 | 长度（公里） |\n| 西段 | 12 |')).toBe(true)
    expect(check('河道有 12 个码头。')).toBe(false)
    expect(check('河道的长度是 12 公米。')).toBe(false)
    for (const reader of [true, false]) {
      expect(screenEvidence(page(query, '河道的长度为十二公里。'), reader).status).toBe('candidate')
      expect(screenEvidence(page(query, '河道的长度未公布。'), reader).status).toBe('insufficient')
    }
  })

  it('compares source bindings even when replacement text looks identical', () => {
    const part = (chunkId: string, index: number): ContextChunkExcerpt => ({
      chunkId, index, text: note.text, textStart: 0, textEnd: note.text.length,
      truncatedStart: false, truncatedEnd: false,
    })
    const window = {
      anchorChunkId: 'a', anchorIndex: 0, before: [], anchor: part('a', 0), after: [part('b', 1)],
      estimatedTokens: 24, hasMoreBefore: false, hasMoreAfter: false,
    }
    const current = { ...note, contextWindow: window }
    expect(sameReaderSource(current, structuredClone(current))).toBe(true)
    for (const fresh of [
      { ...current, docId: 'another' }, { ...current, processingRevision: 'new' },
      { ...current, contextWindow: { ...window, after: [part('renamed', 1)] } },
      { ...current, contextWindow: { ...window, after: [{ ...part('b', 1), textStart: 1 }] } },
    ]) {
      expect(readingText(fresh)).toBe(readingText(current))
      expect(sameReaderSource(current, fresh)).toBe(false)
    }
  })

  it('checks cancellation before touching a model', async () => {
    const r = page('渡口运营单位')
    const controller = new AbortController()
    controller.abort()
    await expect(reviewEvidence(r, 'invalid', () => r.hits, controller.signal)).rejects.toMatchObject({ name: 'AbortError' })
  })
})
