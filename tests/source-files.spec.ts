import { describe, expect, it } from 'vitest'
import { mkdir, mkdtemp, realpath, rename, rm, symlink, writeFile } from 'node:fs/promises'
import { execFileSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { readPathSnapshot, sourceDirectory } from '../src/knowledge/source-files.js'

describe('queued source identity', () => {
  it.skipIf(process.platform === 'win32')('rejects a substituted file, parent directory, and FIFO', async () => {
    const top = await realpath(await mkdtemp(join(tmpdir(), 'kb-safe-')))
    try {
      const dir = join(top, 'input')
      const file = join(dir, 'doc.txt')
      await mkdir(dir)
      await writeFile(file, 'initial')
      expect((await readPathSnapshot(file)).bytes.toString()).toBe('initial')
      expect((await sourceDirectory(dir))[0]?.name).toBe('doc.txt')
      await rename(dir, join(top, 'moved'))
      await symlink(join(top, 'moved'), dir)
      await expect(readPathSnapshot(file)).rejects.toThrow()
      await expect(sourceDirectory(dir)).rejects.toThrow()
      await rm(dir)
      await mkdir(dir)
      await symlink(join(top, 'moved', 'doc.txt'), file)
      await expect(readPathSnapshot(file)).rejects.toThrow()
      await rm(file)
      execFileSync('mkfifo', [file])
      await expect(readPathSnapshot(file)).rejects.toThrow()
    } finally { await rm(top, { recursive: true, force: true }) }
  })
})
