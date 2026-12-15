import { existsSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'

/** npm pack needs npm's own flags even under a pnpm lifecycle. Prefer
 * invoking the JS entry directly, especially on Windows paths with spaces. */
export function npmInvocation(args) {
  const supplied = process.env.npm_execpath
  if (supplied && /^npm(?:-cli)?\.[cm]?js$/i.test(basename(supplied))) {
    return [process.execPath, [supplied, ...args]]
  }
  if (process.platform !== 'win32') return ['npm', args]
  const paths = [dirname(process.execPath), ...(process.env.PATH ?? '').split(';').filter(Boolean)]
  for (const dir of paths) {
    const entry = join(dir, 'node_modules', 'npm', 'bin', 'npm-cli.js')
    if (existsSync(entry)) return [process.execPath, [entry, ...args]]
  }
  throw new Error('Cannot locate npm-cli.js. Run this command with npm run or install npm beside Node.')
}
