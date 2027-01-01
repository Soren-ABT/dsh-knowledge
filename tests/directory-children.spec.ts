import { describe, expect, it } from 'vitest'
import { DirectoryChildren } from '../src/knowledge/directory-children.js'
import type { KnowledgeDocument } from '../src/knowledge/types.js'

function file(id: string, props: Partial<KnowledgeDocument> = {}): KnowledgeDocument {
  return {
    id, baseId: 'b', sourceType: 'file', title: 'renamed', fileName: 'note.txt',
    createdAt: 1, charCount: 1, chunkCount: 1, ...props,
  }
}

const literal = (path: string) => path
const folded = (path: string) => path.replaceAll('\\', '/').toLocaleLowerCase('en-US')

describe('directory child lookup', () => {
  it('prefers a physical match and reports duplicate keys without picking a winner', () => {
    const bound = file('a', { sourcePath: 'dir/note.txt' })
    const rows = [file('b'), file('c'), bound]
    const lookup = new DirectoryChildren(rows, new Map(), folded)
    expect(lookup.resolve('file', 'DIR\\NOTE.TXT', 'note.txt').document).toBe(bound)
    expect(lookup.resolve('file', 'other/note.txt', 'note.txt')).toEqual({ ambiguous: true })
    lookup.put(file('d', { sourcePath: 'DIR/Note.txt' }))
    expect(lookup.resolve('file', 'dir/note.txt', 'note.txt')).toEqual({ ambiguous: true })
    lookup.put(file('d', { sourcePath: 'dir/moved.txt' }))
    expect(lookup.resolve('file', 'dir/note.txt', 'note.txt').document).toBe(bound)
  })

  it('keeps legacy filename and directory title comparisons literal and isolated by kind', () => {
    const row = file('a')
    const folder = file('b', { sourceType: 'directory', title: 'note.txt', fileName: 'unused' })
    const text = file('c', { sourceType: 'text', title: 'note.txt' })
    const lookup = new DirectoryChildren([row, folder, text], new Map(), folded)
    expect(lookup.resolve('file', 'dir/note.txt', 'note.txt').document).toBe(row)
    expect(lookup.resolve('directory', 'dir/note.txt', 'note.txt').document).toBe(folder)
    expect(lookup.resolve('file', 'dir/Note.txt', 'Note.txt')).toEqual({})
    expect(lookup.resolve('file', 'dir/renamed', 'renamed')).toEqual({})
    expect(lookup.resolve('directory', 'dir/unused', 'unused')).toEqual({})
  })

  it('updates the caller’s rows and drops a legacy key immediately after adoption', () => {
    const rows: KnowledgeDocument[] = []
    const lookup = new DirectoryChildren(rows, new Map(), literal)
    const old = file('a', { fileName: undefined, title: 'note.txt' })
    lookup.put(old)
    expect(lookup.resolve('file', 'dir/note.txt', 'note.txt').document).toBe(old)
    const bound = { ...old, sourcePath: 'dir/note.txt' }
    lookup.put(bound)
    lookup.put(bound)
    expect(lookup.resolve('file', 'elsewhere/note.txt', 'note.txt')).toEqual({})
    expect(lookup.resolve('file', 'dir/Note.txt', 'Note.txt')).toEqual({})
    const refreshed = { ...bound, title: 'custom' }
    lookup.put(refreshed)
    expect(lookup.resolve('file', 'dir/note.txt', 'note.txt').document).toBe(refreshed)
    expect(rows).toEqual([refreshed])
  })

  it('resolves pending moves through the current scan without changing the stored path', () => {
    const old = file('a', { sourcePath: 'old/note.txt' })
    const pending = new Map([[old.id, 'new/note.txt']])
    const lookup = new DirectoryChildren([old], pending, literal)
    expect(lookup.resolve('file', 'old/note.txt', 'note.txt')).toEqual({})
    expect(lookup.resolve('file', 'new/note.txt', 'note.txt').document?.sourcePath).toBe('old/note.txt')
    lookup.put({ ...old, sourcePath: 'new/note.txt' })
    expect(lookup.resolve('file', 'new/note.txt', 'note.txt').document?.sourcePath).toBe('new/note.txt')
  })

  it('normalizes each stored path and each query once on an unchanged flat scan', () => {
    const rows = Array.from({ length: 1000 }, (_, i) => file(String(i), { sourcePath: 'dir/' + i }))
    let calls = 0
    const lookup = new DirectoryChildren(rows, new Map(), path => { calls++; return path })
    const results = rows.map(row => lookup.resolve('file', row.sourcePath!, row.id).document?.id)
    expect(results).toEqual(rows.map(row => row.id))
    expect(calls).toBe(rows.length * 2)
  })
})
