import { describe, expect, it } from 'vitest'
import { BlockAssembler, ReasoningEffortId, ToolCallId, type GenerateOptions, type StreamChunk } from '@deepseek-ai/dsh-llm'
import { notConfirmed } from '../src/tool-knowledge/research-credit.js'
import { appendSourceList, LocalChatAdapter } from '../src/tool-knowledge/local-chat-adapter.js'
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
async function run(messages: unknown[], response: string, thinking = true, purpose?: 'session-title', passages?: string[]) {
  let payload = ''
  const adapter = new LocalChatAdapter({
    async request(data, _, emit) {
      payload = JSON.stringify(data)
      emit({ choices: [{ delta: { reasoning_content: 'Local fixture' } }] })
      for (const content of response) emit({ choices: [{ delta: { content } }] })
      emit({ choices: [{ finish_reason: 'stop' }] })
    },
  }, () => origin, undefined, (_doc, id, revision) => revision === 'rev' ? passages?.[Number(id.split('-')[1])] : undefined)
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
    { role: 'assistant', content: [{ type: 'text', text: 'Would you like me to do deep research for one research credit?\n\n**Sources**\n\n- ' + link(0) }] },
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

  it('emits one scoped approval even when the model streams multiple research calls', async () => {
    const tools = ['knowledge_research', 'knowledge_search'].map(name => ({ name, description: name, parameters: {} }))
    const adapter = new LocalChatAdapter({ async request(_, __, emit) {
      const args = JSON.stringify({ question: 'When?', baseIds: ['a'] })
      const calls = [args, args, '{"question":"Other?","baseId":"b"}'].map((value, index) =>
        ({ index, id: 'id-' + index, function: { name: 'knowledge_research', arguments: value } }))
      emit({ choices: [{ delta: { tool_calls: calls } }] })
      emit({ choices: [{ delta: { tool_calls: [3, 4].map(index => ({
        index, id: 'id-' + index, function: { name: 'knowledge_search', arguments: JSON.stringify({ query: String(index) }) },
      })) }, finish_reason: 'tool_calls' }] })
    } })
    const assembled = new BlockAssembler()
    for await (const chunk of adapter.stream({
      provider: 'knowledge-local', model: 'lfm3-1.7b', messages: [question] as unknown as GenerateOptions['messages'], tools,
    })) assembled.push(chunk)
    expect(assembled.blocks()).toMatchObject([
      { name: 'knowledge_research', id: 'id-0', arguments: '{"question":"When?","baseIds":["a"]}' },
      { name: 'knowledge_search', id: 'id-3' }, { name: 'knowledge_search', id: 'id-4' },
    ])
  })

  it.each(['answer', 'empty', 'tool', 'partial', 'abort'] as const)('bounds answer-only recovery after searches (%s)', async mode => {
    const messages = [question, ...read(0, 'knowledge_search'), ...read(1, 'knowledge_search')]
    const controller = new AbortController()
    const requests: unknown[] = []
    const adapter = new LocalChatAdapter({ async request(input, _, emit) {
      requests.push(input)
      if (requests.length === 1) {
        emit({ choices: [{ delta: { reasoning_content: 'Fixture' } }] })
        if (mode === 'partial') emit({ choices: [{ delta: { content: 'Partial answer' } }] })
        emit({ choices: [{ finish_reason: 'length' }], usage: { prompt_tokens: 21422, completion_tokens: 4096 } })
        return
      }
      expect(requests).toHaveLength(2)
      expect(input).not.toHaveProperty('tools')
      expect(input).toMatchObject({ chat_template_kwargs: { enable_thinking: false },
        messages: (requests[0] as { messages: unknown }).messages })
      if (mode === 'tool') emit({ choices: [{ delta: { tool_calls: [{ index: 0, function: { name: 'knowledge_research' } }] } }] })
      if (mode !== 'empty') emit({ choices: [{ delta: { content: 'draft</think>On Friday [K1].' } }] })
      emit({ choices: [{ finish_reason: 'stop' }], usage: { prompt_tokens: 20000, completion_tokens: 10 } })
    } }, () => origin)
    const blocks = new BlockAssembler()
    const events: StreamChunk[] = []
    const collect = async () => {
      for await (const chunk of adapter.stream({
        provider: 'knowledge-local', model: 'lfm3-1.7b', messages: messages as GenerateOptions['messages'],
        signal: controller.signal, tools: [{ name: 'knowledge_research', description: '', parameters: {} }],
      })) {
        if (mode === 'abort' && chunk.type === 'block-end') controller.abort()
        events.push(chunk)
        blocks.push(chunk)
      }
    }
    if (mode === 'abort') {
      await expect(collect()).rejects.toMatchObject({ name: 'AbortError' })
      expect(requests).toHaveLength(1)
      return
    }
    await collect()
    expect(blocks.blocks().map(b => b.type)).toEqual(['reasoning', 'text'])
    if (mode === 'partial') {
      expect(requests).toHaveLength(1)
      expect(events.at(-1)).toMatchObject({ type: 'finish', reason: { kind: 'max-tokens' } })
      return
    }
    expect(requests).toHaveLength(2)
    expect(events.slice(-2)).toMatchObject([
      { type: 'usage', usage: { inputTokens: 41422, outputTokens: 4106 } }, { type: 'finish', reason: { kind: 'stop' } },
    ])
    const body = events.flatMap(e => e.type === 'text-delta' ? [e.text] : []).join('')
    expect(body).not.toContain('draft')
    expect(body).toContain('**Sources**')
    expect(body).toContain(link(1))
    if (mode === 'answer') expect(body).toContain('On Friday ' + link(0))
    else {
      expect(body).toContain('could not finish')
      expect(body).not.toMatch(/Friday|research credit/)
    }
  })

  it('moves a late direct answer above evidence, preserving its links and the final Sources list', async () => {
    const message = [question, ...read(4, 'knowledge_research', '[S1] ' + link(0))]
    const draft = 'Based on the evidence:\n\n- Signed [S1].\n\n**Sources:**\n- [S1]\n\n---\n\n**Direct answer:** May 16 [S1].'
    const { streamed } = await run(message, draft)
    expect(streamed).toBe('May 16 ' + link(0) + '.\n\nBased on the evidence:\n\n- Signed ' + link(0) + '.\n\n**Sources**\n\n- ' + link(0))
    const fenced = 'Evidence:\n\n```\nAnswer: example\n```'
    expect((await run(message, fenced)).streamed).toMatch(/^Evidence:/)
  })

  it('drops duplicate placeholder source rows but retains substantive qualifications', async () => {
    const message = [question, ...read(4, 'knowledge_research', '[S1] ' + link(0))]
    const draft = 'May 16 [S1].\n**Sources:**\n- [S1] — signed\n**Sources:**\n [S1], p. 1 — https://.../Handover.txt (p. 1)\n- [S1] — conditional'
    const { streamed } = await run(message, draft)
    expect(streamed.match(/Sources/g)).toHaveLength(1)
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

  it.each(['**Notice.pdf [K1]**', '[K1] **', '**[K1]**', 'Notice.pdf [K1]'])(
    'keeps the exact quote and places its inline link after it for %s', async label => {
      const quote = 'The site may open three calendar days after handover. Both conditions apply.'
      const prefix = 'The unrelated opening paragraph.\n'
      const body = prefix + quote + '\nThe rest of the page.'
      const content = '"Notice.pdf" (0-200 of 200):\n' + body + '\n\n[complete]\n\nCite each passage with its supplied link.\n'
        + `[chunk 0; span=0-${body.length}] [Notice.pdf, p. 1](${href(0)})`
      const draft = `Based on the scanned records:\n\n- ${label}: "${quote}"\n\nTherefore:\n\n**The earliest date is May 16.**\n\nBoth conditions apply [K1].`
      const { streamed } = await run([question, ...read(1, 'knowledge_read_document', content)], draft)
      const target = href(0).replace('#page', `&excerpt=${prefix.length}-${prefix.length + quote.length}#page`)
      expect(streamed).toMatch(/^\*\*The earliest date is May 16\.\*\*/)
      expect(streamed).toContain(`- "${quote}" [Notice.pdf, p. 1](${target})`)
      expect(streamed.endsWith(`- [Notice.pdf, p. 1](${target})`)).toBe(true)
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
    expect(streamed.split('\n').slice(0, 3)).toEqual(files.map((_, i) => `- "fact ${i}" ${link(i)}`))
  })

  it('resolves handles split across frames with the exact revision, chunk and page', async () => {
    const { payload, streamed } = await run([question, ...read(2, 'knowledge_search')], 'May 16 [K1].')
    expect(payload).toContain('Give the answer first')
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

  it('replaces a model bibliography with one catalogue distinguishing unused hits', async () => {
    const evidence = [0, 1, 2].map(link).join('\n')
    const { streamed } = await run([question, ...read(3, 'knowledge_search', evidence)],
      'Signed [K1]. Three days [K2].\n\n**Sources:**\n\n- [Handover.txt] — Signed. ([source: Aster; id=doc-0])')
    expect(streamed).toBe('Signed ' + link(0) + '. Three days ' + link(1) + '.\n\n**Sources**\n\n**Cited**\n\n- ' +
      link(0) + '\n- ' + link(1) + '\n\n**Also retrieved**\n\n- ' + link(2))
  })

  it('matches only visible words, removes copied metadata and uses the actual chunk page in both link locations', async () => {
    const facts = ['The Aster site handover was signed on May 10, 2026.', 'The site may open three calendar days after handover.', 'The Cedar clearance takes effect on May 16, 2026.']
    const passages = facts.map(f => 'Header and unrelated paragraphs.\n' + f + '\nFooter.')
    const rows = facts.map((fact, i) => `[source: demo; docId=doc-${i}; chunkId=passage-${i}; chunkIndex=0; title=${files[i]}] ${fact} [${files[i]}, p. ${i+1}](${href(i)})`)
    const messages = [question, { role: 'user', source: { kind: 'dsh-knowledge' }, content: [{ type: 'text', text: rows[0] }] },
      ...read(3, 'knowledge_search', rows.slice(1).join('\n'))]
    const draft = [
      '**Answer (bold):** May 16.',
      'Handover was signed on **May 10, 2026** [Handover.txt p.1, docId=doc-0, chunkIndex=0] [K1].',
      'The site “may open three calendar days after handover” [Commissioning.txt, p.2 K2].',
      'The Cedar clearance takes effect on May 16, 2026 [Clearance.txt p.2, docId=doc-2, chunk passage-2] [K5/K3].',
      '**Sources:**', '- [Handover.txt p.1] K1 — "Fact."',
      '**Answer in one bold sentence:** May 16.',
    ].join('\n')
    const { streamed, payload } = await run(messages, draft, true, undefined, passages)
    expect(payload).not.toContain('chunkIndex=')
    expect(streamed).toMatch(/^May 16\./)
    expect(streamed).not.toMatch(/bold|docId|chunkIndex|\[K\d/)
    for (const [i, phrase] of ['handover was signed on May 10, 2026', 'may open three calendar days after handover', 'The Cedar clearance takes effect on May 16, 2026'].entries()) {
      const start = passages[i]!.indexOf(phrase)
      expect(streamed.split('excerpt=' + start + '-' + (start + phrase.length) + '#page=' + (i + 1))).toHaveLength(3)
    }
    const embedded = await run(messages, 'The record says “the Aster site handover was signed on May 10, 2026” [K1].', true, undefined, passages)
    expect(embedded.streamed.match(/excerpt=/g)).toHaveLength(2)
    const bare = await run(messages, 'The Aster site handover was signed on **May 10, 2026** (Handover.txt, p.1 [K1]).', true, undefined, passages)
    expect(bare.streamed.match(/excerpt=/g)).toHaveLength(2)
    expect(bare.streamed).not.toContain(', p.1')
    for (const separator of [' ', '\n\n']) {
      const output = await run(messages, '> ' + facts[0] + separator + '[K1]', true, undefined, passages)
      expect(output.streamed.match(/excerpt=/g)).toHaveLength(2)
    }
    for (const quote of ['Header and unrelated paragraphs.', 'The Aster site handover was signed on May 9, 2026.']) {
      const output = await run(messages, '"' + quote + '" [K1]', true, undefined, passages)
      expect(output.streamed).not.toContain('excerpt=')
    }
  })

  it('recovers a quoted passage from a named document with an invented page and leads with the answer', async () => {
    const fact = 'The Cedar clearance takes effect on May 16, 2026.'
    const messages = [question, ...read(4, 'knowledge_search', [1, 2].map(i =>
      `[source: demo; docId=doc-2; chunkId=passage-${i}; chunkIndex=0; title=Clearance.pdf] ${i === 1 ? 'Unrelated' : fact} [Clearance.pdf, p. ${i+1}](${href(i).replace('doc-1', 'doc-2')})`).join('\n'))]
    const { streamed } = await run(messages,
      'Based on the records:\n\n"' + fact + '" [Clearance.pdf, p.11].\n\n**Answer: May 16.**', true, undefined, ['', 'Unrelated', fact])
    expect(streamed.startsWith('**May 16.**')).toBe(true)
    expect(streamed.match(/excerpt=0-49#page=3/g)).toHaveLength(2)
  })

  it('runs one scoped light search on cancellation and never reopens the credit prompt', async () => {
    const result = read(1, 'knowledge_research', notConfirmed)
    const tools = ['knowledge_research', 'knowledge_search'].map(name => ({ name, description: '', parameters: {} }))
    const args = { question: 'When can Aster open?', baseIds: ['aster'] }
    const call = { role: 'assistant', content: [{ type: 'tool-call', name: 'knowledge_research', id: ToolCallId('call-1'), arguments: JSON.stringify(args) }] }
    const messages = [question, call, result[1]] as GenerateOptions['messages']
    const adapter = new LocalChatAdapter({ async request() { throw Error('unnecessary generation') } })
    const blocks = new BlockAssembler()
    for await (const chunk of adapter.stream({ provider: 'knowledge-local', model: 'lfm3-1.7b', tools, messages })) blocks.push(chunk)
    expect(blocks.blocks()).toMatchObject([{ type: 'tool-call', name: 'knowledge_search',
      arguments: JSON.stringify({ query: args.question, depth: 'light', baseIds: args.baseIds }) }])
    const { streamed } = await run([...messages, ...read(2, 'knowledge_search', link(0))], 'Fact [K1].\n\nSources: [K1].')
    expect(streamed).toBe('Fact ' + link(0) + '.\n\n**Sources**\n\n- ' + link(0))
  })

  it('narrows a longer verified research finding to the exact words quoted by the answering model', async () => {
    const phrase = 'The handover happened on May 10.'
    const text = 'Unrelated first sentence. ' + phrase
    const finding = link(0).replace('#page', '&excerpt=0-' + text.length + '#page')
    const { streamed } = await run([question, ...read(3, 'knowledge_research', '[S1] ' + finding + '\n> ' + text)],
      '"' + phrase + '" [S1]', true, undefined, [text])
    expect(streamed.split('excerpt=' + text.indexOf(phrase) + '-' + text.length)).toHaveLength(3)
  })

  it('keeps retrieved research documents in the footer only and ignores directory listings', async () => {
    const messages = [question, ...read(1, 'knowledge_list_documents', link(2)),
      ...read(2, 'knowledge_research', '[S1] ' + link(0) + '\n\nRetrieved: ' + link(1))]
    const { streamed, payload } = await run(messages, 'May 16 [S1].')
    expect(payload).not.toContain('Retrieved:')
    expect(streamed).toBe('May 16 ' + link(0) + '.\n\n**Sources**\n\n**Cited**\n\n- ' + link(0) + '\n\n**Also retrieved**\n\n- ' + link(1))
  })

  it('appends sources to a configured provider only on a completed answer', async () => {
    const messages = [question, ...read(3, 'knowledge_search', [link(0), link(1)].join('\n'))]
    const options = { provider: 'configured', model: 'big', messages } as GenerateOptions
    const text = 'Answer ' + link(1)
    for (const kind of ['stop', 'max-tokens'] as const) {
      async function* fixture(): AsyncIterable<StreamChunk> {
        yield { type: 'block-start', index: 0, blockType: 'text' }
        yield { type: 'text-delta', index: 0, text }
        yield { type: 'block-end', index: 0, block: { type: 'text', text } }
        yield { type: 'finish', reason: { kind } }
      }
      const blocks = new BlockAssembler()
      for await (const chunk of appendSourceList(options, fixture(), origin)) blocks.push(chunk)
      expect(blocks.blocks().map(b => b.type === 'text' && b.text)).toEqual(kind === 'stop'
        ? [text, '\n\n**Sources**\n\n**Cited**\n\n- ' + link(1) + '\n\n**Also retrieved**\n\n- ' + link(0)] : [text])
    }
  })

  it.each([
    [{ baseId: 'aster', baseIds: [] }, { baseId: 'aster' }],
    [{ baseIds: [] }, { baseIds: [] }],
    [{ baseId: 'aster', baseIds: ['different'] }, { baseId: 'aster', baseIds: ['different'] }],
  ])('normalizes only redundant library selectors %j', async (selection, expected) => {
    const tools = [{ name: 'knowledge_research', description: '', parameters: { properties: { baseId: {}, baseIds: {}, maxSteps: {} } } }]
    const adapter = new LocalChatAdapter({ async request(input, _, emit) {
      expect(Object.keys(JSON.parse(JSON.stringify(input)).tools[0].function.parameters.properties)).toEqual(['baseIds'])
      emit({ choices: [{ delta: { tool_calls: [{ index: 0, function: {
        name: 'knowledge_research', arguments: JSON.stringify({ question: 'Guessed?', ...selection }),
      } }] }, finish_reason: 'tool_calls' }] })
    } })
    const blocks = new BlockAssembler()
    for await (const chunk of adapter.stream({
      provider: 'knowledge-local', model: 'lfm3-1.7b', tools,
      messages: [user('When can Aster open? Please do a deep research')] as unknown as GenerateOptions['messages'],
    })) blocks.push(chunk)
    expect(blocks.blocks()).toMatchObject([{ type: 'tool-call', arguments: JSON.stringify({ question: 'When can Aster open?', ...expected }) }])
  })

  it('requires a handle to disambiguate matching filenames', async () => {
    const { streamed } = await run([question, ...read(0, 'knowledge_search'),
      ...read(1, 'knowledge_get_document', link(1).replace(files[1]!, files[0]!))], 'Handover.txt\nHandover.txt [K2]')
    expect(streamed.split('\n\n')[0]?.trim()).toBe('Handover.txt\n[Handover.txt](' + href(1) + ')')
  })
})
