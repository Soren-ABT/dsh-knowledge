import { describe, expect, it } from 'vitest'
import { readFile } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'
import {
  composeContextWindow,
  estimateContextTokens,
  serializeContextWindow,
} from '../src/knowledge/context.js'
import {
  estimateContextTokens as protocolEstimate,
  serializeContextWindow as protocolSerialize,
} from '../src/knowledge/context-protocol.js'
import type { ContextChunkExcerpt, KnowledgeChunk } from '../src/knowledge/types.js'
import { estimateDocumentTokens } from '../src/knowledge/context-protocol.js'
import { attachContextWindows } from '../src/knowledge/search-context.js'
import type { Store } from '../src/knowledge/store.js'

it('preserves the estimator for all UTF-16 code units and empty stored documents', () => {
  for (let offset = 0; offset < 65536; offset += 257) {
    const text = String.fromCharCode(...Array.from({ length: 257 }, (_, i) => i + offset))
    const cjk = (text.match(/[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uac00-\ud7af]/g) ?? []).length
    expect(protocolEstimate(text)).toBe(Math.ceil(cjk / 1.5 + (text.length - cjk) / 4))
  }
  expect(estimateDocumentTokens('')).toBe(1)
  expect(protocolEstimate('')).toBe(0)
})

it('keeps the longest true overlap after many repeated prefixes', () => {
  const duplicate = 'AB'.repeat(1000)
  const left = chunk(0, duplicate + 'C' + duplicate)
  const right = chunk(1, duplicate + 'D' + duplicate)
  const result = composeContextWindow([right, left], left, { maxTokens: 10000 })
  expect(result.after[0].text).toBe('D' + duplicate)
  expect(result.after[0].textStart).toBe(duplicate.length)
  const gap = composeContextWindow([left, chunk(9, 'far')], left, { after: 2, maxTokens: 10000 })
  expect(gap.after).toEqual([])
  expect(gap.hasMoreAfter).toBe(true)
})

it('composes ordered hit windows from disjoint, unsorted ranges in one read', () => {
  const chunks = Array.from({ length: 900 }, (_, i) => chunk(i, 'paragraph ' + i))
  let reads = 0
  const store = {
    listChunksByIndexRanges() { reads++; return [...chunks].reverse() },
    getDocument() { return { baseId: 'base-1', chunkCount: chunks.length, title: 'title' } },
    getBase() { return {} },
  } as unknown as Store
  const hits = [80, 79, 800, 0, 899].map(i => ({ ...chunks[i], chunkId: chunks[i].id, score: 1 }))
  const attached = attachContextWindows(store, hits, '', 2, 1000)
  expect(reads).toBe(1)
  expect(attached).toHaveLength(hits.length)
  for (const [i, hit] of attached.entries()) {
    const anchor = chunks[hits[i].index]
    expect(hit.contextWindow).toEqual(composeContextWindow(chunks, anchor, {
      maxTokens: 1000, before: 2, after: 2, documentChunkCount: chunks.length,
    }))
  }
})

function chunk(index: number, text: string, heading = 'Guide', docId = 'doc-1'): KnowledgeChunk {
  return {
    id: `${docId}-${index}`,
    docId,
    baseId: 'base-1',
    index,
    text,
    heading,
  }
}

function sourcedChunk(index: number, text: string): KnowledgeChunk {
  return {
    ...chunk(index, text, ''),
    sourceSpans: [{
      revision: 'rev-1',
      blockId: `block-${index}`,
      blockType: 'text',
      pageIndex: index,
      chunkStart: 0,
      chunkEnd: text.length,
      blockStart: 37,
      blockEnd: 37 + text.length,
    }],
  }
}

function expectExactUnicodeExcerpt(excerpt: ContextChunkExcerpt, original: KnowledgeChunk): void {
  // Check the public UTF-16 offsets against the canonical text, without using
  // the production slicing or safety helpers to compute the expected result.
  expect(excerpt.text).toBe(original.text.slice(excerpt.textStart, excerpt.textEnd))
  expect(excerpt.textEnd - excerpt.textStart).toBe(excerpt.text.length)
  expect(excerpt.textStart).toBeGreaterThanOrEqual(0)
  expect(excerpt.textEnd).toBeLessThanOrEqual(original.text.length)
  expect(excerpt.text).not.toMatch(/[\uD800-\uDFFF]/u)
  expect(excerpt.text).not.toContain('�')
  expect(excerpt.truncatedStart).toBe(excerpt.textStart > 0)
  expect(excerpt.truncatedEnd).toBe(excerpt.textEnd < original.text.length)
  expect(excerpt.sourceSpans).toEqual(excerpt.text.length === 0 ? [] : [{
    revision: 'rev-1',
    blockId: `block-${original.index}`,
    blockType: 'text',
    pageIndex: original.index,
    chunkStart: 0,
    chunkEnd: excerpt.text.length,
    blockStart: 37 + excerpt.textStart,
    blockEnd: 37 + excerpt.textEnd,
  }])
}

describe('composeContextWindow', () => {
  it('keeps the requested row when neighbouring records repeat all of its labels', () => {
    const text = Array.from({ length: 80 }, (_, i) => '节点' + (i + 1) + '，湿度均值为' + i + '%。').join('\n')
    const anchor = sourcedChunk(0, text)
    const window = composeContextWindow([anchor], anchor, {
      before: 0, after: 0, maxTokens: 72, documentChunkCount: 1, focus: '请帮忙查节点43的湿度均值',
    })
    expect(window.anchor.text).toContain('节点43，湿度均值为42%')
    expectExactUnicodeExcerpt(window.anchor, anchor)
  })

  it('locates a concentrated technical passage beyond a repeated introduction and preserves source offsets', () => {
    const text = '相机术语和登记流程。'.repeat(160) + '参考板的相机标定参数应以联合校正结果为准。' + '其他章节。'.repeat(80)
    const anchor = sourcedChunk(0, text)
    const window = composeContextWindow([anchor], anchor, {
      before: 0, after: 0, maxTokens: 76, documentChunkCount: 1, focus: '相机的标定参数从哪份校正记录里找？',
    })
    expect(window.anchor.text).toContain('联合校正结果')
    expect(window.estimatedTokens).toBeLessThanOrEqual(76)
    expectExactUnicodeExcerpt(window.anchor, anchor)
  })

  it('centres a complete key instead of the first occurrence inside a longer name', () => {
    const text = '配置 server.worker_count_old。'.repeat(120) + '新键 server.worker_count 决定并行度。' + '其他章节。'.repeat(80)
    const anchor = sourcedChunk(0, text)
    const window = composeContextWindow([anchor], anchor, {
      before: 0, after: 0, maxTokens: 70, documentChunkCount: 1, focus: '如何修改server.worker_count的默认值',
    })
    expect(window.anchor.text).toContain('决定并行度')
    expectExactUnicodeExcerpt(window.anchor, anchor)
  })

  it('returns before, anchor and after in document order from unsorted input', () => {
    const chunks = [chunk(2, 'after'), chunk(0, 'before'), chunk(1, 'anchor')]
    const window = composeContextWindow(chunks, chunks[2], {
      before: 1,
      after: 1,
      maxTokens: 128,
      documentChunkCount: 3,
    })

    expect(window.before.map(item => item.index)).toEqual([0])
    expect(window.anchor.index).toBe(1)
    expect(window.after.map(item => item.index)).toEqual([2])
    expect(serializeContextWindow(window)).toBe('[Guide] before\n\n>>> [Guide] anchor\n\n[Guide] after')
    expect(window.estimatedTokens).toBe(estimateContextTokens(serializeContextWindow(window)))
    expect(window.hasMoreBefore).toBe(false)
    expect(window.hasMoreAfter).toBe(false)
  })

  it('stops on the first different heading unless crossHeading is enabled', () => {
    const chunks = [
      chunk(0, 'older same heading', 'A'),
      chunk(1, 'adjacent previous section', 'B'),
      chunk(2, 'anchor', 'A'),
      chunk(3, 'adjacent next section', 'B'),
      chunk(4, 'later same heading', 'A'),
    ]
    const bounded = composeContextWindow(chunks, chunks[2], { before: 3, after: 3, maxTokens: 256, documentChunkCount: 5 })
    expect(bounded.before).toEqual([])
    expect(bounded.after).toEqual([])
    expect(bounded.hasMoreBefore).toBe(true)
    expect(bounded.hasMoreAfter).toBe(true)

    const crossing = composeContextWindow(chunks, chunks[2], {
      before: 2,
      after: 2,
      crossHeading: true,
      maxTokens: 256,
      documentChunkCount: 5,
    })
    expect(crossing.before.map(item => item.index)).toEqual([0, 1])
    expect(crossing.after.map(item => item.index)).toEqual([3, 4])
  })

  it('centres an oversized anchor around a tail match and preserves relative offsets', () => {
    const text = `${'unrelated prefix '.repeat(100)}TARGET-EVIDENCE-42. ${'tail '.repeat(30)}`
    const anchor = chunk(0, text)
    const window = composeContextWindow([anchor], anchor, {
      before: 0,
      after: 0,
      maxTokens: 45,
      focus: 'TARGET-EVIDENCE-42',
      documentChunkCount: 1,
    })

    expect(window.anchor.text).toContain('TARGET-EVIDENCE-42')
    expect(window.anchor.textStart).toBeGreaterThan(0)
    expect(window.anchor.textEnd).toBeLessThanOrEqual(text.length)
    expect(window.anchor.truncatedStart).toBe(true)
    expect(window.estimatedTokens).toBeLessThanOrEqual(45)
    expect(text.slice(window.anchor.textStart, window.anchor.textEnd)).toBe(window.anchor.text)
  })

  it('falls back to the opening sentence when an oversized anchor has no focus match', () => {
    const text = `First complete sentence. Second complete sentence. ${'later material '.repeat(200)}`
    const anchor = chunk(0, text)
    const window = composeContextWindow([anchor], anchor, {
      before: 0,
      after: 0,
      maxTokens: 12,
      focus: 'a query that is absent',
      documentChunkCount: 1,
    })

    expect(window.anchor.textStart).toBe(0)
    expect(window.anchor.text).toBe('First complete sentence.')
    expect(window.anchor.text.endsWith('.')).toBe(true)
    expect(window.anchor.truncatedStart).toBe(false)
    expect(window.anchor.truncatedEnd).toBe(true)
    expect(window.estimatedTokens).toBeLessThanOrEqual(12)
  })

  it('finds a Chinese keyword inside a longer conversational focus query', () => {
    const text = `${'不相关内容。'.repeat(300)}年假政策规定可携带五天。`
    const anchor = chunk(0, text)
    const window = composeContextWindow([anchor], anchor, {
      before: 0,
      after: 0,
      maxTokens: 64,
      focus: '请问这个年假政策是什么？',
      documentChunkCount: 1,
    })

    expect(window.anchor.text).toContain('年假政策')
    expect(window.estimatedTokens).toBeLessThanOrEqual(64)
  })

  it('does not let an untrusted oversized heading consume the hard budget', () => {
    const anchor = chunk(0, `${'prefix '.repeat(100)}NEEDED-EVIDENCE`, '标题'.repeat(1_000))
    const window = composeContextWindow([anchor], anchor, {
      before: 0,
      after: 0,
      maxTokens: 45,
      focus: 'NEEDED-EVIDENCE',
      documentChunkCount: 1,
    })

    expect(window.estimatedTokens).toBeLessThanOrEqual(45)
    expect(window.anchor.text).toContain('NEEDED-EVIDENCE')
    expect(window.anchor.heading).toBeUndefined()
  })

  it.each([1, 2, 3, 4, 8, 16])('never exceeds an extreme %i-token budget', maxTokens => {
    const chunks = [
      chunk(0, '前文'.repeat(200), '极长标题'.repeat(100)),
      chunk(1, `ANCHOR-${'内容'.repeat(200)}`, '极长标题'.repeat(100)),
      chunk(2, '后文'.repeat(200), '极长标题'.repeat(100)),
    ]
    const window = composeContextWindow(chunks, chunks[1], {
      before: 1,
      after: 1,
      maxTokens,
      focus: 'ANCHOR',
      documentChunkCount: 3,
    })

    expect(window.anchorChunkId).toBe(chunks[1].id)
    expect(window.anchorIndex).toBe(1)
    expect(window.estimatedTokens).toBe(estimateContextTokens(serializeContextWindow(window)))
    expect(window.estimatedTokens).toBeLessThanOrEqual(maxTokens)
  })

  it.each([1, 2, 3, 4, 5, 8, 12, 16, 24, 40, 64])(
    'keeps focused emoji anchor excerpts and source offsets exact under a %i-token budget', maxTokens => {
      const anchor = sourcedChunk(0, `${'😀AB'.repeat(80)}FOCUS${'🧪CD'.repeat(80)}`)
      const window = composeContextWindow([anchor], anchor, {
        before: 0,
        after: 0,
        maxTokens,
        focus: 'FOCUS',
        documentChunkCount: 1,
      })

      expectExactUnicodeExcerpt(window.anchor, anchor)
      expect(serializeContextWindow(window)).not.toMatch(/[\uD800-\uDFFF]/u)
      expect(window.estimatedTokens).toBe(estimateContextTokens(serializeContextWindow(window)))
      expect(window.estimatedTokens).toBeLessThanOrEqual(maxTokens)
      if (maxTokens >= 16) expect(window.anchor.text).toContain('FOCUS')
      if (maxTokens >= 24) expect(window.anchor.text).toMatch(/😀|🧪/u)
    },
  )

  it.each([8, 12, 16, 24, 40, 64, 128])(
    'keeps head and tail neighbour excerpts and source offsets exact under a %i-token budget', maxTokens => {
      const chunks = [
        sourcedChunk(0, '🧪AB'.repeat(80)),
        sourcedChunk(1, '😀'),
        sourcedChunk(2, '🚀CD'.repeat(80)),
      ]
      const window = composeContextWindow(chunks, chunks[1], {
        before: 1,
        after: 1,
        maxTokens,
        documentChunkCount: 3,
      })

      for (const excerpt of [...window.before, window.anchor, ...window.after]) {
        expectExactUnicodeExcerpt(excerpt, chunks[excerpt.index])
      }
      expect(serializeContextWindow(window)).not.toMatch(/[\uD800-\uDFFF]/u)
      expect(window.estimatedTokens).toBe(estimateContextTokens(serializeContextWindow(window)))
      expect(window.estimatedTokens).toBeLessThanOrEqual(maxTokens)
      if (maxTokens >= 40) {
        expect(window.anchor.text).toBe('😀')
        expect(window.before).toHaveLength(1)
        expect(window.after).toHaveLength(1)
        expect(window.before[0].textStart).toBeGreaterThan(0)
        expect(window.before[0].textEnd).toBe(chunks[0].text.length)
        expect(window.after[0].textStart).toBe(0)
        expect(window.after[0].textEnd).toBeLessThan(chunks[2].text.length)
      }
    },
  )

  it('retains exact emoji and source offsets after overlap removal and budget cropping', () => {
    const overlap = '😀'.repeat(12) // 24 UTF-16 units, the overlap threshold.
    const chunks = [
      sourcedChunk(0, `${'🧪AB'.repeat(80)}${overlap}`),
      sourcedChunk(1, `${overlap}answer${overlap}`),
      sourcedChunk(2, `${overlap}${'🚀CD'.repeat(80)}`),
    ]
    const window = composeContextWindow(chunks, chunks[1], {
      before: 1,
      after: 1,
      maxTokens: 64,
      documentChunkCount: 3,
    })

    expect(window.anchor.text).toBe(chunks[1].text)
    expect(window.before).toHaveLength(1)
    expect(window.after).toHaveLength(1)
    for (const excerpt of [...window.before, window.anchor, ...window.after]) {
      expectExactUnicodeExcerpt(excerpt, chunks[excerpt.index])
    }
    expect(window.before[0].textEnd).toBe(chunks[0].text.length - overlap.length)
    expect(window.after[0].textStart).toBe(overlap.length)
    expect(window.before[0].textStart).toBeGreaterThan(0)
    expect(window.after[0].textEnd).toBeLessThan(chunks[2].text.length)
    expect(window.estimatedTokens).toBe(estimateContextTokens(serializeContextWindow(window)))
    expect(window.estimatedTokens).toBeLessThanOrEqual(64)
  })

  it('deduplicates 24+ character overlap while preserving the anchor', () => {
    const overlap = 'abcdefghijklmnopqrstuvwx' // exactly 24 characters
    const chunks = [
      chunk(0, `before-${overlap}`),
      chunk(1, `${overlap}-anchor-${overlap}`),
      chunk(2, `${overlap}-after`),
    ]
    const window = composeContextWindow(chunks, chunks[1], {
      before: 1,
      after: 1,
      maxTokens: 256,
      documentChunkCount: 3,
    })
    const rendered = serializeContextWindow(window)

    expect(window.anchor.text).toBe(chunks[1].text)
    expect(window.before[0].text).toBe('before-')
    expect(window.before[0].truncatedEnd).toBe(true)
    expect(window.after[0].text).toBe('-after')
    expect(window.after[0].truncatedStart).toBe(true)
    expect(rendered.match(new RegExp(overlap, 'g'))).toHaveLength(2)
  })

  it('keeps the canonical serialization inside the hard budget and favours near neighbours', () => {
    const chunks = [
      chunk(0, 'far before '.repeat(100)),
      chunk(1, 'near before '.repeat(80)),
      chunk(2, 'short anchor with answer'),
      chunk(3, 'near after '.repeat(80)),
      chunk(4, 'far after '.repeat(100)),
    ]
    const window = composeContextWindow(chunks, chunks[2], {
      before: 2,
      after: 2,
      maxTokens: 90,
      documentChunkCount: 5,
    })

    expect(window.estimatedTokens).toBeLessThanOrEqual(90)
    expect(window.estimatedTokens).toBe(estimateContextTokens(serializeContextWindow(window)))
    expect(window.anchor.text).toBe('short anchor with answer')
    expect(window.before.at(-1)?.index).toBe(1)
    expect(window.after[0]?.index).toBe(3)
    expect(window.hasMoreBefore).toBe(true)
    expect(window.hasMoreAfter).toBe(true)
  })

  it('ignores chunks from another document and honours explicit availability hints', () => {
    const anchor = chunk(3, 'anchor')
    const window = composeContextWindow([chunk(2, 'wrong document', 'Guide', 'doc-2'), anchor], anchor, {
      maxTokens: 128,
      hasMoreBefore: false,
      hasMoreAfter: true,
    })

    expect(window.before).toEqual([])
    expect(window.after).toEqual([])
    expect(window.hasMoreBefore).toBe(false)
    expect(window.hasMoreAfter).toBe(true)
  })
})

describe('context protocol boundary', () => {
  it('serves the pure helpers from context-protocol and re-exports them from the engine module', () => {
    // Both host entries (knowledge engine + model tools) import the protocol
    // module, so it must stay the single definition the engine re-exports.
    expect(estimateContextTokens).toBe(protocolEstimate)
    expect(serializeContextWindow).toBe(protocolSerialize)
  })

  it('keeps the estimator deterministic and CJK-aware', () => {
    expect(protocolEstimate('')).toBe(0)
    expect(protocolEstimate('abcd')).toBe(1)
    expect(protocolEstimate('中文'.repeat(10))).toBe(Math.ceil(20 / 1.5))
  })

  it('bundles only the shared context protocol into the model tools', async () => {
    const { metafile } = await build({
      absWorkingDir: fileURLToPath(new URL('../', import.meta.url)),
      entryPoints: ['src/tool-knowledge/index.ts'],
      platform: 'node', format: 'esm', packages: 'external',
      bundle: true, write: false, metafile: true,
      plugins: [{
        name: 'raw-text-assets',
        setup(pluginBuild) {
          pluginBuild.onResolve({ filter: /\?raw$/ }, args => ({
            path: resolve(args.resolveDir || dirname(args.importer), args.path.slice(0, -4)),
          }))
          pluginBuild.onLoad({ filter: /\.(?:md|py)$/ }, async args => ({
            contents: await readFile(args.path, 'utf8'),
            loader: 'text',
          }))
        },
      }],
    })
    const inputs = Object.keys(metafile.inputs)
    expect(inputs).toContain('src/knowledge/context-protocol.ts')
    expect(inputs).not.toContain('src/knowledge/context.ts')
    expect(inputs).not.toContain('src/knowledge/index.ts')
  })
})
