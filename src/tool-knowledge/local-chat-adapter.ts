import { requireDocumentEnabled } from './tool-access.js'
import type { PassageReader } from './citation-passages.js'
import { notConfirmed } from './research-credit.js'
import { randomUUID } from 'node:crypto'
import { PassThrough } from 'node:stream'
import { LocalCitations } from './local-citations.js'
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
    delta?: { reasoning_content?: string; reasoning?: string; content?: string; tool_calls?: Array<{ index: number; id?: string; function?: { name?: string; arguments?: string } }> }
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

function researchRequest(options: GenerateOptions) {
  const turn = currentTurn(options)
  if (!turn.length || turn.some(m => m.role === 'assistant' || m.role === 'tool')) return
  const request = textOf(turn[0]!).trim()
  const accepted = /^(?:(?:yes|yeah|yep|sure|ok(?:ay)?)(?:[, ]+(?:please|do it|go ahead|please do))?|please do|go ahead|do it)[.!, ]*$/i.test(request)
  if (!accepted && !followUp.test(request)) return
  const previous = currentTurn({ ...options, messages: options.messages.slice(0, -turn.length) })
  if (accepted) {
    const reply = [...previous].reverse().find(m => m.role === 'assistant')
    const offer = reply && textOf(reply).split('\n\n**Sources**\n\n', 1)[0]!.trim().split('\n').at(-1)
    if (!offer || !/deep research/i.test(offer) || !/research credit/i.test(offer) || !offer.endsWith('?')) return
  }
  if (!previous[0]) return
  const question = textOf(previous[0]).trim()
  if (!question) return
  const ids = new Set<string>()
  let restricted = false
  for (const message of previous) {
    if (message.role !== 'assistant') continue
    for (const block of message.content) {
      if (block.type !== 'tool-call' || !['knowledge_search', 'knowledge_list_documents', 'knowledge_research'].includes(block.name)) continue
      if (!previous.some(r => r.role === 'tool' && r.toolCallId === block.id && !r.isError)) continue
      let args: { baseId?: string; baseIds?: string[] }
      try { args = JSON.parse(block.arguments) } catch { return }
      if (!args || typeof args !== 'object' || (args.baseIds !== undefined && !Array.isArray(args.baseIds))) return
      if (args.baseId !== undefined || args.baseIds !== undefined) restricted = true
      if (args.baseId) ids.add(args.baseId)
      for (const id of args.baseIds ?? []) ids.add(id)
    }
  }
  return restricted ? { question, baseIds: [...ids] } : { question }
}

function textOf(m: GenerateOptions['messages'][number]) {
  return m.content.flatMap(b => b.type === 'text' ? [b.text] : []).join('\n')
}

// Only the local model needs a single scope selector. The host still
// validates the full tool contract and intersects it with library access.
function localTool(tool: NonNullable<GenerateOptions['tools']>[number]) {
  if (tool.name !== 'knowledge_research' && tool.name !== 'knowledge_search') return tool
  const schema = tool.parameters as { properties?: Record<string, unknown> }
  if (!schema.properties?.baseIds) return tool
  const properties = { ...schema.properties }
  delete properties.baseId
  properties.baseIds = { type: 'array', items: { type: 'string' },
    description: 'Optional subset of selected library IDs. Omit for the current selection. An empty list searches nothing.' }
  if (tool.name === 'knowledge_research') delete properties.maxSteps
  return { ...tool, parameters: { ...schema, properties } }
}

function repairLocalScope(raw: string): string {
  let args
  try { args = JSON.parse(raw) } catch { return raw }
  // Older templates sometimes emit the unused plural field as [].
  // A standalone [] still means no libraries. Never guess between conflicts.
  if (typeof args?.baseId !== 'string' || !args.baseId.trim() || !Array.isArray(args.baseIds) ||
      !args.baseIds.every((id: unknown) => id === args.baseId)) return raw
  delete args.baseIds
  return JSON.stringify(args)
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
function toPrompt(options: GenerateOptions, citations: LocalCitations) {
  const messages: Array<Record<string, unknown>> = []
  for (const entry of options.messages) {
    const content = citations.prompt(entry, textOf(entry))
    if (entry.role === 'developer') continue // Complete declarations are supplied with each request.
    if (entry.content.some(b => b.type === 'image')) throw new Error('LFM3 supports text only')
    const calls = entry.content.flatMap(b => b.type === 'tool-call'
      ? [{ id: b.id, type: 'function', function: { name: b.name, arguments: b.arguments } }] : [])
    if (!content && !calls.length && entry.role !== 'tool') continue
    messages.push({ role: entry.role, content, ...(calls.length ? { tool_calls: calls } : {}),
      ...(entry.role === 'tool' ? { tool_call_id: entry.toolCallId } : {}) })
  }
  const systemText = options.system
  const system = [systemText, citations.instructions].filter(Boolean).join('\n')
  if (system && messages[0]?.role === 'system') {
    messages[0].content = [systemText, messages[0].content, citations.instructions].filter(Boolean).join('\n')
  } else if (system) messages.unshift({ role: 'system', content: system })
  return messages
}

export class LocalChatAdapter extends LlmAdapter {
  constructor(private readonly chat: Pick<LocalChat, 'request'>, private readonly origin?: () => string | undefined,
    private readonly auxiliary?: (session: string) => AbortSignal | undefined,
    private readonly read?: PassageReader) { super() }
  override providerInfo(id: string) { return { id, name: 'Knowledge · Local' } }
  override async listModels() { return [model] }
  override async resolveModel(provider: string, id: string) {
    if (provider !== LOCAL_CHAT_PROVIDER || id !== LOCAL_CHAT_ID) throw new Error('Unknown local chat model')
    return { ...model, context: { contextWindow: 32768 } }
  }

  async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    await this.resolveModel(options.provider, options.model)
    options.signal?.throwIfAborted()
    const title = String(options.purpose) === 'session-title'
    if (options.sessionId && title) {
      const abort = this.auxiliary?.(options.sessionId)
      if (abort) options = { ...options, signal: options.signal ? AbortSignal.any([options.signal, abort]) : abort }
    }
    const turn = currentTurn(options)
    const research = researchRequest(options)
    if (research && options.tools?.some(t => t.name === 'knowledge_research')) {
      yield* emitCall(0, 'knowledge_research', JSON.stringify(research))
      yield { type: 'finish', reason: { kind: 'tool-calls' } }
      return
    }
    const attempts = turn.flatMap(m => m.role === 'assistant' ? m.content.flatMap(b =>
      b.type === 'tool-call' && b.name === 'knowledge_research' ? [b] : []) : [])
    const results = turn.filter(m => m.role === 'tool' && attempts.some(b => b.id === m.toolCallId))
    const last = results.at(-1)
    const failed = last?.role === 'tool' && (last.isError || /^Library research — unavailable\b/.test(textOf(last)))
    const completed = !!last && !failed
    const declined = completed && textOf(last!) === notConfirmed
    // A stale call rejected before confirmation can be repaired once. Never
    // repeat a confirmed, cancelled or possibly running investigation.
    if (failed && attempts.length === 1 && /^(?:Error: )?use either baseId or baseIds$/.test(textOf(last!).trim()) &&
        options.tools?.some(t => t.name === 'knowledge_research')) {
      const raw = attempts[0]!.arguments
      const fixed = repairLocalScope(raw)
      if (fixed !== raw) {
        yield* emitCall(0, 'knowledge_research', fixed)
        yield { type: 'finish', reason: { kind: 'tool-calls' } }
        return
      }
    }
    // On a follow-up the current turn may have no evidence at all. Ask the
    // ordinary tool once in the same scope rather than citing stale history.
    if (declined && last === turn.at(-1) && attempts.length === 1 && options.tools?.some(t => t.name === 'knowledge_search')) {
      const { question, baseId, baseIds } = JSON.parse(attempts[0]!.arguments)
      if (typeof question === 'string' && question.trim()) {
        yield* emitCall(0, 'knowledge_search', JSON.stringify({ query: question, depth: 'light', baseId, baseIds }))
        yield { type: 'finish', reason: { kind: 'tool-calls' } }
        return
      }
    }
    // Cancellation returns to standard retrieval, never a second credit
    // prompt or the legacy multi-round search in the same turn.
    const prompt = turn[0] && textOf(turn[0]).trim()
    const direct = prompt && !turn.some(m => m.role === 'assistant' || m.role === 'tool') &&
      /(?:^|[.!?]\s*)(?:(?:can|could|would|will) you\s+)?(?:please\s+)?(?:do|run|perform|start|conduct|use)\s+(?:(?:some|a)\s+)?deep (?:research|search)\b/i.test(prompt) &&
      options.tools?.some(tool => tool.name === 'knowledge_research')
    const tools = completed && !declined ? undefined : options.tools?.flatMap(declaration => {
      const tool = localTool(declaration)
      if (direct && tool.name !== 'knowledge_research') return []
      if ((declined || failed) && tool.name === 'knowledge_research') return []
      if ((declined || failed) && tool.name === 'knowledge_search') {
        const schema = tool.parameters as { properties?: Record<string, unknown> }
        const properties = { ...schema.properties, depth: { type: 'string', enum: ['light'] } }
        return [{ type: 'function', function: { ...tool, parameters: { ...schema, properties } } }]
      }
      return [{ type: 'function', function: tool }]
    })
    const citations = new LocalCitations(turn, this.origin?.(), this.read)
    const input = {
      model: LOCAL_CHAT_ID, stream: true, stream_options: { include_usage: true },
      temperature: options.temperature ?? 0,
      max_tokens: Math.min(options.maxTokens ?? 4096, 8192),
      chat_template_kwargs: { enable_thinking: options.reasoningEffort !== 'off' && !title },
      messages: toPrompt(options, citations), ...(tools?.length ? { tools } : {}),
    }
    let index = 0
    let thinking = ''
    let answer = ''
    let receivedText = false
    let titleBuffer = ''
    let requestBuffer = ''
    const calls = new Map<number, { id?: string; name: string; args: string }>()
    let finish: string | undefined
    let usage: Frame['usage']
    for await (const frame of frames(this.chat, input, options.signal)) {
      options.signal?.throwIfAborted()
      if (frame.usage) usage = frame.usage
      const choice = frame.choices?.[0]
      if (choice?.finish_reason) finish = choice.finish_reason
      const delta = choice?.delta
      const reasoning = delta?.reasoning_content || delta?.reasoning
      if (reasoning && input.chat_template_kwargs.enable_thinking && !answer) {
        if (!thinking) yield { type: 'block-start', index, blockType: 'reasoning' }
        thinking += reasoning
        yield { type: 'reasoning-delta', index, text: reasoning }
      }
      if (delta?.content) {
        if (delta.content.trim()) receivedText = true
        if (thinking) {
          yield { type: 'block-end', index: index++, block: { type: 'reasoning', text: thinking } }
          thinking = ''
        }
        // Some LFM3 templates still return a reasoning prefix in title mode.
        // Buffer this short field so a split delimiter never reaches the sidebar.
        if (title) titleBuffer += delta.content
        // LFM3 can send a draft answer before it asks for confirmation.
        // Keep the tool call alone when it does, and preserve a normal reply otherwise.
        else if (direct) requestBuffer += delta.content
        const text = title || direct ? '' : citations.push(delta.content)
        if (text) {
          if (!answer) yield { type: 'block-start', index, blockType: 'text' }
          answer += text
          yield { type: 'text-delta', index, text }
        }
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
    if (thinking) yield { type: 'block-end', index: index++, block: { type: 'reasoning', text: thinking } }
    // If LFM3 spent the entire response on reasoning after retrieval, give it
    // one answer-only pass over exactly the same evidence. No tools, extra
    // approvals, partial-answer replay or recursive planner retries.
    let noAnswer = false
    if ((finish === 'length' || finish === 'stop') && !receivedText && !calls.size && !direct &&
        options.purpose === undefined && input.chat_template_kwargs.enable_thinking && citations.instructions &&
        turn.some(m => m.role === 'tool' && !m.isError) &&
        !options.tools?.some(t => t.name === 'search_library' || t.name === 'finish_research')) {
      options.signal?.throwIfAborted()
      const retry = { ...input, chat_template_kwargs: { enable_thinking: false } }
      delete retry.tools
      let reason: string | undefined
      let retryUsage: Frame['usage']
      let unexpectedCall = false
      for await (const frame of frames(this.chat, retry, options.signal)) {
        options.signal?.throwIfAborted()
        if (frame.usage) retryUsage = frame.usage
        const choice = frame.choices?.[0]
        if (choice?.finish_reason) reason = choice.finish_reason
        if (choice?.delta?.tool_calls?.length) unexpectedCall = true
        requestBuffer += choice?.delta?.content ?? ''
      }
      options.signal?.throwIfAborted()
      if (!reason) throw new Error('Incomplete LFM3 response')
      if (retryUsage) usage = {
        prompt_tokens: (usage?.prompt_tokens ?? 0) + retryUsage.prompt_tokens,
        completion_tokens: (usage?.completion_tokens ?? 0) + retryUsage.completion_tokens,
      }
      requestBuffer = requestBuffer.split('</think>').at(-1)!.replace(/<think>[\s\S]*$/, '').trim()
      if (unexpectedCall || reason !== 'stop' || !requestBuffer) {
        noAnswer = true
        requestBuffer = /[\u3400-\u9fff]/.test(prompt ?? '')
          ? '已找到资料，但本地模型未能完成回答。请查看下方来源。'
          : 'I found sources, but the local model could not finish an answer. You can review the sources below.'
      }
      finish = 'stop'
    }
    const tail = title ? titleBuffer.split('</think>').at(-1)!.replace(/<think>[\s\S]*$/, '').trim()
      : citations.push(calls.size ? '' : requestBuffer, true)
    if (tail) {
      if (!answer) yield { type: 'block-start', index, blockType: 'text' }
      answer += tail
      yield { type: 'text-delta', index, text: tail }
    }
    if (answer) {
      const fromLibrary = turn.some(m => String(m.source?.kind) === 'dsh-knowledge' || (m.role === 'assistant' &&
        m.content.some(b => b.type === 'tool-call' && ['knowledge_search', 'knowledge_get_document', 'knowledge_read_document', 'knowledge_read_evidence'].includes(b.name))))
      const alreadyAsked = /research credit|深度研究额度/i.test(answer)
      if (!calls.size && finish === 'stop' && !noAnswer && !completed && !failed && fromLibrary && !alreadyAsked &&
        options.tools?.some(t => t.name === 'knowledge_research') && !/deep research/i.test(textOf(turn[0]!))) {
        const offer = /[\u3400-\u9fff]/.test(textOf(turn[0]!))
          ? '\n\n是否使用一次深度研究额度进一步核实？'
          : '\n\nWould you like me to do deep research for one research credit?'
        yield { type: 'text-delta', index, text: offer }
        answer += offer
      }
      if (!calls.size && finish === 'stop' && failed) {
        const notice = /[\u3400-\u9fff]/.test(textOf(turn[0]!))
          ? '\n\n深度研究未完成。以上回答使用了普通检索。'
          : '\n\nDeep research did not finish. This is a standard answer.'
        yield { type: 'text-delta', index, text: notice }
        answer += notice
      }
      const sources = turn.length > 0 && !calls.size && finish === 'stop' && citations.footer(answer, /[\u3400-\u9fff]/.test(textOf(turn[0]!)))
      if (sources) {
        yield { type: 'text-delta', index, text: sources }
        answer += sources
      }
      yield { type: 'block-end', index: index++, block: { type: 'text', text: answer } }
    }
    // A local decision can propose the same investigation under multiple IDs.
    // Emit only the first approval request, retaining its exact scope. Searches
    // and other unmetered tools may still run in parallel.
    let researchEmitted = false
    if (finish !== 'length') for (const call of calls.values()) {
      if (call.name === 'knowledge_research') {
        if (researchEmitted) continue
        researchEmitted = true
      }
      if (!tools?.some(tool => tool.function.name === call.name)) throw new Error('Invalid local model tool call')
      let args = call.args || '{}'
      if (call.name === 'knowledge_research' || call.name === 'knowledge_search') args = repairLocalScope(args)
      // The small model sometimes substitutes an inferred subquestion from
      // auto-retrieved context. Keep the user's actual question and tool scope.
      if (direct && prompt && call.name === 'knowledge_research') {
        const question = prompt.replace(/^(?:(?:can|could|would|will) you\s+)?(?:please\s+)?(?:do|run|perform|start|conduct|use)\s+(?:(?:some|a)\s+)?deep (?:research|search)[.!?]\s+/i, '')
          .replace(/([.!?])\s*(?:please\s+)?(?:do|run|perform|start|conduct|use)\s+(?:(?:some|a)\s+)?deep (?:research|search)[.!?]*$/i, '$1').trim()
        const research = JSON.parse(args)
        if (question && question.length <= 2000 && research && typeof research.question === 'string') {
          args = JSON.stringify({ ...research, question })
        }
      }
      if ((declined || failed) && call.name === 'knowledge_search') {
        const search = JSON.parse(args)
        if (search?.depth === 'deep') args = JSON.stringify({ ...search, depth: 'light' })
      }
      yield* emitCall(index++, call.name, args, call.id)
    }
    if (usage) yield { type: 'usage', usage: { inputTokens: usage.prompt_tokens, outputTokens: usage.completion_tokens } }
    // A truncated decision is never executed. Report the finish reason so
    // research can spend one of its remaining steps on a bounded retry.
    const truncatedDecision = finish === 'length' && options.tools?.some(t => t.name === 'search_library' || t.name === 'finish_research')
    if (!truncatedDecision && !answer && (!calls.size || finish === 'length')) throw new Error('The local model produced no usable response')
    yield { type: 'finish', reason: { kind: finish === 'length' ? 'max-tokens' : calls.size ? 'tool-calls' : 'stop' } }
  }
}

// Configured providers keep their native inline links and streaming format.
// Inject the same catalogue only on a successful final conversational step.
export async function* appendSourceList(options: GenerateOptions, stream: AsyncIterable<StreamChunk>, origin?: string): AsyncIterable<StreamChunk> {
  const turn = currentTurn(options)
  const citations = new LocalCitations(turn, origin)
  for (const message of turn) citations.prompt(message, textOf(message))
  if (!citations.instructions) { yield* stream; return }
  let answer = ''
  let calls = false
  let index = 0
  for await (const chunk of stream) {
    if (chunk.type === 'block-end') {
      index = Math.max(index, chunk.index + 1)
      if (chunk.block.type === 'text') answer += chunk.block.text
      if (chunk.block.type === 'tool-call') calls = true
    }
    if (chunk.type === 'finish' && chunk.reason.kind === 'stop' && answer && !calls) {
      const text = citations.footer(answer, /[\u3400-\u9fff]/.test(textOf(turn[0]!)))
      if (text) {
        yield { type: 'block-start', index, blockType: 'text' }
        yield { type: 'text-delta', index, text }
        yield { type: 'block-end', index, block: { type: 'text', text } }
      }
    }
    yield chunk
  }
}

/** Prefer any user-configured route over local fallback. Never edit the profile's default. */
export function registerLocalChat(ctx: Context): void {
  const knowledge = ctx.knowledge
  const read: PassageReader = (doc, id, revision) => {
    try {
      if (!knowledge.isEnabled() || requireDocumentEnabled(knowledge, doc).processing?.revision !== revision) return
      const chunk = knowledge.listChunks(doc, undefined, undefined, id, false)[0]
      if (chunk?.id !== id || chunk.docId !== doc || (chunk.processingRevision && chunk.processingRevision !== revision)
          || chunk.sourceSpans?.some(span => span.revision !== revision)) return
      return chunk.text
    } catch { return undefined }
  }
  ctx.on('llm/stream', (options, next) => {
    if (options.provider === LOCAL_CHAT_PROVIDER || options.purpose !== undefined) return next()
    return appendSourceList(options, next(), knowledge.citationOrigin())
  })
  const chat = knowledge.localChat
  if (!chat) return
  ctx.inject(['llm'], child => {
    const llm = child.llm
    const adapter = new LocalChatAdapter(chat, () => knowledge.citationOrigin(), id => knowledge.chatPresence.auxiliarySignal(id), read)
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
