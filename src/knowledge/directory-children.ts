import type { KnowledgeDocument } from './types.js'

type Kind = 'file' | 'directory'

/**
 * One directory, one scan. Keep the caller's ordered list current for nested
 * bindings, but avoid scanning it for every disk entry. Multiple documents
 * with the same key are an ambiguity, never a first-match win.
 */
export class DirectoryChildren {
  private readonly positions = new Map<string, number>()
  private readonly matches = new Map<string, Set<KnowledgeDocument>>()

  constructor(
    private readonly rows: KnowledgeDocument[],
    private readonly pendingPaths: ReadonlyMap<string, string>,
    private readonly pathKey: (path: string) => string,
  ) {
    for (const [position, row] of rows.entries()) {
      this.positions.set(row.id, position)
      this.index(row)
    }
  }

  private key(row: KnowledgeDocument): string | undefined {
    const kind = row.sourceType
    if (kind !== 'file' && kind !== 'directory') return undefined
    if (row.sourcePath !== undefined) {
      return `${kind}:path:${this.pathKey(this.pendingPaths.get(row.id) ?? row.sourcePath)}`
    }
    // Legacy names use literal equality even on case-insensitive filesystems.
    return `${kind}:name:${kind === 'file' ? row.fileName ?? row.title : row.title}`
  }

  private index(row: KnowledgeDocument): void {
    const key = this.key(row)
    if (key === undefined) return
    let bucket = this.matches.get(key)
    if (!bucket) this.matches.set(key, bucket = new Set())
    bucket.add(row)
  }

  /** Publish a new or rebound snapshot only after the corresponding write. */
  put(row: KnowledgeDocument): void {
    const position = this.positions.get(row.id)
    if (position === undefined) {
      this.positions.set(row.id, this.rows.length)
      this.rows.push(row)
    } else {
      const previous = this.rows[position]
      if (previous === row) return
      const key = this.key(previous)
      if (key !== undefined) {
        const bucket = this.matches.get(key)!
        bucket.delete(previous)
        if (!bucket.size) this.matches.delete(key)
      }
      this.rows[position] = row
    }
    this.index(row)
  }

  resolve(kind: Kind, fullPath: string, name: string): { document?: KnowledgeDocument; ambiguous?: true } {
    const bucket = this.matches.get(`${kind}:path:${this.pathKey(fullPath)}`)
      ?? this.matches.get(`${kind}:name:${name}`)
    if (!bucket) return {}
    if (bucket.size > 1) return { ambiguous: true }
    return { document: bucket.values().next().value }
  }
}
