import { randomUUID } from 'node:crypto'
import { PassThrough } from 'node:stream'
import { parseOriginalSourceUrl } from '../knowledge/citations.js'
import type { Context } from '@deepseek-ai/cordis'
import { LlmAdapter, ReasoningEffortId, ToolCallId, type GenerateOptions, type StreamChunk } from '@deepseek-ai/dsh-llm'
import { LOCAL_CHAT_ID, LOCAL_CHAT_PROVIDER, type LocalChat } from '../knowledge/local-chat.js'

const model = {
  id: LOCAL_CHAT_ID, provider: LOCAL_CHAT_PROVIDER, name: 'LFM3 1.7B',
  reasoning: { efforts: [{ id: ReasoningEffortId('off'), name: 'Off' }, { id: ReasoningEffortId('on'), name: 'Thinking' }],
    defaultEffort: ReasoningEffortId('on') },
  description: 'Local text chat and knowledge research', inputModalities: ['text'] as const,
}
interface Frame {
  choices?: Array<{
    finish_reason?: string
    delta?: { content?: string; tool_calls?: Array<{ index: number; id?: string; function?: { name?: string; arguments?: string } }> }
  }>
  usage?: { prompt_tokens: number; completion_tokens: number }
  timings?: { predicted_per_second?: number }
}

function currentTurn(options: GenerateOptions) {
  let start = options.messages.length - 1
  while (start >= 0 && options.messages[start]?.source?.kind !== 'user') start--
  return start < 0 ? [] : options.messages.slice(start)
}

const followUp = /^(?:(?:can|could|would|will) you\s+)?(?:please\s+)?(?:do|run|perform|start|conduct)\s+(?:some\s+)?deep research(?:\s+(?:on|into) (?:this|that|it))?(?:\s+please)?\s*[?!.]*$/i

export function researchQuestion(options: GenerateOptions): string | undefined {
  const turn = currentTurn(options)
  if (!turn.length || turn.some(m => m.role === 'assistant' || m.role === 'tool')) return
  const request = textOf(turn[0]!).trim()
  const direct = /^Deep research:\s+([\s\S]+)$/i.exec(request)?.[1]
  const accepted = /^(yes|yes please|please do|go ahead|sure)[.!, ]*$/i.test(request)
  if (!accepted && !followUp.test(direct ?? request)) return direct
  const previous = currentTurn({ ...options, messages: options.messages.slice(0, -turn.length) })
  if (accepted) {
    const reply = [...previous].reverse().find(m => m.role === 'assistant')
    if (!reply || !/deep research/i.test(textOf(reply)) || !/research credit/i.test(textOf(reply))) return
  }
  if (previous[0]) return textOf(previous[0]).trim().replace(/^Deep research:\s+/i, '')
}

function textOf(m: GenerateOptions['messages'][number]) {
  return m.content.flatMap(b => b.type === 'text' ? [b.text] : []).join('\n')
}

// Source URLs come from the knowledge tools. Do not ask a small model to
// reproduce opaque document, chunk and revision identifiers from memory.
function sourceLinks(options: GenerateOptions, answer: string, origin?: string) {
  if (!origin) return ''
  const links = new Map<string, string>()
  const turn = currentTurn(options)
  const calls = new Map(turn.flatMap(m => m.role !== 'assistant' ? [] : m.content.flatMap(b =>
    b.type === 'tool-call' ? [[b.id, b.name] as const] : [])))
  for (const entry of turn) {
    const name = entry.role === 'tool' && !entry.isError ? calls.get(entry.toolCallId) : undefined
    if (String(entry.source?.kind) !== 'dsh-knowledge' && name !== 'knowledge_search' && name !== 'knowledge_research') continue
    for (const match of textOf(entry).matchAll(/\[([^\]\n]{1,200})\]\((https?:\/\/[^\s)]+)\)/g)) {
      const [, label, href] = match
      const target = parseOriginalSourceUrl(href, origin)
      if (!target?.chunkId || answer.includes(href) || links.has(target.documentId)) continue
      if (name !== 'knowledge_research' && !answer.toLowerCase().includes(label.replace(/, p\. \d+$/, '').toLowerCase())) continue
      links.set(target.documentId, match[0])
      if (links.size === 8) break
    }
  }
  return links.size ? '\n\n' + [...links.values()].slice(0, 8).join(' · ') : ''
}

function* emitCall(index: number, name: string, args: string, callId?: string): Generator<StreamChunk> {
  const id = ToolCallId(callId || randomUUID())
  yield { type: 'block-start', index, blockType: 'tool-call' }
  yield { type: 'tool-call-delta', index, id, name, argumentsDelta: args }
  yield { type: 'block-end', index, block: { type: 'tool-call', id, name, arguments: args } }
}

async function* frames(chat: Pick<LocalChat, 'request'>, data: unknown, abort?: AbortSignal) {
  const stop = new AbortController()
  const signal = abort ? AbortSignal.any([abort, stop.signal]) : stop.signal
  const output = new PassThrough({ objectMode: true })
  const request = chat.request(data, signal, frame => { output.write(frame) })
    .then(() => { output.end() }, error => { output.destroy(error) })
  try {
    for await (const frame of output) yield frame as Frame
  } finally {
    stop.abort()
    await request
  }
}
function toPrompt(options: GenerateOptions) {
  const messages: Array<Record<string, unknown>> = []
  if (options.system) messages.push({ role: 'system', content: options.system })
  for (const entry of options.messages) {
    const content = entry.content.flatMap(b => b.type === 'text' ? [b.text] : []).join('\n')
    if (entry.role === 'developer') continue // Complete declarations are supplied with each request.
    if (entry.content.some(b => b.type === 'image')) throw new Error('LFM3 supports text only')
    const calls = entry.content.flatMap(b => b.type === 'tool-call'
      ? [{ id: b.id, type: 'function', function: { name: b.name, arguments: b.arguments } }] : [])
    if (!content && !calls.length && entry.role !== 'tool') continue
    messages.push({ role: entry.role, content, ...(calls.length ? { tool_calls: calls } : {}),
      ...(entry.role === 'tool' ? { tool_call_id: entry.toolCallId } : {}) })
  }
  return messages
}

export class LocalChatAdapter extends LlmAdapter {
  constructor(private readonly chat: Pick<LocalChat, 'request'>, private readonly origin?: () => string | undefined) { super() }
  override providerInfo(id: string) { return { id, name: 'Knowledge · Local' } }
  override async listModels() { return [model] }
  override async resolveModel(provider: string, id: string) {
    if (provider !== LOCAL_CHAT_PROVIDER || id !== LOCAL_CHAT_ID) throw new Error('Unknown local chat model')
    return { ...model, context: { contextWindow: 32768 } }
  }

  async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    await this.resolveModel(options.provider, options.model)
    options.signal?.throwIfAborted()
    const turn = currentTurn(options)
    const question = researchQuestion(options)
    if (question && options.tools?.some(t => t.name === 'knowledge_research')) {
      yield* emitCall(0, 'knowledge_research', JSON.stringify({ question }))
      yield { type: 'finish', reason: { kind: 'tool-calls' } }
      return
    }
    const completed = turn.some(m => m.role === 'assistant' && m.content.some(b => b.type === 'tool-call' &&
      b.name === 'knowledge_research' && turn.some(r => r.role === 'tool' && r.toolCallId === b.id && !r.isError)))
    const tools = completed ? undefined : options.tools?.map(tool => ({ type: 'function', function: tool }))
    const input = {
      model: LOCAL_CHAT_ID, stream: true, stream_options: { include_usage: true },
      temperature: options.temperature ?? 0,
      max_tokens: Math.min(options.maxTokens ?? 4096, 8192),
      chat_template_kwargs: { enable_thinking: options.reasoningEffort !== 'off' },
      messages: toPrompt(options), ...(tools?.length ? { tools } : {}),
    }
    let answer = ''
    const calls = new Map<number, { id?: string; name: string; args: string }>()
    let finish: string | undefined
    let usage: Frame['usage']
    for await (const frame of frames(this.chat, input, options.signal)) {
      options.signal?.throwIfAborted()
      if (frame.usage) usage = frame.usage
      const choice = frame.choices?.[0]
      if (choice?.finish_reason) finish = choice.finish_reason
      const delta = choice?.delta
      if (delta?.content) {
        if (!answer) yield { type: 'block-start', index: 0, blockType: 'text' }
        answer += delta.content
        yield { type: 'text-delta', index: 0, text: delta.content }
      }
      for (const part of delta?.tool_calls ?? []) {
        const call = calls.get(part.index) ?? { name: '', args: '' }
        call.id ||= part.id
        call.name += part.function?.name ?? ''
        call.args += part.function?.arguments ?? ''
        calls.set(part.index, call)
      }
    }
    if (!finish) throw new Error('Incomplete LFM3 response')
    let index = 0
    if (answer) {
      const sources = !calls.size && finish === 'stop' && sourceLinks(options, answer, this.origin?.())
      if (sources) {
        yield { type: 'text-delta', index, text: sources }
        answer += sources
      }
      const fromLibrary = turn.some(m => String(m.source?.kind) === 'dsh-knowledge' || (m.role === 'assistant' &&
        m.content.some(b => b.type === 'tool-call' && ['knowledge_search', 'knowledge_get_document', 'knowledge_read_evidence'].includes(b.name))))
      const alreadyAsked = /research credit|深度研究额度/i.test(answer)
      if (!calls.size && finish === 'stop' && !completed && fromLibrary && !alreadyAsked &&
        options.tools?.some(t => t.name === 'knowledge_research') && !/deep research/i.test(textOf(turn[0]!))) {
        const offer = /[\u3400-\u9fff]/.test(textOf(turn[0]!))
          ? '\n\n是否使用一次深度研究额度进一步核实？'
          : '\n\nWould you like me to do deep research for one research credit?'
        yield { type: 'text-delta', index, text: offer }
        answer += offer
      }
      yield { type: 'block-end', index: index++, block: { type: 'text', text: answer } }
    }
    if (finish !== 'length') for (const call of calls.values()) {
      if (!options.tools?.some(tool => tool.name === call.name)) throw new Error('Invalid local model tool call')
      yield* emitCall(index++, call.name, call.args || '{}', call.id)
    }
    if (usage) yield { type: 'usage', usage: { inputTokens: usage.prompt_tokens, outputTokens: usage.completion_tokens } }
    if (!index) throw new Error('The local model produced no usable response')
    yield { type: 'finish', reason: { kind: finish === 'length' ? 'max-tokens' : calls.size ? 'tool-calls' : 'stop' } }
  }
}

/** Prefer any user-configured route over local fallback. Never edit the profile's default. */
export function registerLocalChat(ctx: Context): void {
  const knowledge = ctx.knowledge
  const chat = knowledge.localChat
  if (!chat) return
  ctx.inject(['llm'], child => {
    const llm = child.llm
    const adapter = new LocalChatAdapter(chat, () => knowledge.citationOrigin())
    llm.registerAdapter([LOCAL_CHAT_PROVIDER], adapter)
    child.on('agent/created', async ({ agent, signal }) => {
      const selection = agent.model.current()
      if (selection?.provider === LOCAL_CHAT_PROVIDER) { knowledge.enableChatFallback(); return }
      if (selection && selection.provider !== 'deepseek-official') return
      const others = llm.listProviders().filter(p => p.id !== LOCAL_CHAT_PROVIDER)
      const offers = await Promise.allSettled(others.map(p => llm.listModels(p.id)))
      if (signal?.aborted || knowledge.serviceSignal.aborted || offers.some(r => r.status === 'rejected' || r.value.length)) return
      const now = agent.model.current()
      if (now?.provider !== selection?.provider || now?.model !== selection?.model) return
      agent.model.select({ provider: LOCAL_CHAT_PROVIDER, model: LOCAL_CHAT_ID })
      knowledge.enableChatFallback()
    })
  })
}
