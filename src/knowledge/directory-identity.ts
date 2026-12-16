import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { constants, type BigIntStats } from 'node:fs'
import { open, readFile, stat, type FileHandle } from 'node:fs/promises'

type DirectoryStat = Pick<BigIntStats, 'dev' | 'ino' | 'birthtimeNs'>

// Keep the journal's digest format. An old binding may be upgraded only
// when the original (device, inode, creation time) still matches exactly.
export function directoryDigest(info: DirectoryStat, volume?: string, expected?: string): string {
  const hash = (disk: string | bigint) => createHash('sha256')
    .update([disk, info.ino, info.birthtimeNs].join(':')).digest('hex')
  const current = hash(volume ? 'fsid:' + volume : info.dev)
  if (expected !== undefined && expected !== current && expected !== hash(info.dev)) {
    throw new Error('The source directory was replaced or unmounted. Verify the mount and rebind the source path.')
  }
  return current
}

// Node's statfs omits f_fsid. Read it from the *open directory*, never
// from a second lookup of the source path. Only use filesystems with a
// persistent volume ID. Otherwise retain the stricter device-based check.
// null means the probe succeeded on an unsupported filesystem.
// undefined means it could not run, so a subsequent check may retry.
function readVolume(fd: number): Promise<string | null | undefined> {
  return new Promise(resolve => {
    const child = spawn('/usr/bin/stat', ['-f', '-c', '%t:%i', '--', '/proc/self/fd/3'], {
      stdio: ['ignore', 'pipe', 'ignore', fd], env: { LC_ALL: 'C' }, timeout: 2500,
    })
    let output = ''
    child.stdout!.setEncoding('utf8').on('data', text => { output += text })
    child.on('error', () => resolve(undefined))
    child.on('close', code => {
      // ext, XFS and Btrfs respectively. Reject a missing or zero FSID.
      const value = output.trim().toLowerCase()
      if (code !== 0 || !/^[a-f0-9]+:[a-f0-9]+$/.test(value)) return resolve(undefined)
      resolve(/^(?:ef53|58465342|9123683e):(?!0+$)[a-f0-9]{1,16}$/.test(value) ? value : null)
    })
  })
}

// The mount ID and st_dev are useful for coalescing probes *within this
// process* only. Never persist either number as a stable volume identifier.
const volumes = new Map<string, { result: Promise<string | null | undefined>; retryAt: number }>()
async function linuxVolume(handle: FileHandle, info: DirectoryStat) {
  if (info.birthtimeNs <= 0n) return undefined
  const details = await readFile('/proc/self/fdinfo/' + handle.fd, 'utf8').catch(() => '')
  const mount = /^mnt_id:\s*(\d+)$/m.exec(details)?.[1]
  if (!mount) return undefined
  const key = mount + ':' + info.dev
  const existing = volumes.get(key)
  if (existing && Date.now() < existing.retryAt) return (await existing.result) ?? undefined
  if (volumes.size >= 128) volumes.delete(volumes.keys().next().value!)
  const pending = { result: readVolume(handle.fd), retryAt: Infinity }
  volumes.set(key, pending)
  const volume = await pending.result
  if (volume === undefined) pending.retryAt = Date.now() + 30_000
  return volume ?? undefined
}

export async function sourceDirectoryIdentity(path: string, expected?: string): Promise<string> {
  if (process.platform !== 'linux') {
    const info = await stat(path, { bigint: true })
    if (!info.isDirectory()) throw new Error('Source path or contents changed. Retry the import.')
    return directoryDigest(info, undefined, expected)
  }
  // O_PATH also works for ancestors the caller can traverse but cannot list.
  const handle = await open(path, 0o10000000 | constants.O_DIRECTORY)
  try {
    const info = await handle.stat({ bigint: true })
    return directoryDigest(info, await linuxVolume(handle, info), expected)
  } finally { await handle.close() }
}
