/**
 * Optional second step after a search: the model marks passages it judged
 * irrelevant so later retrieval never resurfaces them. DSH cannot rewrite
 * already-rendered context, so this only excludes them going forward; the
 * description says so instead of implying the tokens vanish.
 * @module dsh-knowledge/tool-knowledge/prune-tool
 */
import type { Context } from '@deepseek-ai/cordis'
import { defineTool } from '@deepseek-ai/dsh-tools'

const output = {
  schema: {
    type: 'object',
    additionalProperties: false,
    properties: {
      omitted: { type: 'number', required: true },
      note: { type: 'string', required: true },
    },
  } as const,
  render: (_args: unknown, value: { note: string }) => [{ type: 'text' as const, text: value.note }],
}

export function registerPruneTool(ctx: Context): void {
  const knowledge = ctx.knowledge
  ctx.on('agent/disposed', ({ agent }) => knowledge.clearOmitted(agent.id))
  ctx.tools.register(defineTool({
    name: 'knowledge_omit_results',
    description: 'Optional second step after knowledge_search: mark retrieved chunks as irrelevant so future searches and auto-retrieval skip them. '
      + 'This costs one extra tool round-trip (a small prefill penalty), so call it only when results are genuinely off-topic. '
      + 'Pass chunkIds to omit them, or set confirmNone: true to keep everything. '
      + 'Already-rendered text stays in history until normal compaction; only future retrieval is filtered.',
    parameters: {
      chunkIds: { type: 'array', items: { type: 'string' }, description: 'Chunk ids from a knowledge_search hit to omit.' },
      confirmNone: { type: 'boolean', description: 'Keep all results; costs the same extra step and omits nothing.' },
    },
    output,
    async execute(args: { chunkIds?: string[]; confirmNone?: boolean }, exec: { agent?: { id?: string } }) {
      if (args.confirmNone === true) return { omitted: 0, note: 'Keeping all retrieved passages; nothing was omitted.' }
      const ids = (args.chunkIds ?? []).filter((id): id is string => typeof id === 'string' && id.length > 0)
      if (ids.length === 0) throw new Error('pass chunkIds to omit, or set confirmNone: true')
      const omitted = knowledge.omitChunks(exec.agent?.id, ids)
      return { omitted, note: `Omitted ${String(omitted)} passage(s); later searches will skip them.` }
    },
  }))
}
