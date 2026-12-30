import { describe, expect, it, vi } from 'vitest'
import type { SearchRequest, SearchResult } from '../src/knowledge/types.js'
import { buildAutoRetrieveMessage, registerAutoRetrieve } from '../src/tool-knowledge/auto-retrieve.js'

function fixture() {
  const bases = [{ id: 'a', name: 'Private' }, { id: 'b', name: 'Public' }]
  let selected = bases[0]
  const config = { autoRetrieve: true, autoRetrieveWeight: 3, searchMode: 'lexical', rerankModel: '' }
  const result: SearchResult = {
    query: '', mode: 'lexical', scoreKind: 'lexical_relevance', elapsedMs: 1, hits: [], total: 0, reranked: false,
  }
  const search = vi.fn(async (_request: SearchRequest) => result)
  const knowledge = {
    getConfig: () => config, getConfigFor: () => config, isEnabled: () => true,
    resolveInvocationScope: () => ({ all: bases, enabled: [selected] }),
    search, warn: vi.fn(), rerankSettings: () => undefined,
  }
  const agent = { id: 'same-agent', inject() {} }
  type Message = { id: string; source: { kind: string }; content: { type: string; text: string }[] }
  type Decision = { kind: 'enter'; messages: Message[]; startsRequestSeries: boolean }
  type PreStep = (
    data: { agent: typeof agent; messages: Message[]; signal: AbortSignal }, next: () => Promise<Decision>,
  ) => Promise<Decision>
  let run!: PreStep
  let dispose!: (data: { agent: typeof agent }) => void
  registerAutoRetrieve({
    knowledge,
    on(event: string, listener: PreStep | typeof dispose) {
      if (event === 'agent/pre-step') run = listener as PreStep
      if (event === 'agent/disposed') dispose = listener as typeof dispose
    },
    effect() {},
  } as unknown as Parameters<typeof registerAutoRetrieve>[0])
  const ask = (text: string, startsRequestSeries = false, signal = new AbortController().signal) => {
    const messages = [{ id: text, source: { kind: 'user' }, content: [{ type: 'text', text }] }]
    return run({ agent, messages, signal }, async () => ({ kind: 'enter', messages, startsRequestSeries }))
  }
  async function pause(text: string, signal?: AbortSignal) {
    let begin!: () => void
    let release!: () => void
    const started = new Promise<void>(resolve => { begin = resolve })
    const pending = new Promise<void>(resolve => { release = resolve })
    search.mockImplementationOnce(async () => {
      begin()
      await pending
      return result
    })
    const decision = ask(text, false, signal)
    await started
    return async () => { release(); await decision }
  }
  async function followUp() {
    await ask('what about the next invoice step?')
    return search.mock.calls.at(-1)![0].queries
  }
  const build = async (query: string, ...texts: string[]) => {
    const hits = texts.map((text, index) => ({
      docId: text, chunkId: text, baseId: selected.id, index: 0, score: 0.9 - index * 0.05, text, documentTitle: 'Guide',
    }))
    search.mockResolvedValueOnce({ ...result, hits, total: hits.length })
    return buildAutoRetrieveMessage(knowledge as never, agent, query)
  }
  return { ask, pause, followUp, build, switchScope: () => { selected = bases[1] }, dispose: () => dispose({ agent }) }
}

describe('automatic retrieval follow-up history', () => {
  it.each(['scope change', 'series reset', 'agent disposal'])('discards a late prompt after %s', async change => {
    const { pause, ask, followUp, switchScope, dispose } = fixture()
    const finish = await pause('hidden personnel payroll')
    if (change === 'scope change') switchScope()
    if (change === 'agent disposal') dispose()
    await ask('onboarding process', change === 'series reset')
    await finish()
    expect(await followUp()).toEqual(['next invoice step onboarding process'])
  })

  it('preserves admission order even when two searches complete in reverse', async () => {
    const { pause, ask, followUp } = fixture()
    const finish = await pause('expense policy')
    await ask('onboarding process')
    await finish()
    expect(await followUp()).toEqual(['next invoice step onboarding process expense policy'])
  })

  it('never lets an older completion evict either of the last two admitted prompts', async () => {
    const { pause, ask, followUp } = fixture()
    const finish = await pause('expense policy')
    await ask('onboarding process')
    await ask('travel allowance')
    await finish()
    expect(await followUp()).toEqual(['next invoice step travel allowance onboarding process'])
  })

  it('does not remember an aborted prompt or evict the previous one', async () => {
    const { pause, ask, followUp } = fixture()
    await ask('onboarding process')
    const controller = new AbortController()
    const finish = await pause('expense policy', controller.signal)
    controller.abort()
    await finish()
    expect(await followUp()).toEqual(['next invoice step onboarding process'])
  })

  it('keeps the newest topic throttled while remembering evidence delivered out of order', async () => {
    const { build } = fixture()
    const first = await build('annual leave', 'Annual leave requires approval.')
    const second = await build('travel allowance', 'Travel allowance is per day.')
    second!.commit()
    first!.commit()
    const follow = await build('travel allowance', 'Travel allowance includes rail.', 'Travel allowance excludes tolls.')
    const text = follow!.message.content[0].text
    expect(text).toContain('includes rail')
    expect(text).not.toContain('excludes tolls')
    expect(await build('annual leave', 'Annual leave requires approval.')).toBeUndefined()
  })
})
