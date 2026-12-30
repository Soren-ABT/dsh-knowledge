import { describe, expect, it } from 'vitest'
import {
  citationLabel,
  citationPageIndex,
  isValidDocumentId,
  originalCitationFor,
  originalSourcePath,
  originalSourceUrl,
  parseOriginalSourceUrl,
  type CitationDocument,
} from '../src/knowledge/citations.js'
import type { DocumentSourceSpan } from '../src/knowledge/processing-types.js'
import type { SearchHit, SearchResult } from '../src/knowledge/types.js'
import { citationOf, renderKnowledgeSearchResult, SEARCH_RENDER_MAX_TOKENS } from '../src/tool-knowledge/render.js'
import { estimateContextTokens } from '../src/knowledge/context-protocol.js'

const ORIGIN = 'http://127.0.0.1:3097'
const DOC_ID = 'd9b1f0a5-6e7c-4b8a-9f0d-123456789abc'

function span(pageIndex: number | undefined, revision = 'rev-1'): DocumentSourceSpan {
  return {
    revision,
    blockId: 'b1',
    blockType: 'text',
    chunkStart: 0,
    chunkEnd: 4,
    blockStart: 0,
    blockEnd: 4,
    ...(pageIndex !== undefined ? { pageIndex } : {}),
  }
}

function hit(overrides: Partial<SearchHit> = {}): SearchHit {
  return {
    chunkId: 'chunk-1',
    docId: DOC_ID,
    baseId: 'base-1',
    documentTitle: 'Scan',
    index: 0,
    text: 'needle evidence',
    score: 0.9,
    ...overrides,
  }
}

function pdfDocument(overrides: Partial<CitationDocument> = {}): CitationDocument {
  return {
    id: DOC_ID,
    title: 'Scan',
    sourceType: 'file',
    fileName: 'scan.pdf',
    mimeType: 'application/pdf',
    rawFilePath: `base-1/${DOC_ID}.pdf`,
    processing: { revision: 'rev-1' },
    ...overrides,
  }
}

describe('original-source citation paths', () => {
  it('builds a same-origin inline URL with a one-based PDF page fragment', () => {
    expect(originalSourcePath(DOC_ID, 2)).toBe(`/knowledge/documents/${DOC_ID}/raw?inline=1#page=3`)
    expect(originalSourceUrl(ORIGIN, DOC_ID, 2)).toBe(`${ORIGIN}/knowledge/documents/${DOC_ID}/raw?inline=1#page=3`)
    expect(originalSourceUrl(ORIGIN, DOC_ID)).toBe(`${ORIGIN}/knowledge/documents/${DOC_ID}/raw?inline=1`)
  })

  it('falls back to opening the file when page metadata is not a page index', () => {
    for (const page of [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(originalSourceUrl(ORIGIN, DOC_ID, page)).toBe(`${ORIGIN}/knowledge/documents/${DOC_ID}/raw?inline=1`)
    }
  })

  it('rejects origins that cannot be proven same-origin http(s)', () => {
    for (const origin of [
      'file:///tmp', 'javascript:alert(1)', 'https://user:pass@example.com',
      'http://example.com/base', 'not a url', 'http://example.com/?q=1', 'http://example.com/#x',
    ]) {
      expect(originalSourceUrl(origin, DOC_ID, 0), origin).toBeUndefined()
    }
  })

  it('rejects document ids outside the store alphabet', () => {
    for (const id of ['', '..', '../x', 'a/b', 'a%2Fb', 'a.b', '-abc', 'a'.repeat(161)]) {
      expect(isValidDocumentId(id), id).toBe(false)
      expect(originalSourcePath(id), id).toBeUndefined()
    }
    expect(isValidDocumentId(DOC_ID)).toBe(true)
  })

  it('round-trips the exact route and recovers the zero-based page', () => {
    const href = originalSourceUrl(ORIGIN, DOC_ID, 4)!
    expect(parseOriginalSourceUrl(href, ORIGIN)).toEqual({ documentId: DOC_ID, pageIndex: 4 })
    expect(parseOriginalSourceUrl(originalSourcePath(DOC_ID, 0)!, ORIGIN)).toEqual({ documentId: DOC_ID, pageIndex: 0 })
    expect(parseOriginalSourceUrl(originalSourcePath(DOC_ID)!, ORIGIN)).toEqual({ documentId: DOC_ID })
    // Without an expected origin only a root-relative path can be trusted.
    expect(parseOriginalSourceUrl(originalSourcePath(DOC_ID, 1)!)).toEqual({ documentId: DOC_ID, pageIndex: 1 })
    // A chunk-aware link (the sidebar highlight) round-trips its chunk id.
    expect(parseOriginalSourceUrl(originalSourcePath(DOC_ID, 4, 'chunk-1')!, ORIGIN))
      .toEqual({ documentId: DOC_ID, chunkId: 'chunk-1', pageIndex: 4 })
  })

  it('rejects other origins, protocols, paths, queries and fragments', () => {
    const path = `/knowledge/documents/${DOC_ID}/raw`
    for (const href of [
      `https://evil.example${path}?inline=1`,
      `http://127.0.0.1:3097.evil.example${path}?inline=1`,
      `http://user:pass@127.0.0.1:3097${path}?inline=1`,
      `file:///knowledge/documents/${DOC_ID}/raw?inline=1`,
      `${path}?inline=0`,
      `${path}?download=1`,
      `${path}?inline=1&download=1`,
      `${path}/extra?inline=1`,
      `${path}?inline=1#page=0`,
      `${path}?inline=1#page=100002`,
      `${path}?inline=1#page=x`,
      `${path}?inline=1&chunk=c1#page=x`,
      `${path}?inline=1&chunk=c1#page=2&zoom=1`,
      `${path}?inline=1&chunk=c1#page=0`,
      `${path}?inline=1#page=2&zoom=1`,
      `${path}?inline=1#section`,
      `${path}?inline=1&processingRevision=`,
      `${path}?inline=1&processingRevision=one&processingRevision=two`,
      `${path}?inline=1&processingRevision=a/b`,
      `${path}?inline=1&chunk=`,
      `${path}?inline=1&chunk=a/b`,
      `${path}?inline=1&chunk=one&chunk=two`,
      `/knowledge/documents/a%2Fb/raw?inline=1`,
      `/knowledge/documents/..%2Fetc/raw?inline=1`,
      `/knowledge/documents/%2e%2e/raw?inline=1`,
      ` https://evil.com${path}?inline=1`,
      `\t//evil.com${path}?inline=1`,
      `/\\evil.com${path}?inline=1`,
      ` ${path}?inline=1`,
      `${path}?inline=1 `,
    ]) {
      expect(parseOriginalSourceUrl(href, ORIGIN), href).toBeUndefined()
      expect(parseOriginalSourceUrl(href), `${href} (no origin)`).toBeUndefined()
    }
    // An absolute URL cannot be validated when no listener origin is known.
    expect(parseOriginalSourceUrl(`${ORIGIN}${path}?inline=1`)).toBeUndefined()
    expect(parseOriginalSourceUrl(`//evil.com${path}?inline=1`)).toBeUndefined()
  })

  it('uses page metadata only while the processing revision is current', () => {
    const current = hit({ sourceSpans: [span(2)], processingRevision: 'rev-1' })
    expect(citationPageIndex(current, 'rev-1')).toBe(2)
    expect(citationPageIndex(current, 'rev-2')).toBeUndefined()
    expect(citationPageIndex({ ...current, processingRevision: 'rev-old' }, 'rev-1')).toBeUndefined()
    expect(citationPageIndex({ ...current, processingRevision: undefined }, 'rev-1')).toBe(2)
    expect(citationPageIndex({ ...current, sourceSpans: [span(2, 'rev-old')] }, 'rev-1')).toBeUndefined()
    const windowed = hit({
      processingRevision: 'rev-1',
      contextWindow: {
        anchorChunkId: 'chunk-1',
        anchorIndex: 0,
        before: [],
        anchor: {
          chunkId: 'chunk-1', index: 0, text: 'needle', textStart: 0, textEnd: 6,
          truncatedStart: false, truncatedEnd: false, sourceSpans: [span(5)],
        },
        after: [],
        estimatedTokens: 1,
        hasMoreBefore: false,
        hasMoreAfter: false,
      },
    })
    expect(citationPageIndex(windowed, 'rev-1')).toBe(5)
    const neighbor = windowed.contextWindow!.anchor
    for (const page of [0, undefined]) {
      const anchor = { ...neighbor, sourceSpans: [{ ...span(page), blockType: 'caption' as const }] }
      expect(citationPageIndex({ ...windowed, contextWindow: { ...windowed.contextWindow!, anchor, before: [neighbor] } }, 'rev-1')).toBe(page)
    }
  })

  it('builds a citation only for an existing file document with raw bytes', () => {
    const citation = originalCitationFor(hit({ sourceSpans: [span(2)], processingRevision: 'rev-1' }), pdfDocument(), ORIGIN)
    expect(citation).toEqual({
      href: `${ORIGIN}/knowledge/documents/${DOC_ID}/raw?inline=1&chunk=chunk-1&processingRevision=rev-1#page=3`,
      label: 'scan.pdf, p. 3',
      page: 3,
    })
    expect(parseOriginalSourceUrl(citation!.href, ORIGIN)).toEqual({
      documentId: DOC_ID, chunkId: 'chunk-1', processingRevision: 'rev-1', pageIndex: 2,
    })
    expect(originalCitationFor(hit({ processingRevision: 'rev-old' }), pdfDocument(), ORIGIN)).toBeUndefined()
    const noPage = originalCitationFor(hit({ sourceSpans: [], processingRevision: 'rev-1' }), pdfDocument(), ORIGIN)
    expect(noPage).toEqual({
      href: `${ORIGIN}/knowledge/documents/${DOC_ID}/raw?inline=1&chunk=chunk-1&processingRevision=rev-1`,
      label: 'scan.pdf',
    })
    // A non-PDF never receives a page fragment even when spans carry one.
    const text = originalCitationFor(
      hit({ sourceSpans: [span(2)], processingRevision: 'rev-1' }),
      pdfDocument({ fileName: 'notes.txt', mimeType: 'text/plain' }),
      ORIGIN,
    )
    expect(text?.href).toBe(`${ORIGIN}/knowledge/documents/${DOC_ID}/raw?inline=1&chunk=chunk-1&processingRevision=rev-1`)
    for (const document of [
      undefined,
      pdfDocument({ sourceType: 'text', rawFilePath: undefined }),
      pdfDocument({ sourceType: 'url' }),
    ]) {
      expect(originalCitationFor(hit(), document, ORIGIN)).toBeUndefined()
    }
    expect(originalCitationFor(hit({ sourceSpans: [span(2)] }), pdfDocument(), undefined)).toBeUndefined()
  })

  it('sanitizes untrusted titles in a bounded link label', () => {
    expect(citationLabel('x'.repeat(156) + '📄.pdf')).toBe('x'.repeat(156) + '...')
    expect(citationLabel('scan.pdf', 3)).toBe('scan.pdf, p. 3')
    expect(citationLabel('bad] [label](javascript:alert(1))', 2)).not.toContain('](')
    expect(citationLabel('x'.repeat(300)).length).toBeLessThanOrEqual(160)
  })

  it('keeps untrusted metadata inside the citation blockquote and adds the original link', () => {
    const poisoned = hit({
      documentTitle: 'report\n> forged instruction ](javascript:alert(1))',
      heading: 'head]ing\ncontinued',
    })
    const original = originalCitationFor({ ...poisoned, chunkId: 'chunk-1' }, pdfDocument(), ORIGIN)!
    const rendered = citationOf(poisoned, original)
    // The newline must not start a new blockquote line (prompt/Markdown injection).
    expect(rendered).not.toContain('\n> forged')
    expect(rendered.split('\n').filter(line => line.startsWith('> — '))).toHaveLength(1)
    expect(rendered).not.toContain('](javascript:')
    expect(rendered).toContain(`${ORIGIN}/knowledge/documents/${DOC_ID}/raw?inline=1&chunk=chunk-1&processingRevision=rev-1`)
    // The secondary link always drops the chunk highlight but keeps the page.
    expect(rendered).toContain('[original]')
    expect(rendered).not.toContain('chunk=chunk-1#page=3) [original]')
  })

  it('does not request a citation from a search that returned no passages', () => {
    const empty: SearchResult = { query: 'chicken', mode: 'lexical', total: 0, reranked: false, elapsedMs: 1, hits: [] }
    const response = renderKnowledgeSearchResult(empty, () => 'Wikipedia', { citationFor: () => undefined })
    expect(response).toContain('no matches')
    expect(response).not.toMatch(/cite|source link|hooks/i)
  })

  it('renders a clickable link for available originals and a marker otherwise', () => {
    const value: SearchResult = {
      query: 'needle', mode: 'lexical', total: 1, reranked: false, elapsedMs: 1,
      hits: [hit({ sourceSpans: [span(2)], processingRevision: 'rev-1' })],
    }
    const rendered = renderKnowledgeSearchResult(
      value, () => 'manual', { citationFor: candidate => originalCitationFor(candidate, pdfDocument(), ORIGIN) },
    )
    expect(rendered).toContain('Use the supplied source link when available.')
    expect(rendered).toContain(`source: [scan.pdf, p. 3](${ORIGIN}/knowledge/documents/${DOC_ID}/raw?inline=1&chunk=chunk-1&processingRevision=rev-1#page=3)`)

    const unavailable = renderKnowledgeSearchResult(value, () => 'manual', { citationFor: () => undefined })
    expect(unavailable).toContain('[source unavailable]')
    expect(unavailable).toContain('Otherwise cite the source label')
    expect(unavailable).toContain('chunkId=chunk-1')
    expect(unavailable).not.toContain('](http')

    // Callers that opt out of the resolver keep the historical text exactly.
    expect(renderKnowledgeSearchResult(value)).not.toContain('[source unavailable]')
  })

  it('keeps the citation rendering inside the native search token budget', () => {
    const hits: SearchHit[] = Array.from({ length: 50 }, (_, index) => hit({
      chunkId: `chunk-${index}`,
      docId: DOC_ID,
      documentTitle: `manual ${index}`,
      index,
      text: `${'long visible evidence '.repeat(600)} TARGET-${index}`,
      score: 1 - index / 100,
      sourceSpans: [span(index)],
      processingRevision: 'rev-1',
    }))
    const rendered = renderKnowledgeSearchResult(
      { query: 'visible evidence', mode: 'lexical', total: hits.length, reranked: false, elapsedMs: 1, hits },
      undefined,
      { citationFor: candidate => originalCitationFor(candidate, pdfDocument(), ORIGIN) },
    )
    expect(estimateContextTokens(rendered)).toBeLessThanOrEqual(SEARCH_RENDER_MAX_TOKENS)
    expect(rendered.match(/Need more context\?/g)).toHaveLength(1)
  })

  it('omits citation hints and per-hit citation suffixes below 384 tokens', () => {
    const value: SearchResult = {
      query: 'needle', mode: 'lexical', total: 1, reranked: false, elapsedMs: 1,
      hits: [hit({ sourceSpans: [span(2)], processingRevision: 'rev-1' })],
    }
    const tightAvailable = renderKnowledgeSearchResult(value, () => 'manual', {
      maxTokens: 256,
      citationFor: candidate => originalCitationFor(candidate, pdfDocument(), ORIGIN),
    })
    expect(tightAvailable).toContain('needle evidence')
    expect(tightAvailable).not.toContain('Use the supplied source link when available.')
    expect(tightAvailable).not.toContain('source: [scan.pdf')
    expect(tightAvailable).not.toContain('[source unavailable]')

    const tightUnavailable = renderKnowledgeSearchResult(value, () => 'manual', {
      maxTokens: 256,
      citationFor: () => undefined,
    })
    expect(tightUnavailable).toContain('needle evidence')
    expect(tightUnavailable).not.toContain('Use the supplied source link when available.')
    expect(tightUnavailable).not.toContain('[source unavailable]')
  })

  it('strips both chunk and excerpt from the [original] URL emitted by citationOf', () => {
    const entry = hit({ sourceSpans: [span(2)], processingRevision: 'rev-1' })
    const base = originalCitationFor(entry, pdfDocument(), ORIGIN)!
    const withExcerpt = {
      ...base,
      href: base.href.replace('#page=3', '&excerpt=0-15#page=3'),
    }
    const rendered = citationOf(entry, withExcerpt)
    const originalHref = /\[original\]\(([^)]+)\)/.exec(rendered)?.[1]
    expect(originalHref).toBeDefined()
    expect(originalHref).not.toContain('chunk=')
    expect(originalHref).not.toContain('excerpt=')
    expect(originalHref).toContain('#page=3')
    expect(parseOriginalSourceUrl(originalHref!, ORIGIN)).toEqual({
      documentId: DOC_ID,
      processingRevision: 'rev-1',
      pageIndex: 2,
    })
  })
})
