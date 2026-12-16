/**
 * Model-facing knowledge tools. The tools consume the host `knowledge`
 * service and publish nothing themselves, so this row sits as an ordinary
 * tool plugin beside the service it reaches (the same split the goal and
 * interconnect tools use against their host services).
 * @module dsh-knowledge/tool-knowledge
 */

import type { Context } from '@deepseek-ai/cordis'
import { registerIndexHost } from './index-host.js'
import { registerActivity } from './research-activity.js'
import { registerChatCitations } from './chat-citations.js'
import { registerToolAccess } from './tool-access.js'
import { registerAutoRetrieve } from './auto-retrieve.js'
import { registerResearchTool } from './research-tool.js'
import { registerSearchTool } from './search-tool.js'
import { registerLibraryTools } from './library-tools.js'
import { registerDocumentTools } from './document-tools.js'
import { registerPruneTool } from './prune-tool.js'

export { knowledgeDestructiveApprovalReason } from './tool-access.js'
export { adaptiveEvidenceCount, autoRetrieveBackground, buildAutoRetrieveMessage, foldBackground, userTextOf, type AutoRetrieveBackground } from './auto-retrieve.js'
export {
  clipAroundQuery, renderKnowledgeDocumentPage, renderKnowledgeEvidence,
  renderKnowledgeReadResult, renderKnowledgeSearchResult, SEARCH_RENDER_MAX_TOKENS,
} from './render.js'

/** Services required before the tools can register. */
export const inject = ['knowledge', 'tools', 'systemPrompt']

export function apply(ctx: Context): void {
  registerIndexHost(ctx)
  registerToolAccess(ctx)
  registerChatCitations(ctx)
  registerActivity(ctx)
  registerSearchTool(ctx)
  registerResearchTool(ctx)
  registerLibraryTools(ctx)
  registerDocumentTools(ctx)
  registerPruneTool(ctx)
  registerAutoRetrieve(ctx)
}

// Headless server uses exactly the same tool handlers as the DSH indexing role.
export { indexHandler } from './index-host.js'
export { serveIndex, channel } from './index-channel.js'
