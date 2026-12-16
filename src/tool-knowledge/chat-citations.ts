import { requireDocumentEnabled } from './tool-access.js'
import type { PassageReader } from './citation-passages.js'
import type { Context } from '@deepseek-ai/cordis'
import type { GenerateOptions, StreamChunk } from '@deepseek-ai/dsh-llm'
import { CitationCatalog } from './citation-catalog.js'

function currentTurn({ messages }: Pick<GenerateOptions, 'messages'>) {
  let start = messages.length - 1
  while (start >= 0 && messages[start]?.source?.kind !== 'user') start--
  return start < 0 ? [] : messages.slice(start)
}

export function turnReferences(messages: GenerateOptions['messages'], origin: string) {
  const turn = currentTurn({ messages })
  return new CitationCatalog(turn, origin).references()
}

function textOf(m: GenerateOptions['messages'][number]) {
  return m.content.flatMap(b => b.type === 'text' ? [b.text] : []).join('\n')
}

// Only process conversational text. Keep provider requests, tool arguments,
// reasoning and replay metadata intact. Resolve whole lines across frames.
export async function* citeChat(options: GenerateOptions, stream: AsyncIterable<StreamChunk>,
  origin?: string, read?: PassageReader, grounded = false): AsyncIterable<StreamChunk> {
  const turn = currentTurn(options)
  if (!origin || !turn.length || options.purpose !== undefined) { yield* stream; return }
  const citations = new CitationCatalog(turn, origin, read)
  const requests = new Map(turn.flatMap(m => m.role === 'assistant' ? m.content.flatMap(b =>
    b.type === 'tool-call' ? [[b.id, b.name] as const] : []) : []))
  const results = turn.flatMap(m => m.role === 'tool' && requests.get(m.toolCallId)?.startsWith('knowledge_') ? [textOf(m)] : [])
  const failed = results.some(text => /^(?:I'm sorry, the knowledge system is having technical difficulties|Search unavailable\.)/m.test(text)
    || text.startsWith('Library research — unavailable') && text.includes('knowledge system is having technical difficulties'))
  const signIn = results.some(text => text.startsWith('Open Knowledge and sign in again'))
  const searched = [...requests.values()].some(name => name === 'knowledge_search' || name === 'knowledge_read_document')
  const checked = grounded && (citations.size > 0 || searched || failed || signIn)
  if (!citations.size && !checked) { yield* stream; return }
  const noEvidence = "I couldn't verify that from the available library passages."
  const blocks = new Map<number, { raw: string; rendered: string }>()
  let answer = ''
  let calls = false
  let index = 0
  for await (const chunk of stream) {
    if (chunk.type === 'text-delta') {
      const block = blocks.get(chunk.index) ?? { raw: '', rendered: '' }
      blocks.set(chunk.index, block)
      block.raw += chunk.text
      // Hold only the visible answer until its links have been checked.
      // Tool calls and progress keep streaming normally.
      if (checked) continue
      const text = citations.push(chunk.text)
      block.rendered += text
      if (text) yield { ...chunk, text }
      continue
    }
    if (chunk.type === 'block-end') {
      index = Math.max(index, chunk.index + 1)
      if (chunk.block.type === 'tool-call') calls = true
      if (chunk.block.type === 'text') {
        const block = blocks.get(chunk.index)
        blocks.delete(chunk.index)
        const content = chunk.block.text
        if (checked) {
          const cited = citations.grounded(citations.push(content, true))
          const notice = signIn ? 'Open Knowledge and sign in again to use the library.'
            : failed ? "I'm sorry, the knowledge system is having technical difficulties. Please try again shortly." : ''
          const text = [cited, notice].filter(Boolean).join('\n\n') || noEvidence
          if (block) yield { type: 'text-delta', index: chunk.index, text }
          answer += text
          yield { ...chunk, block: { ...chunk.block, text } }
          continue
        }
        const raw = block?.raw ?? ''
        const suffix = content.startsWith(raw) ? content.slice(raw.length) : ''
        const tail = citations.push(suffix, true)
        if (tail && block) yield { type: 'text-delta', index: chunk.index, text: tail }
        const text = content.startsWith(raw) ? (block?.rendered ?? '') + tail : content
        answer += text
        yield { ...chunk, block: { ...chunk.block, text } }
        continue
      }
    }
    if (chunk.type === 'finish' && chunk.reason.kind === 'stop' && (answer || citations.hasReferences) && !calls) {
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

export function registerChatCitations(ctx: Context): void {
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
    if (options.purpose !== undefined) return next()
    return citeChat(options, next(), knowledge.citationOrigin(), read)
  })
}
