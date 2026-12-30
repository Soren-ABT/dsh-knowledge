import { afterEach, describe, expect, it } from 'vitest'
import { createServer } from 'node:http'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { ProcessingGate, ProcessingPausedError } from '../src/knowledge/processing-gate.js'
import { MaintenanceReceipts } from '../src/knowledge/maintenance-receipts.js'
import { KnowledgeService, Config } from '../src/knowledge/index.js'
import { knowledgeRoute } from '../src/knowledge/http.js'
import { ConflictError, ExportCancelledError } from '../src/knowledge/service-errors.js'

const dirs: string[] = []
const disposers: Array<() => Promise<void> | void> = []

afterEach(async () => {
  while (disposers.length > 0) await disposers.pop()!()
  while (dirs.length > 0) await rm(dirs.pop()!, { recursive: true, force: true })
})

async function createTestService(): Promise<KnowledgeService> {
  const ctx = new Context()
  ctx.provide('webServer', { register: () => () => {} })
  const fiber = await ctx.plugin(KnowledgeService, Config({ embeddingProvider: 'none' } as Config))
  disposers.push(() => fiber.dispose())
  const service = ctx.get('knowledge') as unknown as KnowledgeService
  await service.whenReady()
  return service
}

describe('ProcessingGate unit behavior', () => {
  it('pauses waiters, wakes them on resume, and restarts repeatable local steps', async () => {
    const shutdown = new AbortController()
    const deleting = new Set<string>()
    const gate = new ProcessingGate(shutdown.signal, deleting)
    const transitions: boolean[] = []
    const off = gate.onChange(paused => transitions.push(paused))

    let attempts = 0
    const running = gate.run('b1', undefined, async attempt => {
      attempts += 1
      if (attempts === 1) {
        gate.pause()
        attempt.throwIfAborted()
      }
      return 'completed'
    })

    await new Promise(resolve => setTimeout(resolve, 15))
    expect(gate.paused).toBe(true)
    expect(attempts).toBe(1)
    gate.resume()
    expect(await running).toBe('completed')
    expect(attempts).toBe(2)
    expect(transitions).toEqual([true, false])
    off()
  })

  it('aborts paused directory scan when a delete arrives for that base', async () => {
    const shutdown = new AbortController()
    const deleting = new Set<string>()
    const gate = new ProcessingGate(shutdown.signal, deleting)
    gate.pause()
    const waiting = gate.withDirectory('b1', () => gate.wait('b1'))
    await gate.deletingDocument('b1', async () => {
      await expect(waiting).rejects.toMatchObject({ name: 'AbortError' })
    })
  })
})

describe('MaintenanceReceipts', () => {
  it('tracks running, completed, failed, and cancelled operations scoped by owner', async () => {
    const receipts = new MaintenanceReceipts()
    let release!: () => void
    const pending = receipts.run('owner-a', 'op-0000000000000001', () => new Promise<string>(r => { release = () => r('ok') }))
    expect(receipts.get('owner-a', 'op-0000000000000001')).toEqual({ state: 'running' })
    expect(receipts.get('owner-b', 'op-0000000000000001')).toBeUndefined()
    release()
    await pending
    expect(receipts.get('owner-a', 'op-0000000000000001')).toEqual({ state: 'completed', result: 'ok' })

    await expect(receipts.run('owner-a', 'op-0000000000000002', async () => { throw new ExportCancelledError() })).rejects.toThrow(ExportCancelledError)
    expect(receipts.get('owner-a', 'op-0000000000000002')).toMatchObject({ state: 'cancelled', code: 'export_cancelled', status: 409 })

    await expect(receipts.run('owner-a', 'op-0000000000000003', async () => { throw new ConflictError('busy') })).rejects.toThrow(ConflictError)
    expect(receipts.get('owner-a', 'op-0000000000000003')).toMatchObject({ state: 'failed', code: 'conflict', status: 409 })
  })
})

describe('KnowledgeService pause, resume, notifications, and base export', () => {
  it('blocks new imports while paused and resumes cleanly', async () => {
    const service = await createTestService()
    const base = await service.createBase({ name: 'Operational Base' })

    expect(service.processingStatus().paused).toBe(false)
    expect(service.processingStatus().phase).toBe('running')

    await service.pauseAllProcessing()
    expect(service.processingStatus().paused).toBe(true)
    expect(service.processingStatus().phase).toBe('released')

    await expect(service.addTextDocument({ baseId: base.id, title: 'Note', content: 'Hello' })).rejects.toThrow(ProcessingPausedError)

    await service.resumeAllProcessing()
    expect(service.processingStatus().paused).toBe(false)
    expect(service.processingStatus().phase).toBe('running')

    const doc = await service.addTextDocument({ baseId: base.id, title: 'Note', content: 'Hello resumed world' })
    expect(doc.chunkCount).toBeGreaterThan(0)

    const pipeline = service.pipelineSnapshot(base.id)
    expect(pipeline.embedding.documents).toBe(1)
    expect(pipeline.processing.paused).toBe(false)
  })

  it('stores and marks notifications read and exports a base archive cleanly', async () => {
    const service = await createTestService()
    const base = await service.createBase({ name: 'Exportable Base', config: { embeddingApiKey: 'secret-key' } })
    await service.addTextDocument({ baseId: base.id, title: 'Spec', content: 'Portable archive payload' })

    service.notify('public', 'export', 'Export Ready', 'Archive created', base.id)
    const notes = service.notifications('public')
    expect(notes).toHaveLength(1)
    expect(notes[0]!.read).toBe(false)
    service.markNotificationRead(notes[0]!.id, 'public')
    expect(service.notifications('public')[0]!.read).toBe(true)

    const outDir = await mkdtemp(join(tmpdir(), 'kb-service-export-'))
    dirs.push(outDir)
    const est = await service.estimateBaseExport(base.id)
    expect(est.bytes).toBeGreaterThan(0)

    const exported = await service.exportBase(base.id, outDir)
    expect(exported.documents).toBe(1)
    expect(exported.chunks).toBeGreaterThan(0)
    expect(exported.path.endsWith('.tar.7z')).toBe(true)
    expect(exported.cleanupPending).toBe(false)
    expect(exported.resumeFailed).toBe(false)
    expect(service.processingStatus().paused).toBe(false)

    // Verify revision-checked delete
    const dir = await service.createDirectory(base.id, 'Folder')
    await service.addTextDocument({ baseId: base.id, title: 'Child', content: 'Child body', parentDirectoryId: dir.id })
    const impacts = service.getDeleteImpacts([dir.id])
    expect(impacts).toHaveLength(1)
    expect(impacts[0]!.requiresRecursive).toBe(true)
    await expect(service.deleteDocuments([dir.id], { recursive: true, revisions: { [dir.id]: 'bad' } })).rejects.toThrow(ConflictError)
    const deleted = await service.deleteDocuments([dir.id], { recursive: true, revisions: { [dir.id]: impacts[0]!.revision! } })
    expect(deleted.deleted).toBe(2)

    // Verify directory import creates a trackable job
    const srcDir = await mkdtemp(join(tmpdir(), 'kb-dir-import-'))
    dirs.push(srcDir)
    await writeFile(join(srcDir, 'a.txt'), 'Directory file content')
    const job = await service.importDirectory({ baseId: base.id, path: srcDir })
    expect(job.total).toBe(1)
  })

  it('serves pause/resume, pipeline, notifications, delete-impact, export, and operation receipts over HTTP', async () => {
    const service = await createTestService()
    const base = await service.createBase({ name: 'HTTP Ops Base' })
    await service.addTextDocument({ baseId: base.id, title: 'Doc', content: 'HTTP archive body' })
    const route = knowledgeRoute(service)
    const server = createServer((req, res) => route.handler(req, res))
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    disposers.push(() => new Promise<void>(resolve => server.close(() => resolve())))
    const addr = server.address()
    if (addr === null || typeof addr === 'string') throw new Error('no port')
    const url = (path: string) => `http://127.0.0.1:${addr.port}/knowledge${path}`

    const pauseRes = await fetch(url('/processing/pause'), { method: 'POST' })
    expect(pauseRes.status).toBe(200)
    expect((await pauseRes.json() as { value: { paused: boolean } }).value.paused).toBe(true)

    const blocked = await fetch(url(`/bases/${base.id}/documents`), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ title: 'Blocked', content: 'Should reject while paused' }),
    })
    expect(blocked.status).toBe(409)
    expect((await blocked.json() as { error: { code: string } }).error.code).toBe('processing_paused')

    const resumeRes = await fetch(url('/processing/resume'), { method: 'POST' })
    expect(resumeRes.status).toBe(200)

    const pipeRes = await fetch(url(`/pipeline?baseId=${encodeURIComponent(base.id)}`))
    expect(pipeRes.status).toBe(200)
    expect((await pipeRes.json() as { value: { embedding: { documents: number } } }).value.embedding.documents).toBe(1)

    service.notify('public', 'info', 'Hello', 'Body')
    const notesRes = await fetch(url('/notifications'))
    const notesJson = await notesRes.json() as { value: Array<{ id: string; read: boolean }> }
    expect(notesJson.value).toHaveLength(1)
    await fetch(url(`/notifications/${notesJson.value[0]!.id}/read`), { method: 'POST' })
    const afterRead = await (await fetch(url('/notifications'))).json() as { value: Array<{ read: boolean }> }
    expect(afterRead.value[0]!.read).toBe(true)

    const outDir = await mkdtemp(join(tmpdir(), 'kb-http-export-'))
    dirs.push(outDir)
    const opId = 'export-op-0000000001'
    const expRes = await fetch(url(`/bases/${base.id}/export`), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ directory: outDir, operationId: opId }),
    })
    expect(expRes.status).toBe(200)
    const receiptRes = await fetch(url(`/operations/${opId}`))
    expect((await receiptRes.json() as { value: { state: string } }).value.state).toBe('completed')
  })
})
