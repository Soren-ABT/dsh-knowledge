import { describe, expect, it } from 'vitest'
import { mkdir, mkdtemp, realpath, rename, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { execFileSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Capacity } from '../src/knowledge/shared-work.js'
import { directoryDigest, sourceDirectoryIdentity } from '../src/knowledge/directory-identity.js'
import { createHash } from 'node:crypto'
import { readPathDigest, readPathSnapshot, sourceDirectory, sourceFileStat } from '../src/knowledge/source-files.js'

describe('queued source identity', () => {
  it('keeps a verified volume across device renumbering but rejects replacements', () => {
    const before = { dev: 101n, ino: 37n, birthtimeNs: 1700000000123456789n }
    const after = { ...before, dev: 109n }
    const fsid = 'ef53:abcd1234'
    const legacy = createHash('sha256').update('101:37:1700000000123456789').digest('hex')
    const saved = directoryDigest(before, fsid, legacy)
    expect(saved).not.toBe(legacy)
    expect(directoryDigest(after, fsid, saved)).toBe(saved)
    expect(() => directoryDigest(after, fsid, legacy)).toThrow(/replaced/)
    expect(() => directoryDigest(before, 'ef53:aaaa', saved)).toThrow(/replaced/)
    expect(() => directoryDigest(after, undefined, saved)).toThrow(/replaced/)
    expect(() => directoryDigest({ ...after, ino: 1n }, fsid, saved)).toThrow(/replaced/)
    expect(() => directoryDigest({ ...after, birthtimeNs: before.birthtimeNs + 1n }, fsid, saved)).toThrow(/replaced/)
    expect(directoryDigest(before, undefined, legacy)).toBe(legacy)
    expect(() => directoryDigest(after, undefined, legacy)).toThrow(/replaced/)
  })

  it.runIf(process.platform === 'linux')('uses the live volume ID through a pinned directory handle', async () => {
    const path = await realpath(tmpdir())
    const info = await stat(path, { bigint: true })
    const volume = execFileSync('/usr/bin/stat', ['-fc', '%t:%i', '--', path], { encoding: 'utf8' }).trim()
    const supported = /^(?:ef53|58465342|9123683e):(?!0+$)[a-f0-9]{1,16}$/.test(volume) && info.birthtimeNs > 0n
    const expected = directoryDigest(info, supported ? volume : undefined)
    expect(await sourceDirectoryIdentity(path, directoryDigest(info))).toBe(expected)
    await sourceDirectory(path, expected)
  })

  it('holds byte admission through consumption and removes an abandoned waiter', async () => {
    const top = await realpath(await mkdtemp(join(tmpdir(), 'kb-buffer-')))
    try {
      const file = join(top, 'a.txt')
      await writeFile(file, '12345678')
      const budget = new Capacity(8)
      const first = await readPathSnapshot(file, undefined, budget)
      const controller = new AbortController()
      const waiting = readPathSnapshot(file, controller.signal, budget)
      controller.abort()
      await expect(waiting).rejects.toMatchObject({ name: 'AbortError' })
      expect((await readPathDigest(file)).sourceHash).toBe(first.sourceHash)
      first.release()
      expect(first.bytes.byteLength).toBe(0)
      first.release()
      const second = await readPathSnapshot(file, undefined, budget)
      second.release()
      await expect(readPathSnapshot(file, undefined, new Capacity(7))).rejects.toThrow(/memory budget/)
    } finally { await rm(top, { recursive: true, force: true }) }
  })

  it.skipIf(process.platform === 'win32')('rejects a substituted file, parent directory, and FIFO', async () => {
    const top = await realpath(await mkdtemp(join(tmpdir(), 'kb-safe-')))
    try {
      const dir = join(top, 'input')
      const file = join(dir, 'doc.txt')
      await mkdir(dir)
      await writeFile(file, 'initial')
      const snapshot = await readPathSnapshot(file)
      try { expect(snapshot.bytes.toString()).toBe('initial') } finally { snapshot.release() }
      expect((await sourceDirectory(dir))[0]?.name).toBe('doc.txt')
      expect((await sourceFileStat(file)).size).toBe(7)
      await rename(dir, join(top, 'moved'))
      await symlink(join(top, 'moved'), dir)
      await expect(readPathSnapshot(file)).rejects.toThrow()
      await expect(sourceDirectory(dir)).rejects.toThrow()
      await expect(sourceFileStat(file)).rejects.toThrow()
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
