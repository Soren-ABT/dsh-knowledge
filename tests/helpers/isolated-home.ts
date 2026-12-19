import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { onTestFinished, vi } from 'vitest'

/** Model discovery must never pick up an install from the developer's Harness. */
export async function isolatedHome(): Promise<void> {
  const home = await mkdtemp(join(tmpdir(), 'kb-test-home-'))
  vi.stubEnv('DSH_HOME', home)
  onTestFinished(() => rm(home, { recursive: true, force: true, maxRetries: 3 }))
}
