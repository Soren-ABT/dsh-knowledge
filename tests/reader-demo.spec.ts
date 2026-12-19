import { expect, it, vi, afterEach } from 'vitest'
import { MathScratch } from '../src/tool-knowledge/research-math.js'
import { registerResearchMode } from '../src/tool-knowledge/research-mode.js'
import { IndexClient } from '../src/bridge.js'

afterEach(() => { vi.unstubAllEnvs() })

it('keeps research mode off unless the operator enables it', () => {
  vi.stubEnv('DSH_KNOWLEDGE_RESEARCH_ONLY', '')
  const hooks = new Map<string, Function>()
  const guard = vi.fn()
  const host = {
    systemPrompt: { section: vi.fn() },
    tools: { guard, register: vi.fn(), get: (name: string) => name !== 'web_search' },
    on: (name: string, fn: Function) => hooks.set(name, fn),
  }
  registerResearchMode(host as never)
  expect(guard).not.toHaveBeenCalled()
  vi.stubEnv('DSH_KNOWLEDGE_RESEARCH_ONLY', '1')
  registerResearchMode(host as never)
  const restrict = vi.fn()
  return hooks.get('agent/created')!({ agent: { ctx: { tools: { restrict } } } }).then(async () => {
    const allowed = restrict.mock.calls[0]![0].allow
    expect(allowed).toContain('knowledge_math')
    expect(allowed).toContain('web_fetch')
    expect(allowed).not.toContain('web_search')
    for (const name of ['bash', 'write', 'ask_user_question', 'todo_write', 'plugin_manager']) {
      expect(allowed).not.toContain(name)
      expect(guard.mock.calls[0]![0]({ name })).toBeTruthy()
    }
    const role = host.systemPrompt.section.mock.calls[0]![0]
    expect(role.text).toContain('knowledge base retrieval system')
    const assembly = hooks.get('system-prompt/assemble')!
    const policy = { name: 'deployment:persona-prefix', text: 'Follow the internal access policy.' }
    const filtered = await assembly({}, {}, async () => ({ sections: [
      { name: 'deployment:persona-prefix', text: 'You are a coding agent powered by the {{model}} model.' },
      { name: 'context:file-reference', text: 'Look up @files' },
      policy, role,
    ] }))
    expect(filtered.sections).toEqual([policy, role])
    const messages = ['user', 'dsh-knowledge', 'skill-catalog', 'time-context', 'runtime-context'].map(kind => ({ source: { kind } }))
    const result = await hooks.get('agent/pre-step')!({}, async () => ({ kind: 'enter', messages }))
    expect(result.messages).toEqual([messages[4], messages[0], messages[1]])
    expect(result.messages[1]).toBe(messages[0])
    // Unchanged context has already been committed by the host. A new
    // question must not inject a second copy, or reorder tool continuations.
    for (const next of [messages.slice(0, 2), [messages[1], messages[4]]]) {
      const step = await hooks.get('agent/pre-step')!({}, async () => ({ kind: 'enter', messages: next }))
      expect(step.messages).toEqual(next)
    }
  })
})

it('keeps arithmetic data in the owning session and releases its quota on deletion', async () => {
  const scratch = new MathScratch(17)
  const one = {}
  const two = {}
  const calc = (s: object, code: string) => scratch.run(s, code, 'test', AbortSignal.timeout(5000))
  expect(await calc(one, 'x = mean([6, 8])\nprint(x * 2)')).toBe('14')
  expect(await calc(one, 'print(x + 1)')).toBe('8')
  await expect(calc(two, 'x')).rejects.toThrow()
  await expect(calc(two, 'x = 4')).rejects.toThrow(/limit/)
  scratch.remove(one)
  expect(await calc(two, 'x = 4\nsqrt(x)')).toBe('2')
  await expect(calc(one, 'x')).rejects.toThrow()
  await expect(calc(two, 'import math')).rejects.toThrow()
  await expect(calc(two, '2 ** 100000')).rejects.toThrow()
  await expect(calc(two, 'x = 9007199254740993\nprint(x)')).rejects.toThrow()
  expect(await calc(two, 'print(x)')).toBe('4')
  await expect(scratch.run(one, '1+2', 'a/b', AbortSignal.timeout(500))).rejects.toThrow()
})

it('returns a warming response throughout a turn and retries on a fresh turn', async () => {
  const handler = vi.fn(async (channel: { read(): Promise<unknown>; send(value: object): void }) => {
    await channel.read()
    channel.send({ kind: 'warming' })
  })
  const client = new IndexClient(handler, 'http://127.0.0.1')
  try {
    await expect(client.watch('chat', 'one', undefined, vi.fn())).rejects.toThrow(/warming up/)
    await expect(client.request('chat', AbortSignal.timeout(1000), { kind: 'search' })).rejects.toThrow(/warming up/)
    await expect(client.watch('chat', 'two', undefined, vi.fn())).rejects.toThrow(/retry/)
    expect(handler).toHaveBeenCalledTimes(2)
  } finally { client.dispose() }
})
