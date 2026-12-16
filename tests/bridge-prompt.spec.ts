import { afterEach, describe, expect, it, vi } from 'vitest'
import { apply, IndexClient } from '../src/bridge.js'

function harness() {
  vi.stubEnv('DSH_KNOWLEDGE_REQUIRE_READER', '1')
  vi.stubEnv('DSH_KNOWLEDGE_SERVER_URL', '')
  vi.stubEnv('DSH_KNOWLEDGE_BRIDGE_SOCKET', '/unused')
  vi.stubEnv('DSH_KNOWLEDGE_PUBLIC_ORIGIN', 'https://kb.example')
  const hooks = new Map<string, Function>()
  const tools = new Map<string, Function>()
  const sections: { name: string; text: string; order: number }[] = []
  apply({
    systemPrompt: { section: (value: typeof sections[number]) => sections.push(value) },
    effect() {}, inject() {},
    on(name: string, fn: Function) { hooks.set(name, fn) },
    tools: { register(tool: { name: string; execute: Function }) { tools.set(tool.name, tool.execute) } },
  } as never)
  const signal = new AbortController().signal
  const agent = { id: 'agent' }
  const message = { source: { kind: 'user' }, id: 'prompt', content: [{ type: 'text', text: 'What does the policy say?' }] }
  const turn = (abort = signal) => hooks.get('agent/pre-step')!({ agent, messages: [message], signal: abort },
    async () => ({ kind: 'enter', messages: [message] }))
  const search = () => tools.get('knowledge_search')!({ query: 'policy' }, { agent, signal })
  const prompt = () => ({ sections })
  const request = () => hooks.get('agent/request')!({ agent }, async () => ({ provider: 'local', temperature: 0 }))
  return { turn, search, prompt, request }
}

describe('signed-in chat bridge', () => {
  afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs() })

  it('uses the configured chat temperature without altering the selected provider', async () => {
    vi.stubEnv('DSH_KNOWLEDGE_GROUNDED', '1')
    vi.stubEnv('DSH_KNOWLEDGE_CHAT_TEMPERATURE', '0.6')
    const profile = harness()
    expect(await profile.request()).toEqual({ provider: 'local', temperature: 0.6 })
    const { text } = (await profile.prompt()).sections[0]!
    expect(text).toContain('casual conversation')
    expect(text).toContain('knowledge_list_bases')
    expect(text).toContain('knowledge_search')
  })

  it('retains citation instructions without requesting a service catalog', async () => {
    const usage = vi.spyOn(IndexClient.prototype, 'usage').mockResolvedValue('Private catalog')
    const { sections } = await harness().prompt()
    expect(usage).not.toHaveBeenCalled()
    expect(sections).toHaveLength(1)
    expect(sections[0].order).toBe(110)
    expect(sections[0].text).toContain('Markdown blockquotes')
    expect(sections[0].text).toContain('same line')
    expect(sections[0].text).not.toContain('Private catalog')
  })

  it('keeps the status local to the failing turn and distinguishes an empty result', async () => {
    vi.spyOn(IndexClient.prototype, 'watch').mockRejectedValueOnce(new DOMException('deadline', 'TimeoutError')).mockResolvedValue('ok')
    vi.spyOn(IndexClient.prototype, 'request').mockResolvedValueOnce(null)
    const { turn } = harness()
    const { messages } = await turn()
    expect(messages[1].source.kind).toBe('dsh-knowledge')
    expect(messages[1].content[0].text).toContain('technical difficulties')
    expect((await turn()).messages).toHaveLength(1)
  })

  it('handles a disconnected search without disclosing network details or hiding cancellation', async () => {
    const error = Object.assign(new Error('private address'), { code: 'ECONNREFUSED' })
    vi.spyOn(IndexClient.prototype, 'request').mockRejectedValue(error)
    const { search } = harness()
    const { text } = await search()
    expect(text).toContain('technical difficulties')
    expect(text).not.toContain('private address')
    vi.spyOn(IndexClient.prototype, 'watch').mockImplementation(async () => {
      controller.abort(new Error('cancelled'))
      throw error
    })
    const controller = new AbortController()
    await expect(harness().turn(controller.signal)).rejects.toThrow('cancelled')
  })
})
