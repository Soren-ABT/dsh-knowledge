// Two cooperating services on one host (including two bind-mounted LXCs).
// SQLite provides OS-released write locks without a polling file's stale PID
// problem. Both directories must resolve to the same *local* filesystem.
import { DatabaseSync } from 'node:sqlite'
import { isAbsolute } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'

function acquire(path) {
  if (!isAbsolute(path)) throw Error('GPU handoff path must be absolute')
  const db = new DatabaseSync(path)
  try {
    db.exec('PRAGMA busy_timeout=0; BEGIN IMMEDIATE')
    return () => db.close()
  } catch (error) {
    db.close()
    if (error.errcode !== 5) throw error // SQLITE_BUSY
  }
}

// OCR first holds intent so inference closes admission. Only after the
// previous engine exits can OCR also hold the device lock.
export async function claimForOcr(path, signal) {
  let intent
  try {
    for (;;) {
      signal.throwIfAborted()
      intent ??= acquire(path + '.intent')
      if (intent) {
        const device = acquire(path)
        if (device) return () => { try { device() } finally { intent() } }
      }
      await delay(100, undefined, { signal })
    }
  } catch (error) {
    intent?.()
    throw error
  }
}

export function ocrRequested(path) {
  const release = acquire(path + '.intent')
  if (!release) return true
  release()
  return false
}

// Recheck intent after taking the device lock. A request arriving later
// is handled by the manager's regular drain check.
export function tryInference(path) {
  if (ocrRequested(path)) return
  const release = acquire(path)
  if (!release) return
  try {
    if (!ocrRequested(path)) return release
  } catch (error) {
    release()
    throw error
  }
  release()
}
