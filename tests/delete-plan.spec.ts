import { describe, expect, it } from 'vitest'
import { MemoryStore } from '../src/knowledge/memory-store.js'
import { checkDeletion, planDeletion } from '../src/knowledge/delete-plan.js'
import { ConflictError, DirectorySourceError, InvalidRequestError } from '../src/knowledge/service-errors.js'
import type { KnowledgeBase, KnowledgeDocument } from '../src/knowledge/types.js'

const base: KnowledgeBase = { id: 'b1', name: 'Base 1', description: '', createdAt: 1, updatedAt: 1 }

function makeDoc(overrides: Partial<KnowledgeDocument> & Pick<KnowledgeDocument, 'id' | 'sourceType'>): KnowledgeDocument {
  return {
    baseId: 'b1',
    title: overrides.id,
    charCount: 100,
    chunkCount: overrides.sourceType === 'directory' ? 0 : 3,
    createdAt: 1,
    updatedAt: 1,
    ...overrides,
  }
}

describe('delete-plan using indexed DocumentCatalog', () => {
  it('folds overlapping directory + descendant selections and computes exact subtree impact', async () => {
    const store = new MemoryStore()
    await store.putBase(base)
    await store.putDocument(makeDoc({ id: 'dir-root', sourceType: 'directory' }))
    await store.putDocument(makeDoc({ id: 'dir-sub', sourceType: 'directory', parentDirectoryId: 'dir-root' }))
    await store.putDocument(makeDoc({ id: 'file-a', sourceType: 'file', parentDirectoryId: 'dir-root', rawFilePath: 'b1/a.pdf', chunkCount: 4 }))
    await store.putDocument(makeDoc({ id: 'file-b', sourceType: 'file', parentDirectoryId: 'dir-sub', rawFilePath: 'b1/b.pdf', chunkCount: 5 }))
    await store.putDocument(makeDoc({ id: 'unrelated', sourceType: 'text', chunkCount: 10 }))

    const plan = planDeletion(store, ['dir-root', 'file-b', 'dir-sub'])
    expect(plan.impacts).toHaveLength(1)
    const impact = plan.impacts[0]!
    expect(impact.documentId).toBe('dir-root')
    expect(impact.directories).toBe(2)
    expect(impact.files).toBe(2)
    expect(impact.chunks).toBe(9)
    expect(impact.rawSnapshots).toBe(2)
    expect(impact.requiresRecursive).toBe(true)
    expect(impact.revision).toMatch(/^[0-9a-f]{64}$/)
  })

  it('requires recursive confirmation for non-empty directories and rejects stale revisions', async () => {
    const store = new MemoryStore()
    await store.putBase(base)
    await store.putDocument(makeDoc({ id: 'dir', sourceType: 'directory' }))
    await store.putDocument(makeDoc({ id: 'child', sourceType: 'file', parentDirectoryId: 'dir' }))

    const plan = planDeletion(store, ['dir'])
    expect(() => checkDeletion(plan.impacts, { recursive: false })).toThrow(DirectorySourceError)
    expect(() => checkDeletion(plan.impacts, { recursive: true, revisions: { dir: 'stale-hash' } })).toThrow(ConflictError)
    expect(() => checkDeletion(plan.impacts, { recursive: true, revisions: { dir: plan.impacts[0]!.revision! } })).not.toThrow()
  })

  it('detects cyclic directory hierarchies and rejects empty selections', async () => {
    const store = new MemoryStore()
    await store.putBase(base)
    await store.putDocument(makeDoc({ id: 'd1', sourceType: 'directory', parentDirectoryId: 'd2' }))
    await store.putDocument(makeDoc({ id: 'd2', sourceType: 'directory', parentDirectoryId: 'd1' }))

    expect(() => planDeletion(store, [])).toThrow(InvalidRequestError)
    expect(() => planDeletion(store, ['d1'])).toThrow(ConflictError)
  })
})
