import { createHash } from 'node:crypto'
import { readFile, stat } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { join, isAbsolute } from 'node:path'
import { GraphSession } from './graph-session.js'
import { EMBEDDING_BATCH } from './graph-rows.js'

type Runtime = typeof import('onnxruntime-node')
type Session = Awaited<ReturnType<Runtime['InferenceSession']['create']>>
type Tensor = InstanceType<Runtime['Tensor']>
type Tokenizer = { encode(text: string, options: { add_special_tokens: false }): { ids: number[] } }

const files = {
  'tokenizer.json': [711396, 'd241a60d5e8f04cc1b2b3e9ef7a4921b27bf526d9f6050ab90f9267a1f9e5c66'],
  'tokenizer_config.json': [1330, 'a5c2e5a7b1a29a0702cd28c08a399b5ecc110c263009d17f7e3b415f25905fd8'],
  'onnx/ranker.onnx': [90983113, '00507291c12a1d176f19704667320b321a949503a38cace851064c5a233bc2b2'],
  'onnx/reader.onnx': [133085247, '1a97837f3ccf78a7fd9ef71fa30c33cc51191498de8073878cf7d28801f73b39'],
  'onnx/retriever.onnx': [133083384, 'c5e8f2987562ec8474683ba7a4b5beb714f1568e1477966bbc57112c419b0032'],
} as const

// The earlier two-network reader has no learned contextual calibration.
// Select one complete, pinned pair. Never mix revisions or use the older
// pair with the contextual ranking trees.
const firstReader = {
  ...files,
  'onnx/ranker.onnx': [90986642, '9847969371aac6f0ab215b28280a4c0f9b8c7eba8c63255d07e099e7c0eff58d'],
  'onnx/reader.onnx': [133085247, '95c9e40a75e1354b7b09aab02475c16088102da413eaace248a86c2f256c5849'],
} as const

/** Only host configuration may enable this path. Validate the exact bytes
 * passed to the runtime and never give it a URL, a model ID or a filename. */
async function checked(dir: string, key: keyof typeof files, pins: typeof files | typeof firstReader = files) {
  const path = join(dir, key)
  const [size, digest] = pins[key]
  if ((await stat(path)).size !== size) throw new Error('Unexpected graph model size')
  const bytes = await readFile(path)
  if (createHash('sha256').update(bytes).digest('hex') !== digest) throw new Error('Unexpected graph model digest')
  return bytes
}
export type Pieces = readonly number[] | Uint16Array
export type GraphPair = { prefix: Pieces; body: Pieces }
export type GraphSpan = { term: number[]; margin: number; offset: number }
export type Reading = { bridge: number; final: number; relevance: number; span?: GraphSpan }
export type Guard = () => void
export type GraphEmbedding = (rows: readonly Pieces[], limit: 136 | 192, guard: Guard) => Promise<Float32Array[]>

/** Find a contiguous answer in the source only. Padding, instructions,
 * separator tokens and the question cannot be the returned span. */
export function graphSpan(
  body: Pieces,
  start: Float32Array,
  end: Float32Array,
  from: number,
): GraphSpan | undefined {
  const limit = Math.min(body.length, start.length - from - 1)
  const best = (values: Float32Array) => {
    const result: number[] = []
    for (let i = 0; i < limit; i++) {
      if (body[i] === 102 || body[i] === 0) continue
      let j = result.length
      while (j && values[from + i] > values[from + result[j - 1]]) j--
      if (j >= 6) continue
      result.splice(j, 0, i)
      if (result.length > 6) result.pop()
    }
    return result
  }
  const left = best(start),
    right = best(end)
  let winner: GraphSpan | undefined
  for (const i of left)
    for (const j of right) {
      if (j < i || j - i >= 16) continue
      const margin = start[from + i] + end[from + j] - start[0] - end[0]
      if (winner && margin <= winner.margin) continue
      const term = Array.from(body.slice(i, j + 1))
      if (!term.some((x) => x < 104)) winner = { term, margin, offset: i }
    }
  return winner
}

function output(data: Tensor, n: number, width: number) {
  if (
    !(data?.data instanceof Float32Array) ||
    data.dims.length !== 2 ||
    data.dims[0] !== n ||
    data.dims[1] !== width ||
    data.data.length !== n * width ||
    !data.data.every(Number.isFinite)
  )
    throw new Error('Invalid graph reader output')
  return data.data
}

function inputs(ort: Runtime, jobs: readonly GraphPair[]) {
  const offsets = jobs.map(({ prefix }) => Math.min(prefix.length, 253) + 2)
  const width = Math.min(256, 8 * Math.ceil(Math.max(...jobs.map((v, i) => offsets[i] + v.body.length + 1)) / 8))
  const ids = new BigInt64Array(width * jobs.length)
  const mask = new BigInt64Array(ids.length)
  const types = new BigInt64Array(ids.length)
  for (const [i, { prefix, body }] of jobs.entries()) {
    const a = i * width,
      b = a + offsets[i]
    const stop = b + Math.min(body.length, width - offsets[i] - 1)
    ids[a] = 101n
    for (let j = a + 1; j < b - 1; j++) ids[j] = BigInt(prefix[j - a - 1])
    ids[b - 1] = 102n
    for (let j = b; j < stop; j++) ids[j] = BigInt(body[j - b])
    ids[stop] = 102n
    mask.fill(1n, a, stop + 1)
    types.fill(1n, b, stop + 1)
  }
  const tensor = (data: BigInt64Array) => new ort.Tensor('int64', data, [jobs.length, width])
  return {
    width,
    offsets,
    tensors: { input_ids: tensor(ids), attention_mask: tensor(mask), token_type_ids: tensor(types) },
  }
}

/** One model pack in a process. Serialize the calls to support execution
 * providers that prohibit overlapping Run calls on the same session. */
function create(ort: Runtime, tokenizer: Tokenizer, ranker: Session, reader: Session, retriever?: Session) {
  let last = Promise.resolve()
  function enqueue<T>(fn: () => Promise<T>) {
    const next = last.then(fn)
    last = next.then(
      () => {},
      () => {},
    )
    return next
  }
  async function batches<T>(
    jobs: readonly GraphPair[],
    session: Session,
    guard: Guard,
    collect: (out: Record<string, Tensor>, xs: GraphPair[], width: number, offsets: number[]) => T[],
  ) {
    const results: T[] = []
    for (let at = 0; at < jobs.length; at += 24) {
      guard()
      const batch = jobs.slice(at, at + 24)
      results.push(
        ...(await enqueue(async () => {
          guard()
          const { width, offsets, tensors } = inputs(ort, batch)
          let out: Record<string, Tensor> = {}
          try {
            out = await session.run(tensors)
            guard()
            return collect(out, batch, width, offsets)
          } finally {
            for (const item of [...Object.values(tensors), ...Object.values(out)]) item.dispose()
          }
        })),
      )
    }
    return results
  }
  const embed: GraphEmbedding = async (rows, limit, guard) => {
    if (!retriever) throw new Error('No contextual encoder')
    const vectors: Float32Array[] = []
    for (let at = 0; at < rows.length; at += EMBEDDING_BATCH) {
      guard()
      const batch = rows.slice(at, at + EMBEDDING_BATCH)
      await enqueue(async () => {
        guard()
        const width = Math.min(limit, 8 * Math.ceil((Math.max(...batch.map((r) => r.length)) + 2) / 8))
        const ids = new BigInt64Array(width * batch.length)
        const mask = new BigInt64Array(ids.length)
        for (const [i, row] of batch.entries()) {
          const from = i * width
          const n = Math.min(row.length, width - 2)
          ids[from] = 101n
          for (let j = 0; j < n; j++) {
            ids[from + 1 + j] = BigInt(row[j])
            mask[from + 1 + j] = row[j] === 0 ? 0n : 1n
          }
          ids[from + n + 1] = 102n
          mask[from] = mask[from + n + 1] = 1n
        }
        const tensor = (data: BigInt64Array) => new ort.Tensor('int64', data, [batch.length, width])
        const tensors = { input_ids: tensor(ids), attention_mask: tensor(mask) }
        let out: Record<string, Tensor> = {}
        try {
          out = await retriever.run(tensors)
          guard()
          const values = output(out.embeddings, batch.length, 384)
          for (let i = 0; i < batch.length; i++) vectors.push(values.slice(i * 384, (i + 1) * 384))
        } finally {
          for (const item of [...Object.values(tensors), ...Object.values(out)]) item.dispose()
        }
      })
    }
    return vectors
  }
  return {
    ...(retriever ? { embed } : {}),
    tokens(text: string, limit: number) {
      return tokenizer.encode(text.slice(0, 8192), { add_special_tokens: false }).ids.slice(0, limit)
    },
    score(jobs: readonly GraphPair[], guard: Guard) {
      return batches(jobs, ranker, guard, (out, rows) => Array.from(output(out.logits, rows.length, 1)))
    },
    read(jobs: readonly GraphPair[], guard: Guard): Promise<Reading[]> {
      return batches(jobs, reader, guard, (out, rows, width, offsets) => {
        const role = output(out.role, rows.length, 3)
        const start = output(out.start, rows.length, width)
        const end = output(out.end, rows.length, width)
        return rows.map(({ body }, i) => {
          const bridge = role[3 * i + 1] - role[3 * i],
            final = role[3 * i + 2] - role[3 * i]
          const relevance = Math.max(bridge, final) + Math.log1p(Math.exp(-Math.abs(bridge - final)))
          const a = i * width,
            b = a + width
          const span = graphSpan(body, start.subarray(a, b), end.subarray(a, b), offsets[i])
          return { bridge, final, relevance, span }
        })
      })
    },
  }
}
export type GraphNetwork = ReturnType<typeof create>

async function localTokenizer(dir: string) {
  const definition = JSON.parse((await checked(dir, 'tokenizer.json')).toString())
  const config = JSON.parse((await checked(dir, 'tokenizer_config.json')).toString())
  const require = createRequire(import.meta.url)
  const { Tokenizer } = createRequire(require.resolve('@huggingface/transformers'))('@huggingface/tokenizers') as {
    Tokenizer: new (definition: unknown, config: unknown) => Tokenizer
  }
  return new Tokenizer({ ...definition, padding: null, truncation: null }, config)
}

export async function openNativeGraph(dir: string, device: 'cpu' | 'dml', contextual: boolean) {
  const tokenizer = await localTokenizer(dir)
  const require = createRequire(import.meta.url)
  const ort = require('onnxruntime-node') as Runtime
  const sessions: Session[] = []
  try {
    const models: (keyof typeof files)[] = ['onnx/ranker.onnx', 'onnx/reader.onnx']
    if (contextual) models.push('onnx/retriever.onnx')
    const useFirst =
      !contextual && (await stat(join(dir, 'onnx/ranker.onnx'))).size === firstReader['onnx/ranker.onnx'][0]
    for (const name of models) {
      const model = await checked(dir, name, useFirst ? firstReader : files)
      sessions.push(
        await ort.InferenceSession.create(model, {
          executionProviders: [device],
          intraOpNumThreads: 3,
          interOpNumThreads: 1,
          enableCpuMemArena: false,
          enableMemPattern: device === 'cpu',
          executionMode: 'sequential',
          logSeverityLevel: 3,
        }),
      )
    }
    return create(ort, tokenizer, sessions[0], sessions[1], sessions[2])
  } catch (error) {
    await Promise.allSettled(sessions.map((s) => s.release()))
    throw error
  }
}
let cached:
  { dir: string; device: string; mode: string; session: GraphSession; network: Promise<GraphNetwork> } | undefined
let failedStart: { dir: string; device: string; mode: string; until: number } | undefined
export async function disposeGraphProcess() {
  const previous = cached
  cached = undefined
  failedStart = undefined
  await previous?.session.dispose()
}
export function graphNetwork(dir: string, device: string, mode = 'reader') {
  if (!isAbsolute(dir) || (device !== 'cpu' && device !== 'dml') || (mode !== 'reader' && mode !== 'contextual'))
    throw new Error('Invalid local graph configuration')
  if (cached && (cached.dir !== dir || cached.device !== device || cached.mode !== mode))
    throw new Error('Restart before replacing graph models')
  if (!cached) {
    // Avoid launching a native process for every request while a configured
    // pack is incomplete or the selected device is unavailable.
    if (
      failedStart &&
      failedStart.dir === dir &&
      failedStart.device === device &&
      failedStart.mode === mode &&
      Date.now() < failedStart.until
    )
      throw new Error('Local graph startup is cooling down')
    failedStart = undefined
    const session = new GraphSession({ dir, device, contextual: mode === 'contextual' })
    const network = localTokenizer(dir).then((tokenizer) =>
      session.network((text, limit) =>
        tokenizer.encode(text.slice(0, 8192), { add_special_tokens: false }).ids.slice(0, limit),
      ),
    )
    cached = { dir, device, mode, network, session }
    network.catch(() => {
      if (cached?.network === network) {
        cached = undefined
        failedStart = { dir, device, mode, until: Date.now() + 10000 }
      }
      void session.dispose()
    })
  }
  return cached.network
}
