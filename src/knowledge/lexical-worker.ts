import { DatabaseSync } from 'node:sqlite'
import { parentPort, workerData } from 'node:worker_threads'
import type { LexicalRequest, LexicalReply } from './lexical-dispatch.js'
import { LexicalReader } from './lexical-reader.js'

// Only the host opens the writer, migrates tables and runs background jobs.
// No user-supplied SQL, paths, provider options or model credentials on the wire.
if (!parentPort || typeof workerData !== 'string' || !workerData) throw new Error('missing lexical worker database')
const port = parentPort
const db = new DatabaseSync(workerData, { readOnly: true })
// Keep hot FTS pages on the reader without growing the writer or the
// vector scan cache. The entire connection expires after two idle minutes.
db.exec('PRAGMA cache_size=-8192')
const send = (reply: LexicalReply) => port.postMessage(reply)
const reader = new LexicalReader(db, index => send({ type: 'build', index }))

port.on('message', (request: LexicalRequest) => {
  if (request.type === 'shutdown') {
    reader.close()
    db.close()
    port.close()
    return
  }
  const { query, baseIds, limit, filter, deadlineAt, cancellation } = request
  try {
    if (cancellation && Atomics.load(cancellation, 0)) throw new DOMException('search cancelled', 'AbortError')
    const result = reader.search(query, baseIds, limit, filter, deadlineAt, cancellation)
    // A cancellation can arrive during the last native statement. A small
    // acknowledgement releases the slot without copying discarded vectors.
    if (cancellation && Atomics.load(cancellation, 0)) throw new DOMException('search cancelled', 'AbortError')
    send({ type: 'result', result })
  } catch (error) {
    const code = (error as { code?: unknown })?.code
    send({ type: 'error', name: error instanceof Error ? error.name : 'Error',
      message: error instanceof Error ? error.message : 'lexical search failed',
      code: typeof code === 'string' ? code : undefined })
  }
})
