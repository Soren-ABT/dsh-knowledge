import { createHash } from 'node:crypto'
import { readFile, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { expect, test, vi } from 'vitest'
import { withLibrary } from './library.mjs'
import { hasLocator } from './reference.mjs'
import { viewerChecks } from './viewers.mjs'

// The live test loads TypeScript directly to supply scan transcripts. Its worker
// entry points are compiled separately and only exist in the built package.
vi.mock('node:child_process', async importOriginal => {
  const child = await importOriginal()
  const { fileURLToPath } = await import('node:url')
  const from = fileURLToPath(new URL('../../src/knowledge/embed-process.mjs', import.meta.url))
  const to = fileURLToPath(new URL('../../lib/knowledge/embed-process.mjs', import.meta.url))
  return { ...child, fork: (path, ...args) => child.fork(path === from ? to : path, ...args) }
})

async function rows(name) {
  const text = await readFile(new URL(name, import.meta.url), 'utf8')
  return text.trim().split(/\r?\n/).slice(1).map(row => row.split('\t'))
}

async function inventory() {
  const [files, questions] = await Promise.all([rows('records.tsv'), rows('record-questions.tsv')])
  const articles = files.map(([file, sha256, url, pages]) => ({ file, sha256, url, scannedPages: Number(pages) }))
  const cases = questions.map(([id, question, rubric, followUps, ...triples]) => {
    const sources = []
    for (let i = 0; i < triples.length; i += 3) {
      const [file, page, locator] = triples.slice(i, i + 3)
      sources.push({ file, page: Number(page), locator })
    }
    return { id, question, rubric, followUps: followUps.split('|'), sources }
  })
  return { articles, cases, probe: 'jurisdiction' }
}

test('the public-records trial keeps questions and grading references out of the import set', async () => {
  const { articles, cases } = await inventory()
  const files = new Set(articles.map(entry => entry.file))
  expect(files.size).toBe(11)
  for (const { file, sha256, url } of articles) {
    expect(file).toMatch(/^[\w-]+\.(pdf|html)$/)
    expect(sha256).toMatch(/^[a-f0-9]{64}$/)
    expect(new URL(url).protocol).toBe('https:')
  }
  expect(new Set(cases.map(row => row.id)).size).toBe(16)
  for (const row of cases) {
    expect(row.question && row.rubric && row.sources.length).toBeTruthy()
    for (const source of row.sources) {
      expect(files.has(source.file) && !!source.locator).toBe(true)
      expect(Number.isInteger(source.page) && (source.file.endsWith('.pdf') ? source.page > 0 : source.page === 0)).toBe(true)
    }
  }
})

// Load optional runtime modules dynamically so unit tests run cleanly even when
// optional OCR/research modules are not yet merged in this branch.
async function loadLiveModules() {
  const resolveSrc = rel => new URL(rel, import.meta.url).href
  const knowledge = await import(/* @vite-ignore */ resolveSrc('../../src/knowledge/index.ts'))
  const ovis = await import(/* @vite-ignore */ resolveSrc('../../src/knowledge/ovis.ts'))
  const research = await import(/* @vite-ignore */ resolveSrc('../../src/tool-knowledge/research.ts'))
  return {
    KnowledgeService: knowledge.KnowledgeService,
    serializeContextWindow: knowledge.serializeContextWindow,
    ovis,
    runResearch: research.runResearch,
  }
}

// Only the recognition boundary is substituted. A missing or changed scan
// must never silently receive text from another edition. Each selected scan
// is a full-document scan, so no PDF subsets are expected here.
function useCpuTranscripts(ovis, root, articles) {
  const scans = new Map(articles.filter(a => a.scannedPages).map(a => [a.sha256, a.scannedPages]))
  vi.spyOn(ovis, 'isOvisAvailable').mockReturnValue(true)
  vi.spyOn(ovis, 'ovisOcrPdfPages').mockImplementation(async bytes => {
    const hash = createHash('sha256').update(bytes).digest('hex')
    if (!scans.has(hash)) throw Error('Unexpected scan, check the edition and page coverage')
    const pages = JSON.parse(await readFile(join(root, hash + '.ocr.json'), 'utf8'))
    if (pages.length !== scans.get(hash) || pages.some((p, i) => p.page !== i + 1 || !p.text.trim()))
      throw Error('Incomplete CPU transcript')
    return pages
  })
}

const reader = { id: 'fixture', name: 'Reader', kind: 'local', groups: [], permissions: ['read'] }

// Exercise the real handle and visibility checks with a deterministic reader.
// No answer, reference file, quote or expected page enters the planner.
async function readPages(runResearch, service, question, trace) {
  const [primary, ...follow] = trace
  const requests = []
  if (/\blast page\b/i.test(question) && primary.hits.length) {
    requests.push({ title: primary.hits[0].title, page: -1, focus: question })
  }
  for (const { query, hits } of follow) {
    const title = hits[0]?.title
    if (!title?.endsWith('.pdf') || hits.filter(hit => hit.title === title).length < 4 ||
        requests.some(req => req.title === title)) continue
    requests.push({ title, page: 1, focus: query })
  }
  let visible = []
  let step = 0
  await runResearch(service, {
    question, reader, agentId: 'records-test', signal: AbortSignal.timeout(60_000), maxSteps: 10,
  }, async turn => {
    step++
    if (step === 1) return { name: 'search_library', args: { query: question, plan: [question] } }
    if (step === 2) return { name: 'search_library', args: {
      query: follow[0].query, followUps: follow.slice(1).map(row => row.query),
    } }
    visible = turn.evidence
    if (step === 3 && visible[0]?.text.endsWith('…')) {
      requests.push({ title: visible[0].title, focus: question })
    }
    const next = requests[step - 3]
    if (next) {
      const handle = visible.find(row => row.title === next.title)
      expect(handle, next.title).toBeDefined()
      return { name: 'read_source', args: { source: handle.source, page: next.page, focus: next.focus } }
    }
    return { name: 'finish_research', args: { findings: [], gaps: ['Retrieval only.'] } }
  })
  expect(step).toBe(requests.length + 3)
  return { requests, visible }
}

function coverage(source, id, hits, follow, visible) {
  const contains = hit => hit.id === id && hasLocator(hit.text, source.locator)
  return {
    rank: hits.findIndex(contains) + 1,
    follow: follow.some(contains),
    planner: visible.some(row => row.title === source.file && hasLocator(row.text, source.locator)),
  }
}

test('a larger number in the same document cannot satisfy any retrieval stage', () => {
  const source = { file: 'estimate.pdf', locator: '20 percent' }
  const other = { id: 'doc', title: source.file, text: 'The return is 120 percent.' }
  const match = { ...other, text: 'The return is 20 percent.' }
  expect(coverage(source, 'doc', [other, match], [other], [other])).toEqual({ rank: 2, follow: false, planner: false })
  expect(coverage(source, 'doc', [other], [match], [match])).toEqual({ rank: 0, follow: true, planner: true })
})

const directory = process.env.KB_RECORDS_ROOT
test.skipIf(!directory)('retrieve public records and check both viewers without passing the target page', async () => {
  const { KnowledgeService, serializeContextWindow, ovis, runResearch } = await loadLiveModules()
  const root = resolve(directory)
  if (!process.env.KB_RECORDS_RESULT) throw Error('Set KB_RECORDS_RESULT to a new report file')
  const output = resolve(process.env.KB_RECORDS_RESULT)
  const records = await inventory()
  for (const { file, sha256 } of records.articles) {
    const bytes = await readFile(join(root, file))
    expect(createHash('sha256').update(bytes).digest('hex'), file).toBe(sha256)
  }
  const rows = []
  try {
    useCpuTranscripts(ovis, root, records.articles)
    await withLibrary(root, async ({ service, base, docs, cases, mode, home }) => {
      const { docMap, evidence } = viewerChecks({ service, docs, root, home })
      const search = async (query, trace) => {
        const result = await service.searchAuthorized(reader, { query, baseIds: [base.id], topK: 6, mode },
          { focus: false, freshPermissions: true, rerank: 'skip' })
        expect(result.retrieval?.lexical.succeeded).toBe(true)
        if (mode === 'hybrid') expect(result.retrieval.vector.succeeded).toBe(true)
        trace.push({ query, hits: result.hits.map(hit => ({
          title: hit.documentTitle, index: hit.index, page: hit.sourceSpans?.[0]?.pageIndex, preview: hit.text.slice(0, 125),
        })) })
        return result.hits.map(hit => ({
          id: hit.docId, text: hit.contextWindow ? serializeContextWindow(hit.contextWindow) : hit.text,
        }))
      }
      for (const { id, question, followUps, sources } of cases) {
        const trace = []
        const hits = await search(question, trace)
        const follow = []
        for (const query of followUps) follow.push(...await search(query, trace))
        const { requests, visible } = await readPages(runResearch, service, question, trace)
        const checks = []
        for (const source of sources) {
          const docId = docMap.get(join(root, source.file)).id
          checks.push({ ...await evidence(source), ...coverage(source, docId, hits, follow, visible) })
        }
        rows.push({ id, mode, checks, trace, requests })
      }
    }, reader, { inventory: records, plugin: KnowledgeService })
    await writeFile(output, JSON.stringify(rows, null, 2) + '\n', { flag: 'wx', mode: 0o600 })
  } finally {
    vi.restoreAllMocks()
  }
  const covered = rows.filter(r => r.checks.every(c => c.planner)).length
  const withFollowUps = rows.filter(r => r.checks.every(c => c.rank || c.follow)).length
  const direct = rows.filter(r => r.checks.every(c => c.rank)).length
  console.log({ direct, withFollowUps, covered, questions: rows.length })
  expect(rows.flatMap(r => r.checks.filter(c => !c.internal || (c.page && !c.original))
    .map(c => [r.id, c.file, c.page, c.location?.reason]))).toEqual([])
  expect(covered).toBe(rows.length)
}, 600_000)
