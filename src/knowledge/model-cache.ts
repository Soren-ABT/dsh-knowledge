import { homedir } from 'node:os'
import { join, resolve } from 'node:path'

export function expandHomePath(input: string): string {
  if (input === '~') return homedir()
  if (input.startsWith('~/') || input.startsWith('~\\')) return join(homedir(), input.slice(2))
  return input
}

export function resolveModelCacheDir(configured?: string): string {
  if (configured?.trim()) return resolve(expandHomePath(configured.trim()))
  const home = process.env.DSH_HOME?.trim()
  return join(home ? resolve(expandHomePath(home)) : join(homedir(), '.dsh'), 'cache', 'dsh-knowledge', 'local-models')
}
