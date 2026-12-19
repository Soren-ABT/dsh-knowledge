import { describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { DomainFacility } from '@deepseek-ai/dsh-storage-domain'
import type { StorageBackend, KvUnit, KvUnitDescriptor } from '@deepseek-ai/dsh-storage'
import { knowledgeDomainSpec } from '../src/knowledge/domain.js'

/** In-memory stand-in for the storage backend's KV facet: records live in a map, one put per record. */
function fakeBackend() {
  const tables = new Map<string, Map<string, unknown>>()
  let global: unknown = null
  const opened: KvUnitDescriptor[] = []
  const puts: Array<[string, string]> = []
  let loadAllCalls = 0

  const backend: StorageBackend = {
    kv: {
      open: async (descriptor) => {
        opened.push(descriptor)
        for (const table of descriptor.tables) {
          if (!tables.has(table)) tables.set(table, new Map())
        }
        const unit: KvUnit = {
          loadAll: async () => {
            loadAllCalls++
            return {
              tables: Object.fromEntries(descriptor.tables.map(table => [
                table,
                Object.fromEntries(tables.get(table) ?? []),
              ])),
              global,
            }
          },
          putRecord: async (table, key, value) => {
            puts.push([table, key])
            tables.get(table)?.set(key, structuredClone(value))
          },
          deleteRecord: async (table, key) => {
            tables.get(table)?.delete(key)
          },
          deleteRecords: async (table, keys) => {
            for (const key of keys) tables.get(table)?.delete(key)
          },
          setGlobal: async (value) => { global = structuredClone(value) },
          close: async () => {},
        }
        return unit
      },
    },
    close: async () => {},
  }
  return { backend, opened, puts, state: { loadAll: () => loadAllCalls } }
}

function openFacility(backend: StorageBackend): { ctx: Context; facility: DomainFacility } {
  const ctx = new Context()
  ctx.provide('storage', { backend: { get: (name: string) => {
    if (name !== 'fake') throw new Error(`unexpected backend route: ${name}`)
    return backend
  } } })
  return { ctx, facility: new DomainFacility(ctx, { backend: 'fake' }) }
}

const base = { id: 'base-1', name: 'Library', description: '', createdAt: 1, updatedAt: 1 }
const document = {
  id: 'doc-1', baseId: base.id, title: 'Record layout', sourceType: 'text' as const,
  charCount: 12, chunkCount: 0, createdAt: 1,
}

describe('knowledge metadata storage layout', () => {
  it('asks the storage backend for per-record layout and writes one record per metadata change', async () => {
    const { backend, opened, puts, state } = fakeBackend()
    const { facility } = openFacility(backend)
    const domain = await facility.open(knowledgeDomainSpec)

    expect(opened).toHaveLength(1)
    expect(opened[0]?.layout).toBe('per-record')
    expect(opened[0]?.tables).toEqual(['bases', 'documents'])
    expect(state.loadAll()).toBe(1)

    await domain.table('bases').put(base.id, base)
    await domain.table('documents').put(document.id, document)
    await domain.table('documents').update(document.id, current => ({
      ...current, title: 'Updated record layout',
    }))

    expect(puts).toEqual([
      ['bases', 'base-1'],
      ['documents', 'doc-1'],
      ['documents', 'doc-1'],
    ])
    // Metadata writes never reload or rewrite the whole unit snapshot.
    expect(state.loadAll()).toBe(1)
    expect(domain.table('bases').get(base.id)).toEqual(base)
    expect(domain.table('documents').get(document.id)?.title).toBe('Updated record layout')

    await domain.close()
  })

  it('rehydrates each record from the backend after the domain is reopened', async () => {
    const { backend, opened, state } = fakeBackend()
    const first = openFacility(backend).facility
    const firstDomain = await first.open(knowledgeDomainSpec)
    await firstDomain.table('bases').put(base.id, base)
    await firstDomain.table('documents').put(document.id, document)
    await firstDomain.close()

    const second = openFacility(backend).facility
    const secondDomain = await second.open(knowledgeDomainSpec)
    expect(opened).toHaveLength(2)
    expect(opened[1]?.layout).toBe('per-record')
    expect(state.loadAll()).toBe(2)
    expect(secondDomain.table('bases').get(base.id)).toEqual(base)
    expect(secondDomain.table('documents').get(document.id)).toEqual(document)
    await secondDomain.close()
  })
})
