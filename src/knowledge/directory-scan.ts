import { join } from 'node:path'
import { AuthError } from './auth/service.js'
import { documentHeaders, type DocumentHeader } from './document-header.js'
import type { Store } from './store.js'
import { supportsDocument } from './parse.js'
import type { DirectorySyncAction, DirectorySyncItem, DirectorySyncResult } from './types.js'
import type { sourceDirectory } from './source-files.js'

/** Safety cap for one directory scan; raised for bulk imports (e.g. Wikipedia). */
export const DIRECTORY_MAX_FILES = 60_000
export const DIRECTORY_MAX_DEPTH = 8

// A file limit is a per-item budget result. The root can still be valid.
export class DirectoryFileLimitError extends Error {
  readonly code = 'max_files'
}

/** Count each outcome once, including when a scan fails after partial progress. */
export function directoryCounts(items: readonly DirectorySyncItem[]): Record<DirectorySyncAction, number> {
  const counts = { created: 0, updated: 0, unchanged: 0, deleted: 0, failed: 0 }
  for (const { action } of items) counts[action]++
  return counts
}

// Recursive imports include directory rows, even when quota stops the
// first file. Use the same accounting for fresh and recovered jobs.
export function treeJobCounts(sync: DirectorySyncResult) {
  return {
    total: sync.items.length + (sync.unprocessed ?? 0), unprocessed: sync.unprocessed,
    imported: sync.created + sync.updated, skipped: sync.unchanged + sync.deleted, failed: sync.failed,
  }
}

/**
 * Synchronous selections fold children under a selected manual folder.
 * Snapshot membership before a disk scan can bind the folder. Binding a
 * directory covers its path, while only a successful file update covers a leaf.
 */
export class ManualRebuildPlan {
  private readonly bases = new Set<string>()
  private readonly folders = new Map<string, Map<string, DocumentHeader>>()
  private readonly uploads = new Map<string, Map<string, DocumentHeader>>()

  include(store: Store, baseId: string): void {
    if (this.bases.has(baseId)) return
    this.bases.add(baseId)
    const rows = documentHeaders(store, baseId)
    for (const row of rows) {
      if (row.sourceType === 'directory' && !row.sourcePath) this.folders.set(row.id, new Map())
    }
    for (const row of rows) {
      const folder = row.parentDirectoryId && this.folders.get(row.parentDirectoryId)
      if (!folder) continue
      folder.set(row.id, row)
      if (row.sourceType === 'file' && !row.sourcePath) this.uploads.set(row.id, folder)
    }
  }

  children(id: string): Iterable<DocumentHeader> | undefined {
    return this.folders.get(id)?.values()
  }

  recordUpdate(id: string): boolean {
    if (this.folders.has(id)) return false
    this.uploads.get(id)?.delete(id)
    return true
  }
}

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
      } else if (entry.isFile() && supportsDocument(entry.name)) {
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
