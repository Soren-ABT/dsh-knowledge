/**
 * A pull that receives headers and then stalls must be abandoned by the
 * inactivity watchdog, not left waiting for the six-hour hard timeout.
 */
import { activeOllamaPulls, cancelOllamaPull, getOllamaPullStatus, startOllamaPull, pullOllamaModel } from '../src/knowledge/ollama.js'
import { createServer } from 'node:http'
import { afterAll as vitestAfterAll, beforeAll, expect, it, vi } from 'vitest'
import type { AddressInfo } from 'node:net'

let pull: (model: string, baseUrl: string) => Promise<void>
let status: (model: string) => { status: string; message: string }
let server: ReturnType<typeof createServer>
let base = ''

beforeAll(async () => {
  process.env.DSH_KNOWLEDGE_PULL_IDLE_MS = '60'
  vi.resetModules()
  const mod = await import('../src/knowledge/ollama.js')
  pull = mod.pullOllamaModel
  status = mod.getOllamaPullStatus
  server = createServer((request, response) => {
    if (request.method === 'POST' && request.url === '/api/pull') {
      response.writeHead(200, { 'content-type': 'application/x-ndjson' })
      response.write('{"status":"pulling","total":10,"completed":1}\n')
      // Headers and one line arrive; the rest never does.
      setTimeout(() => response.end(), 2_000)
      return
    }
    response.writeHead(404)
    response.end()
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', () => resolve()))
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
})

vitestAfterAll(async () => {
  delete process.env.DSH_KNOWLEDGE_PULL_IDLE_MS
  await new Promise<void>(resolve => server.close(() => resolve()))
})

it('aborts a stalled pull stream on the inactivity deadline', async () => {
  const model = 'stall-test:latest'
  const started = Date.now()
  await pull(model, base)
  expect(Date.now() - started).toBeLessThan(1_500)
  expect(status(model).status).toBe('error')
}, 15_000)

it('accepts a final record without a newline and verifies an unconfirmed cached pull', async () => {
  const endpoint = 'https://fixture.test', model = 'registry.test:5000/team/model'
  let body = '{"status":"success"}', installed: string[] = []
  const sender = vi.fn(async (input: string) => input.endsWith('/api/tags') ? Response.json({ models: installed.map(name => ({ name })) }) : new Response(body))
  vi.stubGlobal('fetch', sender)
  try {
    const initial = startOllamaPull(model, endpoint)
    await initial.task
    expect(getOllamaPullStatus(model, initial.jobId).status).toBe('ready')
    expect(sender).toHaveBeenCalledTimes(1)
    body = '{"status":"pulling"}'
    await expect(pullOllamaModel(model, endpoint)).rejects.toThrow(/confirming/)
    expect(getOllamaPullStatus(model).status).toBe('error')
    installed = [model + ':latest']
    await pullOllamaModel(model, endpoint)
    expect(getOllamaPullStatus(model).status).toBe('ready')
    for (body of ['{"error":"fixture"}', 'invalid', 'x'.repeat(65_537)]) {
      await expect(pullOllamaModel(model, endpoint)).rejects.toThrow()
      expect(getOllamaPullStatus(model).status).toBe('error')
    }
  } finally { vi.unstubAllGlobals() }
})

it('isolates two active pulls of one model by endpoint and cancels only the selected job', async () => {
  const model = 'two-locations', bases = ['https://fixture.test/first', 'https://fixture.test/second']
  let second!: () => void
  const send = vi.fn(async (input: string, init: RequestInit) => {
    if (input.includes('/first/')) return new Promise<Response>((_, reject) => init.signal?.addEventListener('abort', () => reject(init.signal?.reason), { once: true }))
    await new Promise<void>(done => { second = done })
    return new Response('{"status":"success"}')
  })
  vi.stubGlobal('fetch', send)
  try {
    const first = startOllamaPull(model, bases[0]!), same = startOllamaPull(model + ':latest', bases[0]! + '/')
    expect(first.jobId).toBe(same.jobId)
    const other = startOllamaPull(model, bases[1]!)
    const restored = activeOllamaPulls().filter(job => job.model === model)
    expect(restored.map(job => job.endpoint)).toEqual([first.endpoint, other.endpoint])
    expect(new Set(restored.map(job => job.endpoint)).size).toBe(2)
    expect(JSON.stringify(restored)).not.toMatch(/\/first|\/second/)
    expect(send).toHaveBeenCalledTimes(2)
    cancelOllamaPull(model, first.jobId)
    await Promise.all([first.task, same.task])
    expect(getOllamaPullStatus(model, other.jobId).status).toBe('pulling')
    second()
    await other.task
    expect(getOllamaPullStatus(model, other.jobId).status).toBe('ready')
  } finally { vi.unstubAllGlobals() }
})

it('serializes an immediate retry and ignores a delayed cancel of the previous attempt', async () => {
  let finishOld!: () => void, finishNew!: () => void
  const send = vi.fn((_url: string, init: RequestInit) => new Promise<Response>((resolve, reject) => {
    if (send.mock.calls.length === 1) {
      init.signal?.addEventListener('abort', () => { finishOld = () => reject(new Error('cancelled')) }, { once: true })
    } else finishNew = () => resolve(new Response('{"status":"success"}'))
  }))
  vi.stubGlobal('fetch', send)
  try {
    const model = 'retry-job', endpoint = 'https://fixture.test'
    const first = startOllamaPull(model, endpoint)
    cancelOllamaPull(model, first.jobId)
    const next = startOllamaPull(model, endpoint)
    expect(next.jobId).not.toBe(first.jobId)
    expect(send).toHaveBeenCalledTimes(1)
    finishOld()
    await first.task
    await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(2))
    cancelOllamaPull(model, first.jobId)
    expect(getOllamaPullStatus(model, next.jobId).status).toBe('pulling')
    finishNew()
    await next.task
    expect(getOllamaPullStatus(model, next.jobId).status).toBe('ready')
  } finally { vi.unstubAllGlobals() }
})
