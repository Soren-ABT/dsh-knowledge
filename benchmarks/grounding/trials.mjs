// Local, opt-in component test. Exercise the shipped planner, search, quote
// validation and citation endpoints without spending a live user's credits.
// The interactive Harness and the durable queue have separate acceptance gates.
import { build } from 'esbuild'
import { existsSync } from 'node:fs'
import { appendFile, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { join, relative, resolve, sep } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { withLibrary } from './library.mjs'
import { norm } from './reference.mjs'

const repository = fileURLToPath(new URL('../../', import.meta.url))

async function loadPlanner() {
  const plannerPath = fileURLToPath(new URL('../../deploy/planner.mjs', import.meta.url))
  if (!existsSync(plannerPath)) {
    throw Error(
      'Live generation trials require deploy/planner.mjs and the citation/research runtime modules (PR 1, PR 5, and PR 7).'
    )
  }
  const mod = await import(pathToFileURL(plannerPath).href)
  if (typeof mod.planner !== 'function') {
    throw Error('deploy/planner.mjs does not export a planner function.')
  }
  return mod.planner
}

// Compile a test entrypoint using the same Markdown and Python loaders as
// build.mjs, keeping the public plugin exports unchanged.
async function researchApi() {
  const requiredModules = [
    'src/knowledge/citations.ts',
    'src/tool-knowledge/research-scheduler.ts',
    'src/tool-knowledge/research-checkpoint.ts',
    'src/tool-knowledge/research.ts',
    'src/tool-knowledge/research-tool.ts',
    'src/tool-knowledge/knowledge-skill.ts',
  ]
  const missing = requiredModules.filter(rel => !existsSync(join(repository, rel)))
  if (missing.length) {
    throw Error(
      'Live generation trials require the PR 1/5/7 runtime and deploy modules. Missing: ' + missing.join(', ')
    )
  }
  const dir = await mkdtemp(join(repository, '.kb-build-probe-'))
  try {
    const outfile = join(dir, 'probe.mjs')
    await build({
      stdin: {
        contents: "export {parseOriginalSourceUrl} from './src/knowledge/citations.ts';" +
          "export {ResearchScheduler} from './src/tool-knowledge/research-scheduler.ts';" +
          "export {researchCheckpoint} from './src/tool-knowledge/research-checkpoint.ts';" +
          "export {runResearch} from './src/tool-knowledge/research.ts';" +
          "export {modelDecisions, render, answerFindings} from './src/tool-knowledge/research-tool.ts';" +
          "export {knowledgeSkill} from './src/tool-knowledge/knowledge-skill.ts';",
        resolveDir: repository,
      },
      bundle: true, packages: 'external', format: 'esm', platform: 'node',
      loader: { '.md': 'text', '.py': 'text' }, outfile,
    })
    return await import(pathToFileURL(outfile).href)
  } finally { await rm(dir, { recursive: true, force: true }) }
}

async function checkSource({ service, home }, api, finding) {
  const href = finding.citation.match(/\]\(([^)\n]+)\)/)?.[1]
  const target = href && api.parseOriginalSourceUrl(href, service.citationOrigin())
  const base = { source: finding.source, internal: false, original: null }
  if (!target || target.documentId !== finding.documentId || target.chunkId !== finding.chunkId || !target.excerpt) return base
  const { chunkId, excerpt, pageIndex: page } = target
  const doc = service.getDocumentHeader(finding.documentId)
  const chunk = service.getChunk(chunkId, false)
  if (!chunk || chunk.docId !== doc.id || target.processingRevision !== chunk.processingRevision) return base
  const path = relative(home, doc.sourcePath).split(sep).join('/')
  const file = path.startsWith('drive/') ? path : doc.title
  const text = await service.getCitationText(doc.id, { chunkId, excerpt, page })
  const range = text.focus
  const actual = range ? text.text.slice(range.start - text.start, range.end - text.start) : ''
  const result = { ...base, file, literal: finding.quote, internal: !!actual && !text.approximate && norm(actual) === norm(finding.quote) }
  if (!/\.pdf$/i.test(doc.title)) return result
  const view = await service.getCitationView(doc.id, chunkId, undefined, undefined, AbortSignal.timeout(15000),
    page, undefined, excerpt)
  const image = view.boxes.length && await service.getDocumentPageImage(doc.id, view.page, view.revision, AbortSignal.timeout(15000))
  return { ...result, page: view.page + 1, rects: view.boxes, original: !!image?.png?.length && view.page === page }
}

async function synthesize(config, question, report, api) {
  const res = await fetch(config.origin + '/v1/chat/completions', {
    method: 'POST', redirect: 'error', signal: AbortSignal.timeout(300000),
    headers: { authorization: 'Bearer ' + (await readFile(config.tokenFile, 'utf8')).trim(), 'content-type': 'application/json' },
    body: JSON.stringify({
      model: config.model, stream: false, max_tokens: 8192,
      messages: [
        { role: 'system', content: 'You are a knowledge base retrieval system. Answer only from the verified research findings. State only gaps that prevent answering the question. Use the supplied [S1] style reference next to each factual statement.\n' + api.knowledgeSkill },
        { role: 'user', content: question + '\n\nLibrary results\n' + api.render(report, undefined, false) },
      ],
    }),
  })
  if (!res.ok) throw Error('Answer HTTP status ' + res.status)
  const choice = (await res.json()).choices?.[0]
  const answer = choice?.message?.content?.split('</think>').at(-1)?.trim()
  if (choice?.finish_reason !== 'stop' || !answer || /<think>/i.test(answer)) throw Error('Incomplete answer')
  return answer
}

async function run({ id, question }, library, api, planner, config, log) {
  const { service, base, scheduler } = library
  const start = performance.now()
  const timeline = []
  const calls = []
  const decision = api.modelDecisions(planner(config), { provider: 'private-router', model: config.model })
  const time = () => Math.round(performance.now() - start)
  const report = await api.runResearch(service, {
    question, agentId: 'test-' + id, baseIds: [base.id], maxSteps: 16, signal: service.serviceSignal,
    ...(reader && { reader, placement: 'indexer' }),
    // Reuse the indexer's per-call watchdog and validate each checkpoint.
    // The trial is deliberately stateless across cases and has no ledger.
    schedule: (signal, request, authorize) => scheduler.request(signal, request, sample => calls.push(sample), authorize),
    checkpoint: { deadline: 0, save: state => api.researchCheckpoint.parse(state) },
    progress(_preview, step) {
      if (!step) return
      timeline.push({ at: time(), ...step })
      console.error(id, time(), step.kind, step.kind === 'retry' ? step.response.slice(0, 150) : '')
    },
  }, decision)
  const researchMs = time()
  const checks = []
  const findings = api.answerFindings(report)
  for (const finding of findings) {
    try { checks.push(await checkSource(library, api, finding)) }
    catch (error) { checks.push({ source: finding.source, failed: error.name }) }
  }
  const record = { id, question, report: { ...report, findings }, timeline, calls, checks, researchMs, viewerMs: time() - researchMs }
  await log({ ...record, stage: 'research' })
  if (report.status === 'unavailable') return { id, stage: 'unavailable' }
  const answer = await synthesize(config, question, report, api)
  const cited = [...new Set([...answer.matchAll(/\[(S\d+)\]/g)].map(m => m[1]))]
  return { id, stage: 'answer', elapsedMs: time(), answer, cited,
    unresolved: cited.filter(key => !findings.some(row => row.source === key)) }
}

const [root, output, ...ids] = process.argv.slice(2)
const topics = process.env.KB_TRIAL_TOPICS === '1'
const reader = process.env.KB_TRIAL_READER === '1'
  ? { id: 'fixture', name: 'Fixture reader', kind: 'local', groups: [], permissions: ['read'] }
  : undefined
const config = {
  origin: process.env.KB_TRIAL_ORIGIN, tokenFile: process.env.KB_TRIAL_TOKEN_FILE, model: process.env.KB_TRIAL_MODEL,
}
if (!root || !output || !ids.length || new Set(ids).size !== ids.length ||
    !/^http:\/\/127\.0\.0\.1:[0-9]+$/.test(config.origin ?? '') || !config.tokenFile || !config.model)
  throw Error('Specify fixture, fresh log, unique case IDs and a local trial configuration.')
const planner = await loadPlanner()
const api = await researchApi()
await writeFile(output, '', { flag: 'wx', mode: 0o600 })
const log = record => appendFile(output, JSON.stringify(record) + '\n')
await withLibrary(resolve(root), async ({ service, base, cases, mode, home, model: encoder, reranker }) => {
  // No member of the scoring inventory is passed to research or synthesis.
  const prompts = new Map(cases.map(({ id, question }) => [id, { id, question }]))
  if (ids.some(id => !prompts.has(id))) throw Error('Unknown question ID')
  const scheduler = new api.ResearchScheduler(1)
  await log({ stage: 'start', corpus: topics ? 'topics' : 'mixed', mode, encoder, reranker, reader: !!reader, model: config.model, ids, schedule: 'per-call' })
  let consecutiveFailures = 0
  for (const id of ids) {
    console.error(id, 'start')
    try {
      const result = await run(prompts.get(id), { service, base, home, scheduler }, api, planner, config, log)
      await log(result)
      consecutiveFailures = result.stage === 'unavailable' ? consecutiveFailures + 1 : 0
    } catch (error) {
      await log({ id, stage: 'failed', reason: error.name })
      consecutiveFailures++
    }
    if (consecutiveFailures >= 3) {
      throw Error('Three consecutive trials could not produce answers. Check the local service before continuing.')
    }
  }
}, reader, { topics })
