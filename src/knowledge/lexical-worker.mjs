import { registerVectorScore } from './vector-sql.mjs'
import { DatabaseSync } from 'node:sqlite'
import { parentPort, workerData } from 'node:worker_threads'

const db = new DatabaseSync(workerData.path, { readOnly: true })
db.exec('PRAGMA query_only=ON; PRAGMA busy_timeout=1500')
let cancellation
function check(deadline) {
  if (Atomics.load(cancellation, 0)) throw new Error('Search cancelled')
  if (deadline && Date.now() >= deadline) throw new Error('Search timed out')
  return 1
}
// The second argument makes SQLite evaluate this for each row.
db.function('knowledge_before_deadline', (deadline, _row) => check(deadline))

parentPort.on('message', ({ id, flag, plan }) => {
  cancellation = flag
  try {
    check(plan.deadline)
    if (plan.vector) registerVectorScore(db, plan.vector)
    db.exec('BEGIN')
    let total
    let rows = []
    try {
      total = db.prepare(plan.count.sql).get(...plan.count.params).c
      if (total && plan.main) {
        rows = db.prepare(plan.main.sql).all(...plan.main.params)
        if (!rows.length && plan.relaxed) rows = db.prepare(plan.relaxed.sql).all(...plan.relaxed.params)
      }
      check(plan.deadline)
    } finally {
      db.exec('ROLLBACK')
    }
    parentPort.postMessage({ id, total, rows })
  } catch (error) { parentPort.postMessage({ id, error: String(error.message) }) }
})
