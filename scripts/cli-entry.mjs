import { existsSync, realpathSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

/** Older supported Node versions lack import.meta.main. pnpm can pass a
 * symlink in argv while the ESM loader reports the actual script path. */
export function isCliEntry(meta) {
  if (typeof meta.main === 'boolean') return meta.main
  const entry = process.argv[1]
  return !!entry && existsSync(entry) && realpathSync(entry) === realpathSync(fileURLToPath(meta.url))
}
