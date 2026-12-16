// This probe uses only the public question for search. The independent
// citation checks below use the expected passages to test both viewers.
// Neither result asserts that a generated answer is correct.
import { appendFile, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { serializeContextWindow } from '../../lib/knowledge/index.js'
import { withLibrary } from './library.mjs'
import { norm, citationSpan } from './reference.mjs'

const root = resolve(process.argv[2])
const output = resolve(process.argv[3])
await withLibrary(root, async ({ service, docs, cases, home, mode, model, reranker }) => {
  const inventory = cases.map(({ id, question, sources }) => ({
    id, question, sources: sources.map(({ file, page, locator }) => ({ file, page, locator })),
  }))
  await writeFile(output + '.expected.json', JSON.stringify(inventory), { flag: 'wx', mode: 0o600 })
  const partial = output + '.progress.jsonl'
  await writeFile(partial, '', { flag: 'wx', mode: 0o600 })
  const docMap = new Map(docs.map(doc => [doc.sourcePath, doc]))
  const cache = new Map()
  const rendered = new Set()
  const evidence = async ({ file, locator, page }) => {
    const path = join(file.startsWith('drive/') ? home : root, file)
    const doc = docMap.get(path)
    if (!doc) throw Error('Missing reference document for ' + file)
    const key = JSON.stringify([file, page, locator])
    if (cache.has(key)) return cache.get(key)
    const entry = { file, page, locator, internal: false, original: null }
    const passage = service.listChunks(doc.id).find(c => norm(c.text).includes(norm(locator)))
    if (passage) {
      const literal = citationSpan(passage.text, locator)
      if (!literal) return entry
      entry.literal = literal
      const opts = { chunkId: passage.id, quote: literal, quoteOnly: true }
      const text = await service.getCitationText(doc.id, opts)
      if (text.focus) {
        const match = text.text.slice(text.focus.start - text.start, text.focus.end - text.start)
        entry.internal = norm(match) === norm(literal)
      }
      if (page) {
        const view = await service.getCitationView(doc.id, passage.id, undefined, literal, AbortSignal.timeout(15000), page - 1)
        const pageKey = file + '|' + page
        if (view.page + 1 === page && view.revision && !rendered.has(pageKey)) {
          const image = await service.getDocumentPageImage(doc.id, view.page, view.revision, AbortSignal.timeout(15000))
          if (image?.png?.length && image.width > 0 && image.height > 0) rendered.add(pageKey)
        }
        entry.original = rendered.has(pageKey) && (view.kind === 'pdf' || view.kind === 'scan') &&
          view.page + 1 === page && view.boxes.length > 0
        entry.rects = view.boxes
        entry.location = { page: view.page + 1, boxes: view.boxes.length, kind: view.kind, reason: view.reason }
      }
    }
    cache.set(key, entry)
    return entry
  }
  const summarize = hits => hits.map(({ docId, chunkId, documentTitle, text, contextWindow }, i) => ({
    rank: i + 1, docId, chunkId, documentTitle, text: contextWindow ? serializeContextWindow(contextWindow) : text,
  }))
  const search = async query => {
    const result = await service.search({ query, topK: 8, mode })
    if (!result.retrieval?.lexical.succeeded || (model && !result.retrieval.vector.succeeded))
      throw Error('Incomplete search coverage for ' + mode + ': ' + JSON.stringify(result.retrieval))
    if (model && ((!result.rerank && result.hits.length > 1) || ['skipped', 'degraded'].includes(result.rerank?.status)))
      throw Error('Reranking unavailable during hybrid evaluation')
    return result
  }
  const rows = []
  for (const test of cases) {
    const start = performance.now()
    const { hits } = await search(test.question)
    const elapsedMs = Math.round(performance.now() - start)
    // Diagnostic second hop. Derive lookups only from the question and text
    // of its actual results, independently of the scoring references.
    const queries = new Set()
    const searches = [{ query: test.question, hits: summarize(hits) }]
    const names = [...test.question.matchAll(/\b[A-Z][a-z]{3,}\b/g)].filter(m => m.index > 0 && !/[.?!]\s*$/.test(test.question.slice(0, m.index))).map(m => m[0])
    const leads = [...hits]
    const follow = []
    if (names.length === 1) {
      const query = names[0]
      queries.add(query)
      const result = await search(query)
      leads.push(...result.hits)
      searches.push({ query, hits: summarize(result.hits) })
      follow.push(...result.hits)
    }
    for (const { text } of leads) {
      if (!names.some(name => text.includes(name))) continue
      for (const match of text.matchAll(/\b[A-Z]{2,8}[-/]\d{2,8}\b/g)) queries.add(match[0])
      for (const match of text.matchAll(/\b(?:is|called|named|under) ([A-Z][\p{L}]{2,})\b/gu)) queries.add(match[1])
    }
    for (const query of [...queries].slice(names.length === 1 ? 1 : 0, 3)) {
      const result = await search(query)
      searches.push({ query, hits: summarize(result.hits) })
      follow.push(...result.hits)
    }
    const checks = []
    for (const source of test.sources) {
      const check = await evidence(source)
      const path = join(source.file.startsWith('drive/') ? home : root, source.file)
      const includes = hit => hit.docId === docMap.get(path).id &&
        norm(hit.contextWindow ? serializeContextWindow(hit.contextWindow) : hit.text).includes(norm(source.locator))
      checks.push({ ...check, rank: hits.findIndex(includes) + 1, follow: follow.some(includes) })
    }
    const row = { id: test.id, question: test.question, mode, elapsedMs, checks }
    await appendFile(partial, JSON.stringify({ ...row, searches }) + '\n')
    rows.push(row)
  }
  await writeFile(output, JSON.stringify({ complete: true, mode, model, reranker, rows }, null, 2) + '\n', { flag: 'wx', mode: 0o600 })
  for (const group of 'AOPCGD') {
    const questions = rows.filter(r => r.id[0] === group)
    console.log(group, { cases: questions.length,
      allInTop8: questions.filter(r => r.checks.every(c => c.rank > 0)).length,
      afterFollowUp: questions.filter(r => r.checks.every(c => c.rank || c.follow)).length,
      internal: questions.filter(r => r.checks.every(c => c.internal)).length,
      pdf: questions.filter(r => r.checks.every(c => c.original)).length })
  }
})
