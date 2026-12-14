import { expect, it, vi } from 'vitest'
import { mkdtemp, readFile, readdir, rm, unlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { crc32, inflateRawSync } from 'node:zlib'
import { createHash } from 'node:crypto'
import { writeTar7z } from '../src/knowledge/tar-7z.js'
import { MaintenanceReceipts } from '../src/knowledge/maintenance-receipts.js'

vi.mock('node:fs/promises', async importOriginal => {
  const fs = await importOriginal<typeof import('node:fs/promises')>()
  return { ...fs, unlink: vi.fn(fs.unlink) }
})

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
