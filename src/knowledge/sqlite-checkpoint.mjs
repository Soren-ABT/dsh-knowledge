import { statSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { parentPort, workerData } from 'node:worker_threads'

const { path, uri, identity, shared } = workerData
const state = new Int32Array(shared)
const current = () => {
  if (Atomics.load(state, 0)) return false
  const info = statSync(path, { bigint: true, throwIfNoEntry: false })
  return !!info && String(info.dev) + '/' + String(info.ino) === identity
}
let db
try {
  // Use mode=rw so a deleted database cannot be recreated. Check identity
  // again after opening in case a restore replaced it while we were queued.
  if (current()) {
    db = new DatabaseSync(uri)
    if (current()) {
      db.exec('PRAGMA busy_timeout=0; PRAGMA synchronous=NORMAL')
      const result = db.prepare('PRAGMA wal_checkpoint(PASSIVE)').get()
      // Yield to older snapshots and concurrent writers. SQLite rechecks all
      // locks for TRUNCATE, so a reader arriving between calls is safe too.
      if (result.busy || result.log > result.checkpointed) {
        parentPort?.postMessage({ blocked: true })
      } else if (result.log >= 0 && current()) {
        const truncate = db.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get()
        if (truncate.busy) parentPort?.postMessage({ blocked: true })
      }
    }
  }
} catch { parentPort?.postMessage({ failed: true }) }
finally { db?.close() }
