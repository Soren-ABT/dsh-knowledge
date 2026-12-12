import { extname, join } from 'node:path'
import { AuthError } from './auth/service.js'
import { SUPPORTED_DOCUMENT_EXTENSIONS } from './parse.js'
import type { sourceDirectory } from './source-files.js'

/** Dot-prefixed forms for the host-side directory scan (Cherry's directory import has no cap). */
export const DIRECTORY_EXTENSIONS = new Set(SUPPORTED_DOCUMENT_EXTENSIONS.map(ext => `.${ext}`))

/** Safety cap for one directory scan; raised for bulk imports (e.g. Wikipedia). */
export const DIRECTORY_MAX_FILES = 60_000
export const DIRECTORY_MAX_DEPTH = 8

/** Recursively collect supported files under a directory (bounded). */
export async function scanDirectory(root: string, checkpoint: () => Promise<void>, maximum: number, list: typeof sourceDirectory) {
  const files: string[] = []
  const limits = new Set<string>()
  let full = false
  async function walk(dir: string, depth: number): Promise<void> {
    await checkpoint()
    if (depth > DIRECTORY_MAX_DEPTH) {
      limits.add(`Partial import. Directory depth exceeds ${DIRECTORY_MAX_DEPTH} levels.`)
      return
    }
    let entries
    try {
      entries = await list(dir)
    } catch (error) {
      if (error instanceof AuthError) throw error
      throw new Error(`cannot read directory ${root}: ${error instanceof Error ? error.message : String(error)}`)
    }
    for (const entry of entries) {
      if (full) return
      const path = join(dir, entry.name)
      if (entry.isDirectory()) {
        await walk(path, depth + 1)
      } else if (entry.isFile() && DIRECTORY_EXTENSIONS.has(extname(entry.name).toLowerCase())) {
        if (files.length >= maximum) {
          full = true
          limits.add(`Partial import. Directory contains more than ${maximum} supported files.`)
          return
        }
        files.push(path)
      }
    }
  }
  await walk(root, 0)
  return { files, limits: [...limits] }
}
