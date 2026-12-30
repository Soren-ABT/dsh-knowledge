import { chmod, lstat, readdir } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import { execFileSync } from 'node:child_process'

// Only touch generated, allowlisted output trees. Never change permissions on
// configuration, private working directories, or files in the source tree.
export async function normalizeReleaseTree(root) {
  const info = await lstat(root)
  if (info.isFile()) {
    await chmod(root, info.mode & 0o111 ? 0o755 : 0o644)
    return
  }
  if (!info.isDirectory()) throw Error('Unexpected release entry ' + root)
  for (const name of await readdir(root)) await normalizeReleaseTree(join(root, name))
  await chmod(root, 0o755)
}

// Inspect the actual headers. An extraction under the builder's umask
// cannot tell us which permissions will reach a different user.
export function checkReleaseArchive(archive) {
  // GNU tar treats drive letters in absolute Windows paths as remote hosts.
  const listing = execFileSync('tar', ['-tvzf', './' + basename(archive)], {
    cwd: dirname(archive), encoding: 'utf8', maxBuffer: 16 * 1024 * 1024,
  })
  const records = listing.trimEnd().split(/\r?\n/)
  for (const record of records) {
    const mode = record.slice(0, 10)
    if (!['drwxr-xr-x', '-rw-r--r--', '-rwxr-xr-x'].includes(mode)) {
      throw Error('Unexpected release permissions in ' + record)
    }
  }
  return records
}
