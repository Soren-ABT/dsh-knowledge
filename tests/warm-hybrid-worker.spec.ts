import { expect, it, vi } from 'vitest'
import {
  isLocalEmbedRequest, LOCAL_EMBED_PROTOCOL_VERSION,
  type LocalEmbedRequest, type LocalEmbedResponse,
} from '../src/knowledge/embed-protocol.js'

// Drive the production worker's serialized message handler in process. No
// model files, native providers, network calls or real workers are involved.
const port = vi.hoisted(() => ({
  on: vi.fn<(event: string, handle: (request: LocalEmbedRequest) => void) => void>(),
  postMessage: vi.fn<(reply: LocalEmbedResponse) => void>(),
}))
const runtime = vi.hoisted(() => {
  const dispose = vi.fn()
  const infer = vi.fn(async () => ({ tolist: () => [[1, 0]] }))
  const pipeline = vi.fn(async () => Object.assign(infer, { dispose }))
  return { dispose, infer, pipeline, isDownloadedAt: vi.fn(async () => true) }
})

vi.mock('node:worker_threads', () => ({ parentPort: port }))
vi.mock('../src/knowledge/net.js', () => ({ fetchModelFile() { throw new Error('unexpected network request') } }))
vi.mock('../src/knowledge/embedding-readiness.js', () => ({ isDownloadedAt: runtime.isDownloadedAt }))
vi.mock('@huggingface/transformers', () => ({ env: {}, pipeline: runtime.pipeline }))

const warm: LocalEmbedRequest = {
  protocolVersion: LOCAL_EMBED_PROTOCOL_VERSION, id: 1, operation: 'embed', warmOnly: true,
  modelId: 'fixture', cacheDir: 'cache-a', texts: ['query'],
}

it('restricts the warmOnly IPC flag to boolean embed requests', () => {
  expect(isLocalEmbedRequest(warm)).toBe(true)
  expect(isLocalEmbedRequest({ ...warm, warmOnly: 'false' })).toBe(false)
  for (const operation of ['load', 'download', 'release', 'shutdown']) {
    expect(isLocalEmbedRequest({ ...warm, operation })).toBe(false)
  }
})

it('checks residency when each request runs, without loading, switching or releasing on a miss', async () => {
  await import('../src/knowledge/embed-worker.js')
  const handle = port.on.mock.calls[0][1]
  const pending = new Map<number, (response: LocalEmbedResponse) => void>()
  port.postMessage.mockImplementation(response => pending.get(response.id)?.(response))
  let id = 0
  const send = (changes: Partial<LocalEmbedRequest> = {}) => new Promise<LocalEmbedResponse>(resolve => {
    pending.set(++id, resolve)
    handle({ ...warm, ...changes, id })
  })
  const miss = { ok: false, error: { code: 'not_loaded', retryable: false } }
  expect(await send()).toMatchObject(miss)
  expect(runtime.isDownloadedAt).not.toHaveBeenCalled()
  expect(runtime.pipeline).not.toHaveBeenCalled()

  expect(await send({ operation: 'load', warmOnly: undefined })).toMatchObject({ ok: true })
  expect(await send({ cacheDir: 'cache-b' })).toMatchObject(miss)
  expect(await send({ modelId: 'another' })).toMatchObject(miss)
  expect(runtime.dispose).not.toHaveBeenCalled()
  expect(await send()).toMatchObject({ ok: true, vectors: [[1, 0]] })

  // Both messages arrive before the first operation runs.
  const release = send({ operation: 'release', warmOnly: undefined })
  const late = send()
  expect(await release).toMatchObject({ ok: true })
  expect(await late).toMatchObject(miss)
  expect(runtime.dispose).toHaveBeenCalledOnce()
  expect(runtime.pipeline).toHaveBeenCalledOnce()
  expect(runtime.infer).toHaveBeenCalledOnce()
  expect(runtime.isDownloadedAt).toHaveBeenCalledOnce()
})
