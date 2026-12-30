import { describe, expect, it, vi } from 'vitest'
import { mkdtemp, readFile, readdir, rm, stat, unlink, writeFile } from 'node:fs/promises'
import { hostname, tmpdir } from 'node:os'
import { join } from 'node:path'
import { crc32, inflateRawSync } from 'node:zlib'
import { createHash, randomUUID } from 'node:crypto'
import { writeTar7z, exportDirectory } from '../src/knowledge/tar-7z.js'
import { recoverExports } from '../src/knowledge/export-recovery.js'
import { MaintenanceReceipts } from '../src/knowledge/maintenance-receipts.js'

vi.mock('node:fs/promises', async importOriginal => {
  const fs = await importOriginal<typeof import('node:fs/promises')>()
  return { ...fs, unlink: vi.fn(fs.unlink) }
})

describe('tar-7z export publication and recovery', () => {
  it('keeps the published archive receipt and recovery record when temporary unlink fails', async () => {
    const folder = await mkdtemp(join(tmpdir(), 'kb-export-finish-'))
    try {
      const receipts = new MaintenanceReceipts()
      async function* members() { yield { name: 'base.json', bytes: Buffer.from('{}') } }
      vi.mocked(unlink).mockRejectedValueOnce(new Error('Temporary file busy'))
      const out = await receipts.run('user', 'export-00000000001', () =>
        writeTar7z(folder, members(), new AbortController().signal, async () => {}, folder), 'export')
      expect(out.cleanupPending).toBe(true)
      expect(receipts.get('user', 'export-00000000001')).toEqual({ state: 'completed', result: out })
      const archive = await readFile(out.path)
      expect(archive.length).toBe(out.bytes)
      // The 7z start header covers offset, size and the next header's CRC.
      expect(archive.readUInt32LE(8)).toBe(crc32(archive.subarray(12, 32)))
      const next = 32 + Number(archive.readBigUInt64LE(12))
      expect(archive.readBigUInt64LE(20)).toBe(BigInt(archive.length - next))
      expect(archive.readUInt32LE(28)).toBe(crc32(archive.subarray(next)))
      const tar = inflateRawSync(archive.subarray(32, 32 + Number(archive.readBigUInt64LE(12))))
      expect(createHash('sha256').update(tar).digest('hex')).toBe(out.tarSha256)
      expect(await readdir(join(folder, 'knowledge-export-journal'))).toHaveLength(1)
    } finally {
      await rm(folder, { recursive: true, force: true })
    }
  })

  it('never masks the original export error when temporary unlink also fails in finally', async () => {
    const folder = await mkdtemp(join(tmpdir(), 'kb-export-error-mask-'))
    try {
      async function* failingMembers() {
        yield { name: 'base.json', bytes: Buffer.from('{}') }
        throw new Error('original disk full error')
      }
      vi.mocked(unlink).mockRejectedValueOnce(new Error('unlink EIO cleanup error'))
      await expect(
        writeTar7z(folder, failingMembers(), new AbortController().signal, async () => {}, folder),
      ).rejects.toThrow('original disk full error')
    } finally {
      await rm(folder, { recursive: true, force: true })
    }
  })

  it('validates exportDirectory and recovers stale temp exports from dead PIDs', async () => {
    const folder = await mkdtemp(join(tmpdir(), 'kb-export-recover-'))
    try {
      const resolved = await exportDirectory(folder)
      expect(resolved).toBeTruthy()
      await expect(exportDirectory('relative/dir')).rejects.toThrow(/absolute/)

      const token = randomUUID()
      const temp = join(resolved, `.knowledge-${token}.part`)
      await writeFile(temp, 'partial-bytes')
      const info = await stat(temp, { bigint: true })
      const journalDir = join(folder, 'knowledge-export-journal')
      const { mkdir } = await import('node:fs/promises')
      await mkdir(journalDir, { recursive: true })
      await writeFile(join(journalDir, `${token}.json`), JSON.stringify({
        directory: resolved,
        host: hostname(),
        pid: 2_147_483_646,
        startId: 'dead-start',
        dev: String(info.dev),
        ino: String(info.ino),
      }))
      const warnings: string[] = []
      await recoverExports(folder, msg => warnings.push(msg))
      expect(warnings).toEqual([])
      expect(await readdir(journalDir)).toEqual([])
    } finally {
      await rm(folder, { recursive: true, force: true })
    }
  })
})
