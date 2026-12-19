import { lstat, mkdir, readFile, readdir, realpath, unlink, writeFile } from 'node:fs/promises'
import type { FileHandle } from 'node:fs/promises'
import { hostname } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { processStartIdentity } from './import-resume.js'

const journal = (root: string) => join(root, 'knowledge-export-journal')
const absent = (error: unknown) => (error as NodeJS.ErrnoException).code === 'ENOENT'

/** Before streaming any data, remember the specific file we created. */
export async function recordExport(root: string, directory: string, token: string, file: FileHandle) {
  const info = await file.stat({ bigint: true })
  const folder = journal(root)
  await mkdir(folder, { recursive: true, mode: 0o700 })
  const path = join(folder, token + '.json')
  await writeFile(path, JSON.stringify({
    directory, host: hostname(), pid: process.pid, startId: await processStartIdentity(process.pid),
    dev: String(info.dev), ino: String(info.ino),
  }), { flag: 'wx', mode: 0o600, flush: true })
  return path
}

/** Never sweep a user directory. Only release a known temporary name from
 * a dead local writer. The final archive may already link to the same file. */
export async function recoverExports(root: string, warn: (message: string) => void) {
  const folder = journal(root)
  const entries = await readdir(folder, { withFileTypes: true }).catch(error => {
    if (!absent(error)) warn('Could not read the export recovery directory.')
    return []
  })
  for (const entry of entries) {
    if (!entry.isFile() || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\.json$/.test(entry.name)) continue
    const record = join(folder, entry.name)
    try {
      const { directory, host, pid, startId, dev, ino } = JSON.parse(await readFile(record, 'utf8'))
      if (host !== hostname() || !Number.isSafeInteger(pid) || pid <= 0 || !isAbsolute(directory)) continue
      try {
        process.kill(pid, 0)
        const identity = await processStartIdentity(pid)
        if (!identity || typeof startId !== 'string' || identity === startId) continue
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ESRCH') continue
      }
      if (await realpath(directory) !== directory) throw new Error('Export directory changed')
      const temp = join(directory, '.knowledge-' + entry.name.slice(0, -5) + '.part')
      const info = await lstat(temp, { bigint: true }).catch(error => {
        if (!absent(error)) throw error
      })
      if (info) {
        if (!info.isFile() || String(info.dev) !== dev || String(info.ino) !== ino) {
          throw new Error('Export file changed')
        }
        await unlink(temp)
      }
      await unlink(record)
    } catch (error) {
      if (!absent(error) || await lstat(record).catch(() => undefined)) {
        warn('Could not verify or remove a partial export. Check knowledge-export-journal/' + entry.name)
      }
    }
  }
}
