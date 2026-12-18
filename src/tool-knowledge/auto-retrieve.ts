import type { Context } from '@deepseek-ai/cordis'
import type { OriginalSourceCitation } from '../knowledge/citations.js'
import type { KnowledgeService } from '../knowledge/index.js'
import { estimateContextTokens, serializeContextWindow } from '../knowledge/context-protocol.js'
import { asksForTime } from '../knowledge/keyword-evidence.js'
import type { SearchHit, SearchResult } from '../knowledge/types.js'
import type { SessionUser } from '../knowledge/auth/session.js'
import {
  AUTO_RETRIEVE_CONTEXT_TURNS, rememberedSubject, containsStrictIdentifier, matchesPassage, findNamedBase,
  planAutoRetrieveQueries, retrievalIntent,
} from './auto-retrieve-query.js'
import { selectAutoRetrieveEvidence } from './auto-retrieve-selection.js'
import { clipAroundQuery, fitHeadTailToTokens, renderAutoRetrieveBackground, renderAutoRetrieveHit } from './render.js'

export function registerAutoRetrieve(ctx: Context): void {
  const knowledge = ctx.knowledge
  // Fold evidence into the same pre-step as the claimed user message.
  ctx.on('agent/pre-step', async ({ agent, messages, signal }, next) => {
    const decision = await next()
    if (decision.kind === 'reject' || decision.messages.length === 0 || signal.aborted) return decision
    const text = userTextOf(messages)
    if (text.length === 0) return decision
    const background = await retrieveForTurn(knowledge, agent, text, signal)
    if (!background) return decision
    // DSH brands UserMessage#id as MessageId; our literal cannot name the
    // brand, and the runtime accepts any unique string (the inject path has
    // used the same literal shape since the feature shipped).
    const folded = foldBackground(decision.messages, messages, background.message as never)
    if (signal.aborted || !background.current()) return decision
    background.commit()
    return { kind: 'enter', messages: folded }
  })
  // Forget this agent's throttle + context when it goes away.
  ctx.on('agent/disposed', ({ agent }) => {
    retrievalHistories.get(knowledge)?.delete(agent.id)
    localDeliveries.get(knowledge)?.delete(agent.id)
  })
  ctx.effect(() => () => {
    retrievalHistories.delete(knowledge)
    localDeliveries.delete(knowledge)
  }, 'knowledge: forget retrieval history')
}

// Both deployment modes remember the same bounded, cleaned search terms
// so a short follow-up can refer to the previous subject.
export async function retrieveForTurn(knowledge: KnowledgeService, agent: AutoRetrieveAgent,
  text: string, signal: AbortSignal, portable = false, reader?: SessionUser): Promise<AutoRetrieveBackground | undefined> {
  if (knowledge.storageUnavailable) return
  const config = knowledge.getConfig()
  if (!config.autoRetrieve || !knowledge.isEnabled() || config.autoRetrieveMode === 'manual') return
  const prior = retrievalHistories.get(knowledge)?.get(agent.historyId ?? agent.id)?.recent ?? []
  // Capture the scoped question even on a miss. A collection name like
  // Project-123456 must not become a required record on the next turn.
  let remembered = ''
  const result = await buildAutoRetrieveMessage(knowledge, agent, text, signal, prior, portable, reader,
    request => { remembered = rememberedSubject(request) })
  const recent = [...prior, remembered].filter(Boolean).slice(-AUTO_RETRIEVE_CONTEXT_TURNS)
  const history = retrievalHistories.get(knowledge)?.get(agent.historyId ?? agent.id)
  if (!history || signal.aborted) return
  if (!result) {
    history.recent = recent
    return
  }
  return { ...result, commit() {
    history.recent = recent
    result.commit()
  } }
}

/** Extract the claimed USER input (source kind 'user') from a pre-step batch —
 *  plugin context (our own background, agent-instructions, approvals…) never
 *  triggers a retrieval, so a folded background cannot re-trigger itself.
 *  Exported for tests. */
export function userTextOf(messages: readonly AutoRetrieveMessage[]): string {
  return messages
    .filter(message => message.source?.kind === 'user')
    .map(message => (message.content ?? [])
      .filter(block => block.type === 'text')
      .map(block => block.text ?? '')
      .join(' '))
    .join(' ')
    .trim()
}

/** Insert the background message right after the claimed batch (agent-instructions
 *  fold posture): the direct prompt precedes it, driver context follows it.
 *  Exported for tests. */
export function foldBackground<T>(
  decisionMessages: T[],
  claimedMessages: readonly AutoRetrieveMessage[],
  background: T,
): T[] {
  let lastClaimedIndex = -1
  for (let i = decisionMessages.length - 1; i >= 0; i -= 1) {
    if (claimedMessages.includes(decisionMessages[i] as unknown as AutoRetrieveMessage)) {
      lastClaimedIndex = i
      break
    }
  }
  if (lastClaimedIndex < 0) return [...decisionMessages, background]
  return [
    ...decisionMessages.slice(0, lastClaimedIndex + 1),
    background,
    ...decisionMessages.slice(lastClaimedIndex + 1),
  ]
}

/** Minimal structural view of an agent the auto-retriever folds into. */
interface AutoRetrieveAgent {
  readonly historyId?: string
  readonly delivered?: boolean
  readonly id: string
  inject(message: unknown): void
}

/** Minimal structural view of a claimed user message. */
interface AutoRetrieveMessage {
  readonly content: ReadonlyArray<{ readonly type?: string; readonly text?: string }>
  readonly source?: { readonly kind?: string; readonly plugin?: string }
}

/** Baseline top-k; the actual count adapts to how tightly scores cluster. */
const AUTO_RETRIEVE_TOP_K = 3
const AUTO_RETRIEVE_MAX_K = 6

/**
 * Fewer passages when only one clearly stands out, more when several are
 * within ~10% of the best score: aims for an average of 3–4 without padding
 * context with weak matches.
 */
export function adaptiveEvidenceCount(ranked: readonly { score: number }[]): number {
  if (ranked.length === 0) return 0
  if (ranked.length === 1) return 1
  const top = ranked[0]!.score
  if (!(top > 0) || !Number.isFinite(top)) return Math.min(AUTO_RETRIEVE_TOP_K, ranked.length)
  // One clear winner and a distant second: inject only the winner.
  if (ranked[1]!.score < top * 0.5) return 1
  // Several near-equal candidates: allow a few more, bounded.
  const tight = ranked.filter(hit => hit.score >= top * 0.9).length
  if (tight > 3) return Math.min(AUTO_RETRIEVE_MAX_K, tight)
  return Math.min(AUTO_RETRIEVE_TOP_K, ranked.length)
}
/**
 * Follow-up window for one agent: injected background rides a
 * user-role message that persists in the session log, so without a throttle a
 * long conversation accumulates one background dump per turn and inflates the
 * context for every later step. The gate is topic-aware: a NEW topic injects
 * up to three hits, while a same-topic follow-up inside the window may add at
 * most one previously unseen evidence delta.
 */
const AUTO_RETRIEVE_MIN_INTERVAL_MS = 5 * 60_000

/** Rerank budget on the pre-step (latency-critical) path: a remote reranker
 *  past this budget degrades to the BM25 order instead of delaying the model's
 *  first token. Explicit knowledge_search keeps the full 60s budget. */
const AUTO_RETRIEVE_RERANK_TIMEOUT_MS = 4000
/** Candidate pool fetched from the store (multi-base coverage before per-base voting). */
const AUTO_RETRIEVE_CANDIDATE_POOL = 12
/** Chunk-id memory cap for injection dedup; oldest entries expire first. */
const AUTO_RETRIEVE_MAX_MEMORY = 50

interface RetrievalHistory {
  recent: string[]
  lastInjection: number
  firstInjected: boolean
  keywords: string[]
  chunks: Set<string>
}

// Only the owner of the agent can reliably observe disposal. Keep one marker
// per live local agent. Remote agents bring their marker from the chat bridge.
const localDeliveries = new WeakMap<KnowledgeService, Set<string>>()
const retrievalHistories = new WeakMap<KnowledgeService, Map<string, RetrievalHistory>>()

function retrievalHistory(knowledge: KnowledgeService, agentId: string): RetrievalHistory {
  let agents = retrievalHistories.get(knowledge)
  if (!agents) {
    agents = new Map()
    retrievalHistories.set(knowledge, agents)
  }
  let history = agents.get(agentId)
  if (!history) {
    history = { recent: [], lastInjection: 0, firstInjected: false, keywords: [], chunks: new Set() }
  }
  // A remote host may disappear without an agent/disposed event.
  agents.delete(agentId)
  agents.set(agentId, history)
  if (agents.size > 4096) agents.delete(agents.keys().next().value!)
  return history
}
/** Last logged failure signature by stage, per service instance. Agents share
 * one provider/runtime, so provider outages must not emit one warning per
 * concurrent agent. Weak keys also avoid retaining disposed services. */
const autoRetrieveLogStates = new WeakMap<KnowledgeService, Map<string, string>>()

/** A folded auto-retrieve background message with a producer-owned source. */
export interface AutoRetrieveBackground {
  readonly message: {
    role: 'user'
    content: ReadonlyArray<{ type: 'text'; text: string }>
    source: { kind: 'dsh-knowledge' }
    id: string
  }
  /** Recheck captured publications immediately before delivery. */
  current(): boolean
  recheck?(): Promise<boolean>
  /** Commit throttle/dedup state only after the message was actually folded or injected. */
  commit(): void
}

/** Search the bases for `text` and build the background message to fold into
 *  the triggering pre-step batch. Returns undefined when nothing clears the
 *  gates (best-effort; never throws). State is committed separately, after a
 *  caller has successfully folded or injected the returned message. */
export async function buildAutoRetrieveMessage(
  knowledge: KnowledgeService,
  agent: AutoRetrieveAgent,
  text: string,
  signal?: AbortSignal,
  contextText?: string | readonly string[], portable = false, reader?: SessionUser,
  remember?: (request: string) => void,
): Promise<AutoRetrieveBackground | undefined> {
  try {
    if (signal?.aborted) return undefined
    const retrievalMode = knowledge.getConfig().autoRetrieveMode ?? 'every'
    // A disabled turn does not start a new agent lifetime. Keep the
    // first-delivery marker, but exclude this turn from follow-up queries.
    if (!knowledge.isEnabled() || !knowledge.getConfig().autoRetrieve || retrievalMode === 'manual') return undefined

    // Resolve an explicit base against the complete registry BEFORE enabled
    // scope and auto-retrieve switches/weights. Naming an inaccessible or
    // opted-out base must fail closed instead of searching other bases.
    const scope = knowledge.resolveInvocationScope()
    const namedBase = findNamedBase(scope.all, text)
    const history = retrievalHistory(knowledge, agent.historyId ?? agent.id)
    const delivered = () => history.firstInjected || (portable
      ? agent.delivered === true
      : localDeliveries.get(knowledge)?.has(agent.id) === true)
    const visible = reader ? new Set(await Promise.all(scope.enabled.map(async base =>
      knowledge.baseEligibleForReaderTools(base.id) && await knowledge.canAccessBase(reader, base.id, signal, true)
        ? base.id : undefined))) : undefined
    const eligible = (id: string) => {
      if (namedBase && id !== namedBase.id || (visible ? !visible.has(id) || !knowledge.baseEligibleForReaderTools(id) : knowledge.baseVisibleToService?.(id) === false)) return false
      const config = knowledge.getConfigFor(id)
      return config.autoRetrieve && config.autoRetrieveWeight > 0
        && config.autoRetrieveMode !== 'manual'
        && !(config.autoRetrieveMode === 'first' && delivered())
    }
    if (retrievalMode === 'first' && delivered()) return undefined
    const bases = scope.enabled.filter(base => eligible(base.id))
    if (bases.length === 0) return undefined
    // Recheck the original selection at each asynchronous handoff. A changed
    // scope can also invalidate the reranker chosen for the joint result.
    const scopeCurrent = () => {
      const config = knowledge.getConfig()
      if (!knowledge.isEnabled() || !config.autoRetrieve || config.autoRetrieveMode === 'manual'
        || (config.autoRetrieveMode === 'first' && delivered())) return false
      const active = new Set(knowledge.resolveInvocationScope().enabled.map(base => base.id))
      return bases.every(base => active.has(base.id) && eligible(base.id))
    }

    const now = Date.now()
    const request = namedBase?.request ?? text
    remember?.(request)
    const queryPlan = planAutoRetrieveQueries(request, contextText)
    const currentQuery = queryPlan.primary
    if (currentQuery.length === 0) return undefined
    const throttled = now - history.lastInjection < AUTO_RETRIEVE_MIN_INTERVAL_MS
    const prevKeywords = history.keywords
    const intent = retrievalIntent(request, queryPlan)
    if (!intent) return undefined
    const { topicSignal, identifiers, relevanceQuery, inherited } = intent
    const sameTopic = prevKeywords.length > 0 && topicSignal.some(keyword => prevKeywords.includes(keyword))
    if (signal?.aborted) return undefined

    // One wall-clock budget covers lexical retrieval plus the optional remote
    // rerank. The search itself is explicitly forbidden from invoking a
    // configured reranker, preventing local model startup and remote double
    // billing on this latency-critical path.
    const deadlineAt = Date.now() + AUTO_RETRIEVE_RERANK_TIMEOUT_MS
    const budgetSignal = AbortSignal.timeout(AUTO_RETRIEVE_RERANK_TIMEOUT_MS)
    const lifetime = knowledge.serviceSignal
    const executionSignal = AbortSignal.any([budgetSignal, ...(signal ? [signal] : []), ...(lifetime ? [lifetime] : [])])
    const guards = new Map<string, () => boolean>()
    const accepts = (id: string) => {
      if (!knowledge.documentReadGuard) return true
      if (!guards.has(id)) guards.set(id, knowledge.documentReadGuard(id))
      return guards.get(id)!() && (reader !== undefined || knowledge.documentVisibleToService(id))
    }
    const search = reader
      ? (request: Parameters<KnowledgeService['search']>[0], options: Parameters<KnowledgeService['search']>[1]) =>
        knowledge.searchAuthorized(reader, request, { ...options, freshPermissions: true })
      : knowledge.search.bind(knowledge)
    // A short subject or a code like PX-34 can require substring search.
    // A timing word could become the only indexed term in that lookup.
    const variant = inherited && (identifiers.length || [...inherited].length < 3) ? inherited : queryPlan.enhanced
    const searchRequest = {
      query: currentQuery,
      ...(variant !== undefined ? { queries: [variant] } : {}),
      topK: AUTO_RETRIEVE_CANDIDATE_POOL,
      mode: 'lexical' as const,
      ...(namedBase ? { baseId: namedBase.id } : { baseIds: bases.map(base => base.id) }),
    }
    const omittedAuto = new Set([...knowledge.omittedFor(agent.id), ...history.chunks])
    const searchStartedAt = Date.now()
    let searchResult: SearchResult
    const literal = request.trim().replace(/[!?。！？.,，]+$/u, '')
    const exactId = identifiers.find(id => id.value === literal || id.value === currentQuery) ??
      (inherited && identifiers.length === 1 ? identifiers[0] : undefined)
    let exactCompound = /^\p{Script=Han}{4,}$/u.test(currentQuery) ? currentQuery : undefined
    try {
      searchResult = await awaitWithSignal(
        search(searchRequest, { focus: true, rerank: 'skip', signal: executionSignal, deadlineAt, accepts, omitted: omittedAuto,
          ...(asksForTime(request) && { timing: true }) }),
        executionSignal,
      )
      // A question word can separate a Chinese compound so none of the
      // original trigrams occur in the article. Retry only an empty result.
      const compound = currentQuery.replace(/(?<=\p{Script=Han})(?:怎么|如何|怎样)(?=\p{Script=Han})/gu, '')
      if (!searchResult.hits.length && compound !== currentQuery && !queryPlan.enhanced) {
        if (/^\p{Script=Han}{4,}$/u.test(compound)) exactCompound = compound
        if (!scopeCurrent()) return undefined
        searchResult = await awaitWithSignal(search({ ...searchRequest, query: compound },
          { rerank: 'skip', signal: executionSignal, deadlineAt, accepts, omitted: omittedAuto }), executionSignal)
      }
      clearAutoRetrieveFailure(knowledge, 'search')
      clearAutoRetrieveFailure(knowledge, 'planner')
    } catch (error) {
      if (signal?.aborted) return undefined
      if (budgetSignal.aborted) {
        logAutoRetrieveFailure(knowledge, 'search', undefined, 0, Date.now() - searchStartedAt, budgetSignal.reason)
        return undefined
      }
      logAutoRetrieveFailure(knowledge, 'search', undefined, 0, Date.now() - searchStartedAt, error)
      return undefined
    }
    if (signal?.aborted) return undefined
    if (budgetSignal.aborted) {
      logAutoRetrieveFailure(knowledge, 'search', undefined, searchResult.hits.length, Date.now() - searchStartedAt, budgetSignal.reason)
      return undefined
    }

    // Remove previously delivered evidence before relevance gates, rerank, and
    // seat allocation. An old top hit can no longer consume the winner slot or
    // prevent a genuinely fresh lower-ranked delta from being injected.
    const injected = new Set([...history.chunks, ...omittedAuto])
    const basesById = new Map(bases.map(base => [base.id, base]))
    const nameOf = (id: string): string => basesById.get(id)?.name ?? id
    // Optional so lightweight service stubs and non-web hosts keep working;
    // the real service always resolves original-file links when raw bytes exist.
    const citationOfHit = (hit: SearchHit): OriginalSourceCitation | undefined => {
      // Only the anchor is guaranteed to survive the final token budget.
      const { contextWindow, ...anchor } = hit
      return knowledge.citationFor?.(contextWindow ? {
        ...anchor, sourceSpans: [...(hit.sourceSpans ?? []), ...(contextWindow.anchor.sourceSpans ?? [])],
      } : hit)
    }
    if (!scopeCurrent()) return undefined
    const scored = searchResult.hits
      .filter(hit => basesById.has(hit.baseId) && accepts(hit.docId))
      .map(hit => pruneInjectedEvidence(hit, injected))
      .filter((hit): hit is SearchHit => hit !== undefined)
      .map(hit => {
        const evidence = renderAutoRetrieveHit(hit, nameOf(hit.baseId), relevanceQuery, undefined, citationOfHit(hit)).evidence
        const lexical = searchResult.scoreKind === 'rrf' ? hit.lexicalScore ?? 0 : hit.score
        // A complete literal can have near-zero IDF in a small library.
        // Require it in the passage itself on both primary and retry searches.
        const exact = exactId ? containsStrictIdentifier(hit.text, exactId)
          : exactCompound && hit.text.includes(exactCompound) && evidence.includes(exactCompound)
        return { hit, evidence, score: exact ? (1 + lexical) / 2 : lexical }
      })
      .filter(candidate => matchesPassage(relevanceQuery, candidate.evidence, candidate.hit, identifiers))
      .sort((a, b) => b.score - a.score)

    // Use a remote model only when authorized for all participating bases.
    // relevance scores replace BM25 for the injection order. The local
    // cross-encoder is skipped (loading ~280MB per user message is too heavy).
    const rerank = namedBase !== undefined
      ? rerankSettingsForBase(knowledge, namedBase.id)
      : knowledge.rerankSettings(bases)
    let ranked = scored
    let scoreKind: 'lexical' | 'rrf' | 'rerank' = searchResult.scoreKind === 'rrf' ? 'rrf' : 'lexical'
    const epoch = knowledge.processingSignal
    if (!reader && !epoch?.aborted && rerank !== undefined && !rerank.model.startsWith('local:') && scored.length > 1) {
      const rerankSignal = epoch ? AbortSignal.any([executionSignal, epoch]) : executionSignal
      try {
        const { rerankCandidates } = await import('../knowledge/rerank.js')
        rerankSignal.throwIfAborted()
        if (!scopeCurrent() || !scored.every(candidate => accepts(candidate.hit.docId))) return undefined
        const remainingMs = Math.ceil(deadlineAt - Date.now())
        if (remainingMs <= 0) throw new DOMException('auto-retrieve rerank deadline expired', 'TimeoutError')
        const rerankQuery = fitHeadTailToTokens(relevanceQuery, 128)
        const evidenceBudget = Math.max(1, Math.min(352, 480 - estimateContextTokens(rerankQuery)))
        const scores = await awaitWithSignal(rerankCandidates(
          rerank.baseUrl, rerank.model, rerank.apiKey, rerankQuery,
          scored.map(candidate => ({
            id: candidate.hit.chunkId,
            text: clipAroundQuery(candidate.evidence, relevanceQuery, evidenceBudget),
          })),
          {
            topN: AUTO_RETRIEVE_CANDIDATE_POOL,
            timeoutMs: remainingMs,
            deadlineAt,
            retries: 0,
            beforeSend: () => {
              if (!scopeCurrent() || !scored.every(candidate => accepts(candidate.hit.docId))) throw new Error('Rerank passage access changed')
            },
            signal: rerankSignal,
          },
        ), rerankSignal)
        if (signal?.aborted) return undefined
        if (budgetSignal.aborted) throw abortReason(budgetSignal)
        const reranked = scored
          .filter(candidate => scores.has(candidate.hit.chunkId))
          .map(candidate => ({ ...candidate, score: scores.get(candidate.hit.chunkId)! }))
          .sort((a, b) => b.score - a.score)
        if (reranked.length > 0) {
          ranked = reranked
          scoreKind = 'rerank'
          clearAutoRetrieveFailure(knowledge, 'rerank')
        }
      } catch (error) {
        if (signal?.aborted) return undefined
        if (budgetSignal.aborted) {
          logAutoRetrieveFailure(
            knowledge,
            'rerank',
            rerank.model,
            scored.length,
            AUTO_RETRIEVE_RERANK_TIMEOUT_MS,
            budgetSignal.reason,
          )
        } else {
          logAutoRetrieveFailure(
            knowledge,
            'rerank',
            rerank.model,
            scored.length,
            AUTO_RETRIEVE_RERANK_TIMEOUT_MS - Math.max(0, deadlineAt - Date.now()),
            error,
          )
        }
      }
    }
    if (lifetime?.aborted || !scopeCurrent()) return undefined
    ranked = ranked.filter(candidate => accepts(candidate.hit.docId))
    const chosen = selectAutoRetrieveEvidence(
      ranked, scoreKind, throttled && sameTopic ? 1 : adaptiveEvidenceCount(ranked),
      id => basesById.has(id) ? knowledge.getConfigFor(id).autoRetrieveWeight : 0,
    )
    if (chosen.length === 0 || signal?.aborted) return undefined

    const rendered = renderAutoRetrieveBackground(
      chosen, nameOf, relevanceQuery, identifiers,
      knowledge.getConfig().autoRetrieveCitation !== false, citationOfHit, portable,
    )
    if (rendered === undefined || signal?.aborted) return undefined

    const current = () => !lifetime?.aborted && !signal?.aborted && scopeCurrent() && rendered.delivered.every(hit => accepts(hit.docId))
    let committed = false
    return {
      ...(reader && { async recheck() {
        if (!current()) return false
        const ids = [...new Set(rendered.delivered.map(hit => hit.docId))]
        const allowed = await knowledge.filterDocumentIds(reader, ids, signal, true)
        return ids.every(id => allowed.has(id)) && current()
      } }),
      current,
      message: {
        role: 'user',
        content: [{ type: 'text', text: rendered.text }],
        source: { kind: 'dsh-knowledge' },
        id: crypto.randomUUID(),
      },
      commit() {
        if (committed) return
        committed = true
        history.lastInjection = Date.now()
        history.firstInjected = true
        if (!portable) {
          let agents = localDeliveries.get(knowledge)
          if (!agents) localDeliveries.set(knowledge, agents = new Set())
          agents.add(agent.id)
        }
        history.keywords = topicSignal
        const nextInjected = history.chunks
        for (const chunkId of rendered.chunkIds) nextInjected.add(chunkId)
        while (nextInjected.size > AUTO_RETRIEVE_MAX_MEMORY) {
          const oldest = nextInjected.values().next().value as string | undefined
          if (oldest === undefined) break
          nextInjected.delete(oldest)
        }
      },
    }
  } catch (error) {
    // Best-effort: auto-retrieval must never break a turn.
    if (signal?.aborted) return undefined
    if (error instanceof Error && (error.name === 'AbortError' || error.name === 'TimeoutError')) return undefined
    logAutoRetrieveFailure(knowledge, 'planner', undefined, 0, 0, error)
    return undefined
  }
}

/** Back-compat entry: build the background and inject it via the agent handle
 *  (used by tests; production folds via agent/pre-step instead). */
export async function autoRetrieveBackground(
  knowledge: KnowledgeService,
  agent: AutoRetrieveAgent,
  text: string,
): Promise<void> {
  const background = await buildAutoRetrieveMessage(knowledge, agent, text)
  if (background?.current()) {
    agent.inject(background.message)
    background.commit()
  }
}

/** Keep a fresh anchor while removing neighbour excerpts already shown in an
 * earlier turn. This prevents overlapping ContextWindows from re-injecting
 * old evidence without discarding a genuinely new adjacent chunk. */
function pruneInjectedEvidence(hit: SearchHit, injected: ReadonlySet<string>): SearchHit | undefined {
  if (injected.has(hit.chunkId)) return undefined
  const window = hit.contextWindow
  if (window === undefined) return hit
  if (injected.has(window.anchor.chunkId)) return undefined
  const before = window.before.filter(excerpt => !injected.has(excerpt.chunkId))
  const after = window.after.filter(excerpt => !injected.has(excerpt.chunkId))
  const removedBefore = before.length !== window.before.length
  const removedAfter = after.length !== window.after.length
  const next = {
    ...window,
    before,
    after,
    estimatedTokens: 0,
    hasMoreBefore: window.hasMoreBefore || removedBefore,
    hasMoreAfter: window.hasMoreAfter || removedAfter,
  }
  next.estimatedTokens = estimateContextTokens(serializeContextWindow(next))
  const { siblingContext: _legacy, ...anchor } = hit
  return { ...anchor, contextWindow: next }
}

function rerankSettingsForBase(
  knowledge: KnowledgeService,
  baseId: string,
): { model: string; baseUrl: string; apiKey: string } | undefined {
  const config = knowledge.getConfigFor(baseId)
  const model = config.rerankModel.trim()
  if (model.length === 0) return undefined
  return { model, baseUrl: config.rerankBaseUrl, apiKey: config.rerankApiKey }
}

async function awaitWithSignal<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) throw abortReason(signal)
  return await new Promise<T>((resolve, reject) => {
    const onAbort = (): void => reject(abortReason(signal))
    signal.addEventListener('abort', onAbort, { once: true })
    promise.then(
      value => {
        signal.removeEventListener('abort', onAbort)
        resolve(value)
      },
      error => {
        signal.removeEventListener('abort', onAbort)
        reject(error)
      },
    )
  })
}

function abortReason(signal: AbortSignal): Error {
  return signal.reason instanceof Error
    ? signal.reason
    : new DOMException('The operation was aborted', 'AbortError')
}

function logAutoRetrieveFailure(
  knowledge: KnowledgeService,
  stage: 'search' | 'rerank' | 'planner',
  model: string | undefined,
  candidateCount: number,
  elapsedMs: number,
  error: unknown,
): void {
  const code = autoRetrieveErrorCode(error)
  const safeModel = safeLogToken(model ?? 'none')
  const signature = `${safeModel}:${code}`
  const states = autoRetrieveLogStates.get(knowledge) ?? new Map<string, string>()
  if (states.get(stage) === signature) return
  states.set(stage, signature)
  autoRetrieveLogStates.set(knowledge, states)
  knowledge.warn(
    `auto-retrieve degraded stage=${stage} model=${safeModel} code=${safeLogToken(code)}`
    + ` candidateCount=${Math.max(0, Math.trunc(candidateCount))}`
    + ` elapsedMs=${Math.max(0, Math.trunc(elapsedMs))}`,
  )
}

function clearAutoRetrieveFailure(knowledge: KnowledgeService, stage: 'search' | 'rerank' | 'planner'): void {
  const states = autoRetrieveLogStates.get(knowledge)
  if (states === undefined) return
  states.delete(stage)
  if (states.size === 0) autoRetrieveLogStates.delete(knowledge)
}

function autoRetrieveErrorCode(error: unknown): string {
  if (error instanceof DOMException && error.name === 'TimeoutError') return 'timeout'
  if (error instanceof Error && error.name === 'AbortError') return 'aborted'
  if (typeof error === 'object' && error !== null) {
    const detail = (error as { detail?: { code?: unknown } }).detail
    if (typeof detail?.code === 'string') return detail.code
    const code = (error as { code?: unknown }).code
    if (typeof code === 'string') return code
  }
  return 'provider_error'
}

function safeLogToken(value: string): string {
  return value.replace(/[^a-zA-Z0-9_.:/-]+/g, '_').slice(0, 128) || 'unknown'
}
