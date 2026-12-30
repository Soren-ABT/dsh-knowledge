import { mkdtemp, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// node:test runs after hooks in registration order and a failed hook can
// prevent later hooks running. Close clients, servers and SQLite first, then
// remove the home. Report every cleanup failure, even if a close fails.
export async function testHome(t, prefix) {
  const home = await mkdtemp(join(await realpath(tmpdir()), prefix))
  const cleanup = [() => rm(home, { recursive: true, force: true, maxRetries: 4 })]
  t.after(async () => {
    const failures = []
    for (const close of cleanup.reverse()) {
      try { await close() } catch (error) { failures.push(error) }
    }
    if (failures.length) throw new AggregateError(failures, 'Test home cleanup failed')
  })
  return { home, defer: close => cleanup.push(close) }
}
