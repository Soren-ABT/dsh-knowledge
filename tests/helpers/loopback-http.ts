import { once } from 'node:events'
import { request } from 'node:http'
import { gunzipSync } from 'node:zlib'
import { strict as assert } from 'node:assert'

// listen(0) can assign a port that browser-style fetch refuses. Exercise
// the real local HTTP server regardless of the OS ephemeral port range.
export async function loopbackRequest(url: string, options: {
  method?: 'GET' | 'POST' | 'PUT'
  headers?: Record<string, string>
  body?: string
  signal?: AbortSignal
} = {}) {
  const target = new URL(url)
  assert.equal(target.protocol, 'http:')
  assert.equal(target.hostname, '127.0.0.1')
  const req = request(target, { method: options.method, headers: options.headers, signal: options.signal, agent: false })
  const ready = once(req, 'response')
  req.end(options.body)
  const [response] = await ready
  const frames: Buffer[] = []
  for await (const frame of response) frames.push(frame)
  const raw = Buffer.concat(frames)
  const { statusCode: status } = response
  const body = response.headers['content-encoding'] === 'gzip' ? gunzipSync(raw) : raw
  if (status === 304) assert.equal(raw.length, 0)
  return new Response(status === 304 ? null : body, { status, headers: response.headers })
}
