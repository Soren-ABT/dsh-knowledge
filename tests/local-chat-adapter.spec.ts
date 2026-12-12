import { describe, expect, it } from 'vitest'
import { BlockAssembler, ReasoningEffortId, ToolCallId, type GenerateOptions } from '@deepseek-ai/dsh-llm'
import { LocalChatAdapter } from '../src/tool-knowledge/local-chat-adapter.js'
import { originalSourceUrl } from '../src/knowledge/citations.js'

const origin = 'http://127.0.0.1:3098'
const user = (text: string) => ({ role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text }] } as const)
const question = user('When might the Aster site open?')
const files = ['Handover.txt', 'Commissioning.txt', 'Clearance.txt']
const href = (index: number) => originalSourceUrl(origin, 'doc-' + index, index, 'passage-' + index, 'rev')!
const link = (index: number) => `[${files[index]}](${href(index)})`
function read(index: number, name: string, content = link(index)) {
  const id = ToolCallId('call-' + index)
  return [
    { role: 'assistant', content: [{ type: 'tool-call', name, id, arguments: JSON.stringify({ documentId: 'doc-' + index }) }] },
    { role: 'tool', toolCallId: id, content: [{ type: 'text', text: content }] },
  ]
}
async function run(messages: unknown[], response: string, thinking = true, purpose?: 'session-title') {
  let payload = ''
  const adapter = new LocalChatAdapter({
    async request(data, _, emit) {
      payload = JSON.stringify(data)
      emit({ choices: [{ delta: { reasoning_content: 'Local fixture' } }] })
      for (const content of response) emit({ choices: [{ delta: { content } }] })
      emit({ choices: [{ finish_reason: 'stop' }] })
    },
  }, () => origin)
  const assembled = new BlockAssembler()
  let streamed = ''
  for await (const chunk of adapter.stream({
    provider: 'knowledge-local', model: 'lfm3-1.7b', messages: messages as GenerateOptions['messages'],
    // The host declares session-title through a runtime module augmentation.
    purpose: purpose as GenerateOptions['purpose'], reasoningEffort: ReasoningEffortId(thinking ? 'on' : 'off'),
  })) {
    assembled.push(chunk)
    if (chunk.type === 'text-delta') streamed += chunk.text
  }
  const content = assembled.blocks()
  expect(content.filter(b => b.type === 'text').map(b => b.text).join('')).toBe(streamed)
  return { payload, content, streamed }
}

describe('LFM3 chat', () => {
  it('keeps the finished title even if the local model emits a split thinking delimiter', async () => {
    const { payload, streamed } = await run([question], 'draft</think> Aster opening date', true, 'session-title')
    expect(JSON.parse(payload).chat_template_kwargs.enable_thinking).toBe(false)
    expect(streamed).toBe('Aster opening date')
  })

  it.each([true, false])('keeps native Thinking separate from answer text when enabled=%s', async enabled => {
    const { payload, content, streamed } = await run([question], 'Hello', enabled)
    expect(JSON.parse(payload).chat_template_kwargs.enable_thinking).toBe(enabled)
    expect(content.map(b => b.type)).toEqual(enabled ? ['reasoning', 'text'] : ['text'])
    expect(streamed).toBe('Hello')
  })

  it.each(['yeah do it', 'Can you do some deep research?'])('preserves the base and question on %s', async response => {
    const id = ToolCallId('call')
    const messages = [question, { role: 'assistant', content: [
      { type: 'tool-call', name: 'knowledge_search', arguments: '{"baseId":"aster"}', id },
    ] }, { role: 'tool', toolCallId: id, content: [{ type: 'text', text: link(0) }] },
    { role: 'assistant', content: [{ type: 'text', text: 'Would you like me to do deep research for one research credit?' }] },
    user(response)]
    const adapter = new LocalChatAdapter({ async request() { throw new Error('Expected a direct follow-up') } })
    const assembled = new BlockAssembler()
    for await (const chunk of adapter.stream({
      provider: 'knowledge-local', model: 'lfm3-1.7b', messages: messages as GenerateOptions['messages'],
      tools: [{ name: 'knowledge_research', description: 'Research', parameters: {} }],
    })) assembled.push(chunk)
    expect(assembled.blocks()).toMatchObject([{ type: 'tool-call', name: 'knowledge_research',
      arguments: JSON.stringify({ question: question.content[0].text, baseIds: ['aster'] }) }])
  })

  it('links each of three quoted file names even after direct reads without a search', async () => {
    const answer = files.map((file, i) => `- **${file}** (${i === 1 ? 'docId' : 'id'} \`doc-${i}\`): "fact ${i}"`).join('\n')
    const { payload, streamed } = await run([question, ...read(1, 'knowledge_get_document'),
      ...read(0, 'knowledge_read_document'), ...read(2, 'knowledge_read_document')], answer)
    expect(payload).not.toContain(origin)
    expect(streamed.split('\n')).toEqual(files.map((_, i) => `- ${link(i)}: "fact ${i}"`))
  })

  it('resolves handles split across frames with the exact revision, chunk and page', async () => {
    const { payload, streamed } = await run([question, ...read(2, 'knowledge_search')], 'May 16 [K1].')
    expect(payload).toContain('Clearance.txt [K1]')
    expect(streamed).toBe('May 16 ' + link(2) + '.')
  })

  it('does not promote conversation history, user links, failed calls or other tools into sources', async () => {
    const [call, result] = read(1, 'knowledge_read_document')
    const { streamed } = await run([question, ...read(0, 'knowledge_search'), user(link(0)),
      call, { ...result, isError: true }, ...read(2, 'some_other_tool')], files.join(', '))
    expect(streamed).toBe(files.join(', '))
  })

  it('turns copied source metadata and nested labels into one canonical link per reference', async () => {
    const { streamed } = await run([question, ...read(0, 'knowledge_search')], [
      '[source: Handover.txt [K1], docId=doc-0]',
      '[Handover.txt [K1]]',
      '[Handover.txt](baseId=demo; docId=doc-0; chunkId=passage-0)',
      '[K1] [docId=doc-0]',
    ].join('\n'))
    expect(streamed.split('\n')).toEqual(Array(4).fill(link(0)))
  })

  it('requires a handle to disambiguate matching filenames', async () => {
    const { streamed } = await run([question, ...read(0, 'knowledge_search'),
      ...read(1, 'knowledge_get_document', link(1).replace(files[1]!, files[0]!))], 'Handover.txt\nHandover.txt [K2]')
    expect(streamed.trim()).toBe('Handover.txt\n[Handover.txt](' + href(1) + ')')
  })
})
