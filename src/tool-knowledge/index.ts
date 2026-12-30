/**
 * Model-facing knowledge tools. The tools consume the host `knowledge`
 * service and publish nothing themselves, so this row sits as an ordinary
 * tool plugin beside the service it reaches (the same split the goal and
 * interconnect tools use against their host services).
 * @module dsh-knowledge/tool-knowledge
 */

import type { Context } from '@deepseek-ai/cordis'
import { registerBridge } from '../bridge.js'
import { registerToolAccess } from './tool-access.js'
import { registerAutoRetrieve } from './auto-retrieve.js'
import { registerSearchTool } from './search-tool.js'
import { registerLibraryTools } from './library-tools.js'
import { registerDocumentTools } from './document-tools.js'
import { splitChatReaderRequired } from './chat-reader-admission.js'
import { indexHandler, registerIndexHost } from './index-host.js'

export { knowledgeDestructiveApprovalReason } from './tool-access.js'
export type { AnswerCheck, AnswerDecision, AnswerPrompt, GroundedAnswer } from './answer-check.js'
export { autoRetrieveBackground, buildAutoRetrieveMessage, foldBackground, userTextOf, type AutoRetrieveBackground, type AutoRetrievePolicy } from './auto-retrieve.js'
export { readerSearchPolicy } from './reader-policy.js'
export {
  clipAroundQuery, renderKnowledgeDocumentPage, renderKnowledgeEvidence,
  renderKnowledgeReadResult, renderKnowledgeSearchResult, SEARCH_RENDER_MAX_TOKENS,
} from './render.js'
export { channel, exchange, MAX_INDEX_EVENTS, privatePath, serveIndex, type Channel, type IndexEndpoint } from './index-channel.js'
export { indexHandler, registerIndexHost } from './index-host.js'

/** Services required before the tools can register. */
export const inject = ['knowledge', 'tools', 'systemPrompt']

export function apply(ctx: Context): void {
  registerIndexHost(ctx)
  if (splitChatReaderRequired() || process.env.DSH_KNOWLEDGE_GROUNDED === '1') {
    const ext = ctx.knowledge as typeof ctx.knowledge & { citationOrigin?(): string | undefined }
    const origin = ext.citationOrigin?.() ?? process.env.DSH_KNOWLEDGE_PUBLIC_ORIGIN
    if (!origin) {
      throw new Error('Configure a public origin before enabling reader-required or grounded knowledge mode.')
    }
    registerBridge(ctx, indexHandler(ctx), origin)
    return
  }
  registerToolAccess(ctx)
  registerSearchTool(ctx)
  registerLibraryTools(ctx)
  registerDocumentTools(ctx)
  registerAutoRetrieve(ctx)
}
