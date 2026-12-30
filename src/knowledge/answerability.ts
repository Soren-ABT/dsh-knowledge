import { createHash } from 'node:crypto'
import { createRequire } from 'node:module'
import { readFile, stat } from 'node:fs/promises'
import { join, isAbsolute } from 'node:path'
import { throwIfAborted } from './net.js'
import { screenEvidence } from './evidence-support.js'
import { readerFeatures, readerInRange, readerScore, readerWindows } from './reader-calibration.js'
import type { SearchHit, SearchResult } from './types.js'

// Only these pinned, local files may be opened. An optional second model
// calibrates Han-language evidence. It is never inferred from a search
// request, a remote rerank setting or an embedding cache directory.
type ModelFiles = Record<'tokenizer.json' | 'tokenizer_config.json' | 'onnx/model_quantized.onnx',
  readonly [bytes: number, digest: string]>

const readerFiles: ModelFiles = {
  'tokenizer.json': [17082734, '3a56def25aa40facc030ea8b0b87f3688e4b3c39eb8b45d5702b3a1300fe2a20'],
  'tokenizer_config.json': [1178, 'ccf223ba3d5b3cc7fa6c3bf451f3bb40557a5c92b0aa33f63d17802ff1a96fd9'],
  'onnx/model_quantized.onnx': [278655643, '7e9eb6a4b524a076b137eb976d0457378216e195b218a4d63fd6f4f694bc26cc'],
}
const rerankFiles: ModelFiles = {
  'tokenizer.json': [17098079, '48564c5c7d3fa64d85d95e65414a542385f88b0f128fd8d4163fd7a57f2be05c'],
  'tokenizer_config.json': [443, 'a1d6bc8734a6f635dc158508bef000f8e2e5a759c7d92f984b2c86e5ff53425b'],
  'onnx/model_quantized.onnx': [279301077, 'dd98f3e67837d23210a6b7550c08cced4f61845b940ac45be3565840a10f3244'],
}

async function checked(directory: string, files: ModelFiles, name: keyof ModelFiles) {
  const path = join(directory, name)
  const [size, hash] = files[name]
  if ((await stat(path)).size !== size) throw new Error('Unexpected local reader file size: ' + name)
  const data = await readFile(path)
  if (createHash('sha256').update(data).digest('hex') !== hash) throw new Error('Unexpected local reader digest: ' + name)
  return data
}

export function spanMargin(start: ArrayLike<number>, end: ArrayLike<number>, from: number, to: number) {
  let best = -Infinity
  // Reject padding and question tokens. Compare a legal, contiguous
  // answer with the null answer at the sequence classification token.
  for (let i = from; i < to; i++) for (let j = i; j < Math.min(to, i + 48); j++) {
    best = Math.max(best, start[i] + end[j])
  }
  return best - start[0] - end[0]
}

type Encoder = { encode(text: string, options: { add_special_tokens: false }): { ids: number[] } }

async function load(directory: string, files: ModelFiles) {
  const require = createRequire(import.meta.url)
  const ort = require('onnxruntime-node') as typeof import('onnxruntime-node')
  const dependency = createRequire(require.resolve('@huggingface/transformers'))
  const { Tokenizer } = dependency('@huggingface/tokenizers') as {Tokenizer: new(definition: unknown, config: unknown) => Encoder}
  const definition = JSON.parse((await checked(directory, files, 'tokenizer.json')).toString())
  const config = JSON.parse((await checked(directory, files, 'tokenizer_config.json')).toString())
  const tokenizer = new Tokenizer({ ...definition, padding: null, truncation: null }, config)
  const session = await ort.InferenceSession.create(await checked(directory, files, 'onnx/model_quantized.onnx'), {
    executionProviders: ['cpu'], intraOpNumThreads: 3, interOpNumThreads: 1, enableCpuMemArena: false,
  })
  return { ort, session, tokenizer }
}

function localModel(setting: string, files: ModelFiles) {
  let cached: { directory: string; ready: ReturnType<typeof load> } | undefined
  return (directory: string) => {
    if (!isAbsolute(directory)) throw new Error(setting + ' must be an absolute directory')
    if (cached && cached.directory !== directory) throw new Error('Restart the host to change local evidence models')
    cached ??= { directory, ready: load(directory, files).catch(error => { cached = undefined; throw error }) }
    return cached.ready
  }
}

const reader = localModel('DSH_KNOWLEDGE_QA_DIR', readerFiles)
const reranker = localModel('DSH_KNOWLEDGE_QA_RERANK_DIR', rerankFiles)
type Runtime = Awaited<ReturnType<typeof load>>

/** Each source gets a first window. Spend the spare slot on the largest
 * amount of newly visible text. The question and both separators always
 * fit in full. The 512-token limit includes the final end-of-input token. */
export function readerBatch(tokenizer: Encoder, query: string, passages: string[]) {
  if (!passages.length || passages.length > 3) throw new Error('Invalid passage count for local reader')
  const encode = (text: string) => tokenizer.encode(text, { add_special_tokens: false }).ids
  const question = encode(query)
  if (!question.length || question.length > 192) return
  const prefix = [0, ...question, 2, 2]
  const capacity = 511 - prefix.length
  const groups = passages.map((text, owner) => {
    const passage = encode(text.slice(0, 12000))
    const offsets = readerWindows(question, passage, capacity)
    return offsets.map(offset => ({
      owner, from: prefix.length, total: passage.length, extra: Math.min(capacity, Math.abs(offset - offsets[0])),
      row: [...prefix, ...passage.slice(offset, offset + capacity), 2],
    }))
  })
  if (groups.some(list => !list[0].total)) return
  const extra = groups.flatMap(group => group.slice(1)).sort((a, b) => b.extra - a.extra)
  return [...groups.map(group => group[0]), ...extra].slice(0, 3)
}

type Jobs = NonNullable<ReturnType<typeof readerBatch>>
type Outputs = Record<string, {data: unknown; dims: readonly number[]}>

function logits(outputs: Outputs, name: string, count: number, width: number): Float32Array {
  const output = outputs[name]
  if (!(output?.data instanceof Float32Array) || output.dims.length !== 2 || output.dims[0] !== count
    || output.dims[1] !== width || output.data.length !== count * width || !output.data.every(Number.isFinite)) {
    throw new Error('Malformed evidence reader output')
  }
  return output.data
}

async function evaluate<T>(
  {ort, session}: Runtime, jobs: Jobs, signal: AbortSignal | undefined,
  collect: (out: Outputs, width: number) => T,
): Promise<T> {
  throwIfAborted(signal)
  const width = Math.max(...jobs.map(job => job.row.length))
  const dims = [jobs.length, width]
  const input = new BigInt64Array(jobs.length * width).fill(1n)
  const mask = new BigInt64Array(input.length)
  for (const [i, {row}] of jobs.entries()) {
    input.set(row.map(BigInt), width * i)
    mask.fill(1n, width * i, width * i + row.length)
  }
  const out = await session.run({
    input_ids: new ort.Tensor('int64', input, dims),
    attention_mask: new ort.Tensor('int64', mask, dims),
  })
  try {
    throwIfAborted(signal)
    return collect(out, width)
  } finally {
    for (const tensor of Object.values(out)) tensor.dispose()
  }
}

/** Apply the same question boundary the local reader saw during fitting.
 * The reranker, retrieval and all evidence guards use the original text. */
export function readerPrompt(query: string) {
  return /\p{Script=Han}/u.test(query) && !/[?？。！!]$/u.test(query) ? query + '？' : query
}

let active = 0
async function readScores(directory: string, query: string, passages: string[], signal?: AbortSignal, extraDir?: string) {
  throwIfAborted(signal)
  if (!passages.length || passages.length > 3) throw new Error('Invalid passage count for local reader')
  if (active >= 2) throw new Error('Local evidence reader is busy')
  active++
  try {
    const runtime = await reader(directory)
    throwIfAborted(signal)
    const han = /\p{Script=Han}/u.test(query)
    const jobs = readerBatch(runtime.tokenizer, readerPrompt(query), passages)
    if (!jobs) return
    const windows = await evaluate(runtime, jobs, signal, (out, width) => {
      const start = logits(out, 'start_logits', jobs.length, width)
      const end = logits(out, 'end_logits', jobs.length, width)
      const values = passages.map((): number[][] => [])
      for (const [i, job] of jobs.entries()) {
        values[job.owner].push(readerFeatures(start.subarray(width * i), end.subarray(width * i),
          job.from, job.row.length - 1, job.total))
      }
      return values
    })
    let scores: number[][] | undefined
    if (han && extraDir) {
      throwIfAborted(signal)
      const extra = await reranker(extraDir)
      throwIfAborted(signal)
      const pairs = readerBatch(extra.tokenizer, query, passages)
      if (pairs) {
        scores = await evaluate(extra, pairs, signal, out => {
          const raw = logits(out, 'logits', pairs.length, 1)
          const values = passages.map((): number[] => [])
          pairs.forEach((job, i) => values[job.owner].push(raw[i]))
          return values
        })
      }
    }
    return passages.map((text, i) => readerScore(query, text, windows[i], scores?.[i]))
  } finally { active-- }
}

export async function readSupport(directory: string, query: string, passages: string[], signal?: AbortSignal) {
  return (await readScores(directory, query, passages, signal))?.map(score => score.raw)
}

export function readingText(hit: SearchHit) {
  const w = hit.contextWindow
  return w ? [...w.before, w.anchor, ...w.after].map(part => part.text).join('\n') : hit.text
}

/** Joining excerpts can hide a changed neighbour or shifted source range
 * when the replacement happens to contain the same visible words. */
export function sameReaderSource(old: SearchHit, live: SearchHit): boolean {
  if (live.chunkId !== old.chunkId || live.docId !== old.docId || live.baseId !== old.baseId
    || live.index !== old.index || live.processingRevision !== old.processingRevision
    || live.documentTitle !== old.documentTitle || live.heading !== old.heading || live.text !== old.text) return false
  const a = old.contextWindow, b = live.contextWindow
  if (!a || !b) return a === b
  if (a.anchorChunkId !== b.anchorChunkId || a.anchorIndex !== b.anchorIndex
    || a.before.length !== b.before.length || a.after.length !== b.after.length) return false
  const parts = [...b.before, b.anchor, ...b.after]
  return [...a.before, a.anchor, ...a.after].every((part, i) =>
    part.chunkId === parts[i].chunkId && part.index === parts[i].index && part.heading === parts[i].heading
    && part.textStart === parts[i].textStart && part.textEnd === parts[i].textEnd && part.text === parts[i].text)
}

/** An extractive reader checks one fact at a time. Do not ask it to
 * adjudicate comparisons, linked claims or open-ended synthesis. */
function readerRequest(result: SearchResult) {
  const { query, hits } = result
  // In an unsegmented language a short subject and field can stand on
  // their own. Only send a single request to this extractive model. The
  // original query still drives every key, unit and qualifier check.
  const compact = query.length <= 64 && /\p{Script=Han}.*\p{Script=Han}/u.test(query)
    && !/[。！？?!；;，,]\s*\S|[\r\n]/u.test(query)
  if (result.pairRanked || result.graphRanked || hits.some(h => h.hop) || !hits.length || query.length > 384
    || /分别|各自|比较|对比|区别|差异|如何|为什么|怎么办|总结|概括|解释|列举|综述|\b(?:compare|both|why|explain|describe|versus|vs)\b/iu.test(query)
    || /[?？;；]\s*[^?？!！\s]|[\r\n]/u.test(query)
    || (!compact && !/多少|哪|几|谁|何时|什么|多久|地址|电话|时间|费用|[?？]|\b(?:what|where|which|who|whom|whose|when|how (?:many|much|long|late))\b/iu.test(query))) return []
  return hits.slice(0, 2)
}

export function readerInputs(result: SearchResult) {
  const candidates = readerRequest(result)
  return candidates.length && readerInRange(result.query) ? candidates : []
}

export async function reviewEvidence(
  result: SearchResult, directory: string, refresh: () => SearchHit[], signal?: AbortSignal,
): Promise<Pick<SearchResult, 'evidenceReader' | 'evidenceStatus' | 'hits'> | undefined> {
  throwIfAborted(signal)
  if (!readerInputs(result).length) return
  const inputs = screenEvidence(result, true).hits.slice(0, 2)
  if (!inputs.length) return
  const extraDir = process.env.DSH_KNOWLEDGE_QA_RERANK_DIR?.trim()
  const scores = await readScores(directory, result.query, inputs.map(readingText), signal, extraDir)
  throwIfAborted(signal)
  const live = refresh()
  throwIfAborted(signal)
  if (live.length !== result.hits.length || live.some((h, i) => !sameReaderSource(result.hits[i], h))) {
    throw new Error('knowledge changed during evidence review; search again')
  }
  if (!scores) return
  if (scores.some(s => !Number.isFinite(s.margin))) throw new Error('Invalid reader margin')
  // Bind positives to the original occurrence, not an unqualified chunk ID.
  const keep = new Set(inputs.filter((_, i) => scores[i].margin >= 0).map(hit => result.hits.indexOf(hit)))
  const supported = live.filter((_, i) => keep.has(i))
  return { evidenceReader: true, evidenceStatus: supported.length ? 'candidate' : 'insufficient', hits: supported }
}
