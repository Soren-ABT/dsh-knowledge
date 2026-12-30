import type { Context } from '@deepseek-ai/cordis'
import type { KnowledgeService } from '../knowledge/index.js'
import { estimateContextTokens } from '../knowledge/context-protocol.js'
import { ensureWellFormed } from '../knowledge/text-safety.js'

export const MUTATING_KNOWLEDGE_TOOLS = new Set([
  'knowledge_create_base',
  'knowledge_delete_base',
  'knowledge_add_document',
  'knowledge_delete_document',
  'knowledge_import_url',
  'knowledge_refresh_url',
  'knowledge_reindex_document',
  'knowledge_reindex_base',
])

export function requireServiceMutationAllowed(knowledge: KnowledgeService): void {
  if (knowledge.authMode !== undefined && knowledge.authMode !== 'none') {
    throw new Error('sessionless model tools cannot modify knowledge bases while authentication is enabled')
  }
}

export function knowledgeDestructiveApprovalReason(name: string): string | undefined {
  if (name === 'knowledge_delete_base') return 'Delete this knowledge base and all of its documents permanently?'
  if (name === 'knowledge_delete_document') return 'Delete this knowledge-base document permanently?'
  return undefined
}

export function requireBaseEnabled(knowledge: KnowledgeService, baseId: string): void {
  if (!knowledge.baseVisibleToService(baseId)) {
    throw new Error(`knowledge base "${baseId}" is not enabled`)
  }
  const scope = knowledge.resolveInvocationScope(undefined, true).baseIds
  if (scope !== undefined && !scope.includes(baseId)) {
    throw new Error(`knowledge base "${baseId}" is not enabled`)
  }
}

export function requireDocumentEnabled(knowledge: KnowledgeService, documentId: string) {
  if (!knowledge.documentVisibleToService(documentId)) {
    throw new Error(`document not found: ${documentId}`)
  }
  const document = knowledge.getDocument(documentId, { includeChunks: false })
  requireBaseEnabled(knowledge, document.baseId)
  return document
}

export function registerToolAccess(ctx: Context): void {
  const knowledge = ctx.knowledge
  // Search guidance lives in the tool description. This optional section only
  // supplies base names, which the tool schema cannot know at registration.
  ctx.systemPrompt.section({
    name: 'knowledge:usage',
    order: 110,
    text: () => {
      if (!knowledge.isEnabled()) return ''
      const bases = knowledge.resolveInvocationScope(undefined, true).enabled.filter(base => knowledge.getConfigFor(base.id).injectUsagePrompt !== false)
      if (bases.length === 0) return ''
      // This runs on every turn. Never split a name into a plausible but
      // different base. The list tool remains available for the full roster.
      const names: string[] = []
      let spent = 0
      for (const { name } of bases) {
        const label = name.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, ' ').trim()
        const cost = estimateContextTokens(label + ', ')
        if (!label || spent + cost > 160) continue
        names.push(label)
        spent += cost
      }
      const more = names.length < bases.length ? ' See knowledge_list_bases for the full list.' : ''
      return ensureWellFormed(names.length ? 'Available knowledge bases: ' + names.join(', ') + '.' + more : more.trim())
    },
  })

  // Invocation switch: when knowledge is disabled in the panel, every
  // knowledge_* tool is denied (Cherry's kb_* `applies` gate equivalent).
  // When authentication is enabled, sessionless mutating tools are blocked.
  ctx.tools.guard((exec) => {
    if (!exec.name.startsWith('knowledge_')) return undefined
    if (!knowledge.isEnabled()) return 'knowledge base invocation is turned off; enable it in the knowledge panel first'
    if (MUTATING_KNOWLEDGE_TOOLS.has(exec.name) && knowledge.authMode !== undefined && knowledge.authMode !== 'none') {
      return 'sessionless model tools cannot modify knowledge bases while authentication is enabled'
    }
    return undefined
  })

  // Permanent deletion always requires a one-shot user decision. The tools
  // runtime fails closed when no approval channel is mounted.
  ctx.on('tools/pre-execute', async (exec, next) => {
    const decision = await next()
    if (decision.kind !== 'allow') return decision
    if (MUTATING_KNOWLEDGE_TOOLS.has(exec.name) && knowledge.authMode !== undefined && knowledge.authMode !== 'none') {
      return { kind: 'deny', reason: 'sessionless model tools cannot modify knowledge bases while authentication is enabled' }
    }
    const reason = knowledgeDestructiveApprovalReason(exec.name)
    if (reason !== undefined) return { kind: 'ask', reason }
    return decision
  })
}
