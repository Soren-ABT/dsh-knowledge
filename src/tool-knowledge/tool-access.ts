import type { Context } from '@deepseek-ai/cordis'
import type { KnowledgeService } from '../knowledge/index.js'
import { CITATION_GUIDANCE } from './render.js'
import { knowledgeSkill } from './knowledge-skill.js'
import { ensureWellFormed } from '../knowledge/text-safety.js'

/** Tools that only read/derive state and are safe without a browser session. */
const READ_ONLY_KNOWLEDGE_TOOLS = new Set([
  'knowledge_search',
  'knowledge_math',
  'knowledge_research',
  'knowledge_list_bases',
  'knowledge_list_documents',
  'knowledge_get_document',
  'knowledge_read_document',
  'knowledge_read_evidence',
  'knowledge_stats',
  'knowledge_omit_results',
])

/**
 * In AD mode tool calls have no browser session, so there is no principal to
 * authorize a mutation against. Any agent user could otherwise create/delete
 * bases or inject documents that every reader then sees. Fail closed: only
 * read tools are exposed; administrators make changes from the signed-in
 * panel. (authMode `none`/`local` remain the trusted-operator posture.)
 */
export function knowledgeToolWriteBlocked(authMode: string, name: string): boolean {
  return authMode === 'ad' && name.startsWith('knowledge_') && !READ_ONLY_KNOWLEDGE_TOOLS.has(name)
}

export function knowledgeDestructiveApprovalReason(name: string): string | undefined {
  if (name === 'knowledge_delete_base') return 'Delete this knowledge base and all of its documents permanently?'
  if (name === 'knowledge_delete_document') return 'Delete this knowledge-base document permanently?'
  return undefined
}

export function requireBaseEnabled(knowledge: KnowledgeService, baseId: string): void {
  const scope = knowledge.enabledScope()
  if (scope !== undefined && !scope.includes(baseId)) {
    throw new Error(`knowledge base "${baseId}" is not enabled`)
  }
  // Tool calls carry no browser session, so in AD mode they cannot present a
  // Kerberos ticket. SMB-backed bases that are not shared therefore stay
  // invisible to models; the panel (where a user is signed in) is the only
  // place those documents can be read.
  if (!knowledge.baseVisibleToService(baseId)) {
    throw new Error(`knowledge base "${baseId}" requires a signed-in user with file-server access; search it in the Knowledge panel`)
  }
}

export function requireDocumentEnabled(knowledge: KnowledgeService, documentId: string) {
  if (!knowledge.documentVisibleToService(documentId)) throw new Error(`document not found: ${documentId}`)
  const document = knowledge.getDocumentHeader(documentId)
  requireBaseEnabled(knowledge, document.baseId)
  return document
}

export function knowledgeUsage(knowledge: KnowledgeService): string {
  if (knowledge.storageUnavailable || !knowledge.isEnabled()) return ''
  const bases = knowledge.resolveInvocationScope().enabled.filter(base => knowledge.getConfigFor(base.id).injectUsagePrompt !== false)
  const visible = bases.filter(base => knowledge.baseVisibleToService(base.id))
  if (visible.length === 0) return ''
  const acknowledgeIds = new Set(visible
    .filter(base => knowledge.getConfigFor(base.id).acknowledgeFirst === true)
    .map(base => base.id))
  const mixed = acknowledgeIds.size > 0 && acknowledgeIds.size < visible.length
  const names = visible.map(base => {
    const marker = mixed && acknowledgeIds.has(base.id) ? ' [acknowledge first]' : ''
    // AD titles can originate with a different reader. Keep user-authored
    // strings in tool results, outside the system instructions.
    if (knowledge.authMode === 'ad') return `${base.id}${marker}`
    const name = base.name.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, ' ').slice(0, 100)
    return `${name} (${base.id})${marker}`
  }).join(', ')
  const acknowledge = mixed
    ? 'Before searching a base marked [acknowledge first], briefly tell the user what you understood and that you are going to look into it. '
    : acknowledgeIds.size > 0
      ? 'Before searching, briefly acknowledge the request in the progress update. '
      : ''
  const profile = knowledge.getConfig()
  const manual = !profile.autoRetrieve || profile.autoRetrieveMode === 'manual'
  return ensureWellFormed(
    acknowledge
    + (manual ? 'Automatic retrieval is off for this profile. Call knowledge_search for internal evidence. ' : '')
    + knowledgeInstructions(names),
  )
}

// The split bridge assembles its system prompt before it has a reader.
// Share the citation contract without advertising anyone's catalog.
export const lookupGuidance = 'Search all available libraries unless the user specifies a library. '
  + 'Use knowledge_search separately for any missing prerequisites and dates.\n' + knowledgeSkill

export const researchOffer = 'After an ordinary library answer, ask once whether the user wants a more thorough investigation for one research credit. '
  + 'When requested or accepted, use knowledge_research first with the original question. It asks for confirmation. Do not repeat the offer after research or a decline.'

export function knowledgeInstructions(names?: string): string {
  return 'When the user requests deep research, asks for obscure information or accepts your offer, call knowledge_research first with the original question. It asks for confirmation. If canceled, continue with ordinary search and skip the offer. '
    + 'If a user hints a search is unusually difficult, important or exhaustive, ask whether to use one research credit before starting deep research. '
    + 'After an ordinary knowledge answer, offer deep research for one research credit unless declined. One completed investigation counts as one credit, with no charge or limit. '
    + 'After research, answer from the checked findings, retain the linked titles, and identify only missing facts that prevent answering the question. Do not repeat the offer or claim credits were used. '
    + 'If a required fact remains missing, use additional authorized tools within the requested scope. Keep external sources distinct from library citations. '
    + (names ? 'Selected internal knowledge bases: ' + names + '. ' : 'Use only the libraries available to the signed-in reader. ')
    + 'For other factual questions, search these bases with knowledge_search before using the web; use the web only when the internal passages are missing, incomplete, or the user needs current information. '
    + 'Do not search the knowledge bases when the request clearly does not need stored knowledge (for example editing a file) — use the matching skill or tool instead. '
    + 'Use them for questions about policies, reports, contracts, transcripts or notes. Use knowledge_list_bases for the full current list. '
    + lookupGuidance + ' '
    + 'Cite library evidence inline. The interface shows matched passages as Markdown blockquotes. Avoid repeating them. If quoting, copy the exact words and put the citation immediately after them. '
    + 'Even for a paraphrase or a passing reference to the library, copy the supplied Markdown link onto that same line. A Sources footer alone is insufficient. '
    + 'If Knowledge is unavailable, apologize and say the knowledge system is having technical difficulties. Do not describe this as an empty search, invent evidence or silently use the web. '
    + 'If no relevant passage is available, cite other permitted sources normally. Never attribute automatic instructions to the user or discuss internal citation syntax. '
    + CITATION_GUIDANCE + ' '
    + 'Start the final reply with the direct answer, or say what is unknown. Explain briefly below. Give the conclusion only once, without a heading. Ignore request timestamps and time zones unless relevant to the question. '
    + 'Link sources inline beside the claims they support. The interface adds the source list automatically. Do not append a bibliography. '
    + 'A linked title opens the passage. The optional ↗ original link opens the stored file. '
    + 'Use fenced code blocks for code and tables for comparisons. '
    + 'Exception: when the user asks for help producing, editing, converting or formatting a file/dataset rather than a factual '
    + 'question, use the matching skill or tool instead of searching the knowledge bases. If no file path or attachment is given, '
    + 'ask for it directly instead of scanning unrelated workspace folders.'
}

export function registerToolAccess(ctx: Context): void {
  const knowledge = ctx.knowledge
  // Rebuild mode and scope guidance from the same live profile used by retrieval.
  ctx.systemPrompt.section({
    name: 'knowledge:usage',
    order: 110,
    text: () => knowledgeUsage(knowledge), interpolate: false,
  })

  // Invocation switch: when knowledge is disabled in the panel, every
  // knowledge_* tool is denied (Cherry's kb_* `applies` gate equivalent).
  ctx.tools.guard((exec) => {
    if (!exec.name.startsWith('knowledge_')) return undefined
    if (!knowledge.isEnabled()) return 'knowledge base invocation is turned off; enable it in the knowledge panel first'
    if (knowledgeToolWriteBlocked(knowledge.authMode, exec.name)) {
      return 'knowledge changes are disabled for model tools in AD mode; use the signed-in knowledge panel'
    }
    return undefined
  })

  // Permanent deletion always requires a one-shot user decision. The tools
  // runtime fails closed when no approval channel is mounted.
  ctx.on('tools/pre-execute', async (exec, next) => {
    const decision = await next()
    if (decision.kind !== 'allow') return decision
    const reason = knowledgeDestructiveApprovalReason(exec.name)
    if (reason !== undefined) return { kind: 'ask', reason }
    return decision
  })
}
