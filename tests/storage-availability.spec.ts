/**
 * Missing-storage policy: a production host without `storageDomain` must not
 * silently mount an ephemeral library. The memory fallback is an explicit
 * opt-in (vitest sets it globally; this file stubs it off), and every
 * store-backed HTTP route answers 503 `storage_unavailable`.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { createServer } from 'node:http'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Config } from '../src/knowledge/config.js'
import { KnowledgeService } from '../src/knowledge/index.js'
import { knowledgeRoute } from '../src/knowledge/http.js'
import { openStore, StorageUnavailableError } from '../src/knowledge/store.js'

const cleanups: Array<() => Promise<unknown>> = []
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()!()
})

describe('missing storageDomain', () => {
  it('refuses the implicit in-memory fallback and reports 503 over HTTP', async () => {
    vi.stubEnv('DSH_KNOWLEDGE_ALLOW_MEMORY', '0')
    const dir = await mkdtemp(join(tmpdir(), 'kb-storage-missing-'))
    cleanups.push(() => rm(dir, { recursive: true, force: true }))
    const ctx = new Context()
    ctx.provide('webServer', { register: () => () => {} })
    const fiber = await ctx.plugin(KnowledgeService, {
      ...Config(), embeddingProvider: 'none', embeddingModel: '', chunkStorePath: join(dir, 'chunks.sqlite'),
    })
    cleanups.push(() => fiber.dispose())
    const service = ctx.get('knowledge') as KnowledgeService
    await service.whenReady()
    expect(() => service.listBases()).toThrow(StorageUnavailableError)

    const route = knowledgeRoute(service)
    const server = createServer((request, response) => { void route.handler(request, response) })
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    cleanups.push(async () => { await new Promise<void>(resolve => { server.close(() => resolve()); server.closeAllConnections() }) })
    const port = (server.address() as { port: number }).port
    const response = await fetch(`http://127.0.0.1:${port}/knowledge/bases`)
    expect(response.status).toBe(503)
    const body = await response.json() as { ok: boolean; error?: { code?: string } }
    expect(body).toMatchObject({ ok: false, error: { code: 'storage_unavailable' } })
  })

  it('keeps the memory fallback available only behind the explicit opt-in', async () => {
    const memory = await openStore(undefined, { allowMemory: true })
    try {
      expect(memory.listBases()).toEqual([])
    } finally {
      await memory.close()
    }
    await expect(openStore(undefined)).rejects.toBeInstanceOf(StorageUnavailableError)
  })
})
