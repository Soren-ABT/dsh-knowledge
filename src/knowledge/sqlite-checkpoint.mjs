import { statSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { parentPort, workerData } from 'node:worker_threads'

const { path, uri, identity, shared } = workerData
const state = new Int32Array(shared)
const current = () => {
  const info = statSync(path, { bigint: true, throwIfNoEntry: false })
  return !!info && String(info.dev) + '/' + String(info.ino) === identity
}
if (Atomics.compareExchange(state, 0, 0, 1) === 0) {
  let db
  try {
    // The URI is opened read/write without CREATE. A retired connection may
    // never recreate an unlinked database or checkpoint a replacement file.
    if (!Atomics.load(state, 1) && current()) {
      db = new DatabaseSync(uri)
      if (!Atomics.load(state, 1) && current()) {
        db.exec('PRAGMA busy_timeout=0; PRAGMA synchronous=NORMAL')
        const result = db.prepare('PRAGMA wal_checkpoint(PASSIVE)').get()
        if (!Atomics.load(state, 1) && !result.busy && result.log === result.checkpointed) db.exec('PRAGMA wal_checkpoint(TRUNCATE)')
      }
    }
  } catch { parentPort?.postMessage({ failed: true }) }
  finally {
    try { db?.close() } finally { Atomics.store(state, 0, 2); Atomics.notify(state, 0) }
  }
}
