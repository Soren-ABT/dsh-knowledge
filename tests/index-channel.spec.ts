import { describe, expect, it } from 'vitest'
import { spawnSync } from 'node:child_process'
import { mkdtemp, rm, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { exchange, MAX_INDEX_EVENTS, serveIndex } from '../src/tool-knowledge/index-channel.js'
import { promptReaderCookie, singleCookieValue } from '../src/tool-knowledge/chat-reader-admission.js'
import { registerBridge } from '../src/bridge.js'

it('can replay a full timeline in one burst', async () => {
  await exchange(async server => {
    await server.read()
    server.send({ kind: 'attached' })
    for (let seq = 1; seq <= MAX_INDEX_EVENTS; seq++) server.send({ kind: 'progress', seq })
    server.send({ kind: 'result' })
  }, AbortSignal.timeout(3000), async client => {
    client.send({ kind: 'research' })
    expect(await client.read()).toEqual({ kind: 'attached' })
    for (let seq = 1; seq <= MAX_INDEX_EVENTS; seq++) expect(await client.read()).toEqual({ kind: 'progress', seq })
    expect(await client.read()).toEqual({ kind: 'result' })
  })
})

it('parses chat reader cookies safely across whitespace and rejects duplicates', () => {
  const token = 'a'.repeat(43)
  expect(promptReaderCookie(`dsh_kb_chat_reader=${token}`)).toBe(token)
  expect(promptReaderCookie(`other=1; dsh_kb_chat_reader = ${token} `)).toBe(token)
  expect(promptReaderCookie(`dsh_kb_chat_reader=${token}; dsh_kb_chat_reader=${'b'.repeat(43)}`)).toBeUndefined()
  expect(singleCookieValue('a = 1; b=2', 'a')).toBe('1')
})

describe('bridge outage prompt gating', () => {
  function runPreStep(grounded: boolean) {
    const prev = process.env.DSH_KNOWLEDGE_GROUNDED
    if (grounded) process.env.DSH_KNOWLEDGE_GROUNDED = '1'
    else delete process.env.DSH_KNOWLEDGE_GROUNDED
    const listeners = new Map<string, (...args: any[]) => any>()
    const ctx = {
      on(event: string, listener: (...args: any[]) => any) {
        listeners.set(event, listener)
        return () => listeners.delete(event)
      },
      effect() {},
      systemPrompt: { section() {} },
      tools: { register() {} },
    }
    // Closing immediately without replying triggers 'Indexer disconnected.' -> outage notice.
    const failingEndpoint = async () => {}
    try {
      registerBridge(ctx as never, failingEndpoint, 'https://kb.example')
      const preStep = listeners.get('agent/pre-step')!
      const userMsg = { id: 'm1', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'Hello world' }] }
      return preStep(
        { agent: { id: 'a1' }, messages: [userMsg], signal: new AbortController().signal },
        async () => ({ kind: 'enter', messages: [userMsg] }),
      )
    } finally {
      if (prev === undefined) delete process.env.DSH_KNOWLEDGE_GROUNDED
      else process.env.DSH_KNOWLEDGE_GROUNDED = prev
    }
  }

  it('does NOT inject outage hijack instructions during ordinary (non-grounded) chats', async () => {
    const decision = await runPreStep(false)
    expect(decision.messages).toHaveLength(1)
    expect(decision.messages[0].id).toBe('m1')
  })

  it('injects outage notice when grounded mode is explicitly enabled', async () => {
    const decision = await runPreStep(true)
    expect(decision.messages).toHaveLength(2)
    expect(decision.messages[1].source.kind).toBe('dsh-knowledge')
    expect(decision.messages[1].content[0].text).toContain('Knowledge status for this turn only')
  })
})

describe.runIf(process.platform !== 'win32')('private index connection', () => {
  it('reclaims a crashed listener without replacing a live server or regular file', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'kb-restart-'))
    const path = join(dir, 'index.sock')
    const handle = async (peer: import('../src/tool-knowledge/index-channel.js').Channel) => {
      await peer.read()
      peer.send({ ok: true })
    }
    try {
      const crash = spawnSync(process.execPath, ['-e',
        "require('node:net').createServer().listen(process.argv[1], () => process.exit(0))", path], { timeout: 5000 })
      expect(crash.status).toBe(0)
      const close = await serveIndex(path, handle)
      try {
        await expect(serveIndex(path, handle)).rejects.toThrow('already listening')
        expect(await exchange(path, AbortSignal.timeout(2000), async peer => {
          peer.send({ request: true })
          return peer.read()
        })).toEqual({ ok: true })
      } finally { await close() }
      await writeFile(path, 'preserve')
      await expect(serveIndex(path, handle)).rejects.toThrow('occupied')
      expect(await readFile(path, 'utf8')).toBe('preserve')
    } finally { await rm(dir, { recursive: true, force: true }) }
  })

  it('aborts outstanding inference on Stop even while nobody is reading', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'kb-stop-'))
    const path = join(dir, 'channel.sock')
    const stop = new AbortController()
    let resolve!: () => void
    const disconnected = new Promise<void>(done => { resolve = done })
    const close = await serveIndex(path, async peer => {
      await peer.read()
      peer.signal.addEventListener('abort', () => resolve(), { once: true })
      peer.send({ waiting: true })
      await disconnected
    })
    try {
      await expect(exchange(path, stop.signal, async peer => {
        peer.send({ request: true })
        await peer.read()
        stop.abort()
        await peer.read()
      })).rejects.toMatchObject({ name: 'AbortError' })
      await disconnected
    } finally {
      await close()
      await rm(dir, { recursive: true, force: true })
    }
  })
})
