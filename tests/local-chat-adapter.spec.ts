import { describe, expect, it } from 'vitest'
import { BlockAssembler, ReasoningEffortId, ToolCallId, type GenerateOptions } from '@deepseek-ai/dsh-llm'
import { notConfirmed } from '../src/tool-knowledge/research-credit.js'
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

  it('routes an explicit natural request through the model, then allows only light search after cancellation', async () => {
    const prompt = user('Please do some deep research. When will the site open?')
    const tools = ['knowledge_research', 'knowledge_search'].map(name => ({ name, description: name, parameters: {} }))
    for (const cancelled of [false, true]) {
      const messages = cancelled ? [prompt, ...read(1, 'knowledge_research', notConfirmed)] : [prompt]
      const name = cancelled ? 'knowledge_search' : 'knowledge_research'
      let seen = false
      const adapter = new LocalChatAdapter({ async request(input, _, emit) {
        seen = true
        const payload = input as { tools: Array<{ function: { name: string } }> }
        expect(payload.tools.map(t => t.function.name)).toEqual([name])
        if (!cancelled) emit({ choices: [{ delta: { content: 'Draft before confirmation.\n' } }] })
        emit({ choices: [{ delta: { tool_calls: [
          { index: 0, function: { name, arguments: cancelled ? '{"depth":"deep","query":"site"}' : '{"question":"A side question?","baseId":"aster"}' } },
        ] }, finish_reason: 'tool_calls' }] })
      } })
      const assembled = new BlockAssembler()
      for await (const chunk of adapter.stream({
        provider: 'knowledge-local', model: 'lfm3-1.7b', messages: messages as GenerateOptions['messages'], tools,
      })) assembled.push(chunk)
      expect(seen).toBe(true)
      expect(assembled.blocks()).toMatchObject([{ type: 'tool-call', name,
        arguments: cancelled ? '{"depth":"light","query":"site"}' : '{"question":"When will the site open?","baseId":"aster"}' }])
    }
  })

  it('moves a late direct answer above evidence, preserving its links and the final Sources list', async () => {
    const message = [question, ...read(4, 'knowledge_research', '[S1] ' + link(0))]
    const draft = 'Based on the evidence:\n\n- Signed [S1].\n\n**Sources:**\n- [S1]\n\n---\n\n**Direct answer:** May 16 [S1].'
    const { streamed } = await run(message, draft)
    expect(streamed).toBe('**Direct answer:** May 16 ' + link(0) + '.\n\nBased on the evidence:\n\n- Signed ' + link(0) + '.\n\n**Sources:**\n- ' + link(0))
    const fenced = 'Evidence:\n\n```\nAnswer: example\n```'
    expect((await run(message, fenced)).streamed).toMatch(/^Evidence:/)
  })

  it('drops duplicate placeholder source rows but retains substantive qualifications', async () => {
    const message = [question, ...read(4, 'knowledge_research', '[S1] ' + link(0))]
    const draft = 'May 16 [S1].\n**Sources:**\n- [S1] — signed\n**Sources:**\n [S1], p. 1 — https://.../Handover.txt (p. 1)\n- [S1] — conditional'
    const { streamed } = await run(message, draft)
    expect(streamed.match(/Sources:/g)).toHaveLength(1)
    expect(streamed).not.toContain('https://...')
    expect(streamed).toContain('conditional')
  })

  it('pairs a complete PDF read with page handles and fixes a quotation attached to the wrong page', async () => {
    const first = 'A page about unrelated staffing matters.'
    const last = 'The Cedar clearance takes effect on May 16, 2026.'
    const page = (p: number) => originalSourceUrl(origin, 'doc', p, 'passage-' + p, 'rev')!
    const content = `"Notice.pdf" (0-100 of 100):\n${first}\n${last}\n\n[complete]\n\nCite each passage with its supplied link.\n`
      + `[chunk 0; span=0-${first.length}] [Notice.pdf, p. 1](${page(0)})\n`
      + `[chunk 1; span=${first.length + 1}-${first.length + last.length + 1}] [Notice.pdf, p. 2](${page(1)})`
    const { payload, streamed } = await run([question, ...read(1, 'knowledge_read_document', content)], `"${last}" [K1]`)
    expect(payload).toContain('[Page 2] [K2]')
    expect(streamed).toContain('Notice.pdf, p. 2')
    expect(streamed).toContain('excerpt=0-' + last.length + '#page=2')
    expect(streamed).not.toContain('#page=1')
  })

  it('repairs placeholder PDF links in the footer only when the document and title agree', async () => {
    const item = `[Notice.pdf, p. 3](${href(2)})`
    const message = [question, ...read(4, 'knowledge_research', '[S2] ' + item)]
    const { streamed } = await run(message, 'Answer [S2]\n\n**Sources:**\n- [Notice.pdf](https://.../doc-2) (chunk 2)')
    expect(streamed.split(item)).toHaveLength(3)
    expect(streamed).not.toContain('https://...')
    expect(streamed).not.toContain('(chunk 2)')
  })

  it('links each of three quoted file names even after direct reads without a search', async () => {
    const answer = files.map((file, i) => `- **${file}** (${i === 1 ? 'docId' : 'id'} \`doc-${i}\`): "fact ${i}"`).join('\n')
    const { payload, streamed } = await run([question, ...read(1, 'knowledge_get_document'),
      ...read(0, 'knowledge_read_document'), ...read(2, 'knowledge_read_document')], answer)
    expect(payload).not.toContain(origin)
    expect(streamed.split('\n\n**Sources**\n\n')[1]?.split('\n')).toEqual([1, 0, 2].map(i => '- ' + link(i)))
    expect(streamed.split('\n').slice(0, 3)).toEqual(files.map((_, i) => `- ${link(i)}: "fact ${i}"`))
  })

  it('resolves handles split across frames with the exact revision, chunk and page', async () => {
    const { payload, streamed } = await run([question, ...read(2, 'knowledge_search')], 'May 16 [K1].')
    expect(payload).toContain('First line of your final reply: the direct answer')
    expect(payload).toContain('Clearance.txt [K1]')
    expect(streamed).toBe('May 16 ' + link(2) + '.\n\n**Sources**\n\n- ' + link(2))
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
    expect(streamed.split('\n\n')).toEqual([Array(4).fill(link(0)).join('\n'), '**Sources**', '- ' + link(0)])
  })

  it('links every research claim even when source numbers skip and differ from result order', async () => {
    const refs = ['S2', 'S1', 'S5']
    const evidence = [1, 0, 2].map(i => '[' + refs[i] + '] ' + link(i) + '\n> fact ' + i).join('\n\n')
    const { payload, streamed } = await run([question, ...read(4, 'knowledge_research', evidence)],
      '**[S2]** Signed May 10.\n[S1] Wait three days.\nMay 16 [S5].')
    expect(payload).not.toContain(origin)
    expect(streamed.split('\n\n')[0]).toBe('**' + link(0) + '** Signed May 10.\n' + link(1) + ' Wait three days.\nMay 16 ' + link(2) + '.')
  })

  it('does not guess which of two research reports a repeated source number refers to', async () => {
    const { streamed } = await run([question, ...read(0, 'knowledge_research', '[S1] ' + link(0)),
      ...read(1, 'knowledge_research', '[S1] ' + link(1))], 'Conflicting reports [S1].')
    expect(streamed.split('\n')[0]).toBe('Conflicting reports [S1].')
  })

  it('links the existing Sources list once and fills in missing entries without citing unused search hits', async () => {
    const evidence = [0, 1, 2].map(link).join('\n')
    const { streamed } = await run([question, ...read(3, 'knowledge_search', evidence)],
      'Signed [K1]. Three days [K2].\n\n**Sources:**\n\n- [Handover.txt] — Signed. ([source: Aster; id=doc-0])')
    expect(streamed).toBe('Signed ' + link(0) + '. Three days ' + link(1) + '.\n\n**Sources:**\n\n- ' +
      link(0) + ' — Signed.\n- ' + link(1))
  })

  it('requires a handle to disambiguate matching filenames', async () => {
    const { streamed } = await run([question, ...read(0, 'knowledge_search'),
      ...read(1, 'knowledge_get_document', link(1).replace(files[1]!, files[0]!))], 'Handover.txt\nHandover.txt [K2]')
    expect(streamed.split('\n\n')[0]?.trim()).toBe('Handover.txt\n[Handover.txt](' + href(1) + ')')
  })
})
