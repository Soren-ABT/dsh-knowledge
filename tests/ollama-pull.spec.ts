/**
 * A pull that receives headers and then stalls must be abandoned by the
 * inactivity watchdog, not left waiting for the six-hour hard timeout.
 */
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
