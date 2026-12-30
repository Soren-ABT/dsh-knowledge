import type { ServerResponse } from 'node:http'
import { pipeline } from 'node:stream/promises'
import { setImmediate } from 'node:timers/promises'
import { createGzip } from 'node:zlib'

const BATCH_BYTES = 32 * 1024

/** Weak comparison for the opaque UUIDs issued by the catalog. Never
 * reflect caller-supplied tags into a response. */
export function listingRevisions(header?: string): ReadonlySet<string> | undefined {
  if (!header) return undefined
  const revisions = new Set<string>()
  for (const member of header.split(',')) {
    const match = /^(?:W\/)?"([a-f0-9-]{36})"$/.exec(member.trim())
    if (match) revisions.add(match[1])
  }
  return revisions
}

// An explicit gzip exclusion wins over a wildcard. Treat malformed weights
// conservatively rather than sending a representation the peer can't read.
function acceptsGzip(header: string | undefined): boolean {
  let gzip = false
  let wildcard = false
  for (const member of (header ?? '').toLowerCase().split(',')) {
    const [coding, ...params] = member.split(';').map(value => value.trim())
    if (coding !== 'gzip' && coding !== '*') continue
    const match = /^q\s*=\s*(0(?:\.\d{0,3})?|1(?:\.0{0,3})?)$/.exec(params[0] ?? '')
    const accepted = params.length === 0 || (params.length === 1 && match !== null && Number(match[1]) > 0)
    if (coding === 'gzip') {
      if (!accepted) return false
      gzip = true
    } else wildcard = accepted
  }
  return gzip || wildcard
}

// Serialize each plain service record once. The largest pending batch is
// bounded by our byte target plus one record (possibly an embedding vector).
function* encodeList(rows: readonly unknown[]): Generator<string, string> {
  let batch = '{"ok":true,"value":['
  let bytes = batch.length
  for (let index = 0; index < rows.length; index++) {
    const item = JSON.stringify(rows[index]) ?? 'null'
    if (index > 0) { batch += ','; bytes++ }
    batch += item
    bytes += Buffer.byteLength(item)
    if (bytes >= BATCH_BYTES) {
      yield batch
      batch = ''
      bytes = 0
    }
  }
  return batch + ']}'
}

/** Only stored document summaries and chunk arrays enter this transport. */
export async function sendStoredList(
  res: ServerResponse, rows: readonly unknown[] | undefined, acceptEncoding?: string, revision?: string,
): Promise<void> {
  const headers = {
    'content-type': 'application/json',
    'cache-control': 'private, no-store',
    'vary': 'Accept-Encoding',
    ...(revision ? { etag: 'W/"' + revision + '"' } : {}),
  }
  if (!rows) {
    res.writeHead(304, headers)
    res.end()
    return
  }
  const encoded = encodeList(rows)
  let frame = encoded.next()
  if (frame.done) {
    res.writeHead(200, headers)
    res.end(frame.value)
    return
  }

  // pipeline pulls only when the compressor/socket can accept more. Yield
  // between batches so a disconnect or another request gets a turn even on
  // a fast loopback link. Never build a single whole-library JSON string.
  async function* body(): AsyncGenerator<Buffer> {
    while (!res.destroyed) {
      yield Buffer.from(frame.value)
      if (frame.done) return
      await setImmediate()
      if (res.destroyed) return
      frame = encoded.next()
    }
  }

  if (acceptsGzip(acceptEncoding)) {
    res.writeHead(200, { ...headers, 'content-encoding': 'gzip' })
    await pipeline(body(), createGzip({ level: 1 }), res)
  } else {
    res.writeHead(200, headers)
    await pipeline(body(), res)
  }
}
