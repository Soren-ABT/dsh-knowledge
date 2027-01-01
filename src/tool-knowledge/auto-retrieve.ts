import type { Context } from '@deepseek-ai/cordis'
import type { KnowledgeService } from '../knowledge/index.js'
import { estimateContextTokens } from '../knowledge/context-protocol.js'
import type { SearchHit, SearchResult } from '../knowledge/types.js'
import type { SourceReference } from '../knowledge/source-reference.js'
import { VisibleSources } from './visible-sources.js'
import { readerFollowup, readerKey, renderReaderEvidence } from './reader-followup.js'
import { configuredCounter } from './token-budget.js'
import { measureDisplay } from './display-scope.js'
import {
  AUTO_RETRIEVE_CONTEXT_TURNS, cleanRetrieveQuery, comparesIdentifiers, containsStrictIdentifier, findNamedBase,
  evidenceConstraint, keywordConstraint, planAutoRetrieveQueries, retrievalIntent,
} from './auto-retrieve-query.js'
import { compactAutoWindows, repeatedPassage, trimCoveredNeighbours, VisibleEvidence } from './auto-retrieve-overlap.js'
import { qualifierConstraint } from './auto-retrieve-qualifiers.js'
import { requestedValue } from './requested-value.js'
import { localEvidenceGate, localSearchPlan } from './auto-retrieve-local.js'
import { linkedEvidence } from './linked-evidence.js'
import { createAnswerCheck, type AnswerCheck } from './answer-check.js'
import {
  comparisonCoverage, LEXICAL_MIN_SCORE, selectAutoRetrieveEvidence, type AutoRetrieveCandidate, type EvidenceGate,
} from './auto-retrieve-selection.js'
import { quantityChecks } from './quantity-evidence.js'
import { clipAroundQuery, fitHeadTailToTokens, renderAutoRetrieveBackground, renderAutoRetrieveHit, renderVerifiedBackground } from './render.js'

export function registerAutoRetrieve(ctx: Context): void {
  const knowledge = ctx.knowledge
  // Fold evidence into the same pre-step as the claimed user message.
  ctx.on('agent/pre-step', async ({ agent, messages, signal }, next) => {
    const decision = await next()
    if (decision.kind === 'reject' || signal.aborted) return decision
    if ('startsRequestSeries' in decision && decision.startsRequestSeries) retrievalHistories.get(knowledge)?.delete(agent.id)
    if (!decision.messages.length || !messages.length) return decision
    // A downstream listener can copy, revise or withdraw an offered prompt.
    // Search only the admitted text of messages from this claim.
    const ids = new Set(messages.map(message => message.id))
    const admitted = decision.messages.filter(message => ids.has(message.id))
    // Flattening two text blocks can move a quote marker away from the
    // line start. Never reinterpret such a batch as an ordinary remote query.
    const blocks = admitted.filter(m => m.source?.kind === 'user').flatMap(m => m.content.filter(p => p.type === 'text'))
    if (blocks.length > 1 && blocks.some(p => p.type === 'text' && /^> /mu.test(p.text))) return decision
    const text = userTextOf(admitted)
    if (text.length === 0) return decision
    // Bind to the history selected by this request, even for a search with
    // no hits. A scope or series change can replace it while we are waiting.
    const turn: AdmittedTurn = {}
    const background = await prepareBackground(knowledge, agent, text, signal, undefined, turn)
    const binding = turn.binding
    if (signal.aborted || !binding || retrievalHistories.get(knowledge)?.get(agent.id) !== binding.history) return decision
    const { history, order } = binding
    const remembered = cleanRetrieveQuery(binding.question)
    if (remembered) {
      // A slow request must not evict a more recent turn or reverse the
      // priority of the two bounded, cleaned follow-up queries.
      history.recent = [...history.recent, { order, text: remembered }]
        .sort((a, b) => a.order - b.order).slice(-AUTO_RETRIEVE_CONTEXT_TURNS)
    }
    if (background === undefined) return decision
    // DSH brands UserMessage#id as MessageId; our literal cannot name the
    // brand, and the runtime accepts any unique string (the inject path has
    // used the same literal shape since the feature shipped).
    const folded = foldBackground(decision.messages, admitted, background.message as never)
    if (signal.aborted) return decision
    background.commit()
    return { ...decision, messages: folded }
  })
  // Forget this agent's throttle + context when it goes away.
  ctx.on('agent/disposed', ({ agent }) => { retrievalHistories.get(knowledge)?.delete(agent.id) })
  ctx.effect(() => () => { retrievalHistories.delete(knowledge) }, 'knowledge: forget retrieval history')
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
  readonly id: string
  inject(message: unknown): void
}

/** Minimal structural view of a claimed user message. */
interface AutoRetrieveMessage {
  readonly content: ReadonlyArray<{ readonly type?: string; readonly text?: string }>
  readonly source?: { readonly kind?: string; readonly plugin?: string }
}

/** How many top chunks to inject as background. */
const AUTO_RETRIEVE_TOP_K = 3
/**
 * Minimum gap between injections for one agent: injected background rides a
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
/** Bounded FIFO of delivered chunk ids and partial ranges. */
const AUTO_RETRIEVE_MAX_MEMORY = 50

interface RetrievalHistory {
  readonly scopeKey: string
  recent: { order: number; text: string }[]
  sequence: number
  lastCommitted: number
  lastInjection: number
  keywords: string[]
  chunks: Set<string>
}

interface AdmittedTurn {
  binding?: { history: RetrievalHistory; order: number; question: string }
}

const retrievalHistories = new WeakMap<KnowledgeService, Map<string, RetrievalHistory>>()

function retrievalHistory(knowledge: KnowledgeService, agentId: string, scopeKey: string): RetrievalHistory {
  let agents = retrievalHistories.get(knowledge)
  if (!agents) {
    agents = new Map()
    retrievalHistories.set(knowledge, agents)
  }
  let history = agents.get(agentId)
  if (!history || history.scopeKey !== scopeKey) {
    history = { scopeKey, recent: [], sequence: 0, lastCommitted: 0, lastInjection: 0, keywords: [], chunks: new Set() }
    agents.set(agentId, history)
  }
  return history
}
/** Last logged failure signature by stage, per service instance. Agents share
 * one provider/runtime, so provider outages must not emit one warning per
 * concurrent agent. Weak keys also avoid retaining disposed services. */
const autoRetrieveLogStates = new WeakMap<KnowledgeService, Map<string, string>>()

/** A folded auto-retrieve background message with a producer-owned source. */
export interface AutoRetrieveBackground {
  /** Available to a trusted answer producer for verified backgrounds only. */
  readonly answerCheck?: AnswerCheck
  readonly message: {
    role: 'user'
    content: ReadonlyArray<{ type: 'text'; text: string }>
    source: { kind: 'dsh-knowledge'; knowledgeSources?: SourceReference[] }
    id: string
  }
  /** Commit throttle/dedup state only after the message was actually folded or injected. */
  commit(): void
}

/** Search the bases for `text` and build the background message to fold into
 *  the triggering pre-step batch. Returns undefined when nothing clears the
 *  gates (best-effort; never throws). State is committed separately, after a
 *  caller has successfully folded or injected the returned message. */
export function buildAutoRetrieveMessage(
  knowledge: KnowledgeService,
  agent: AutoRetrieveAgent,
  text: string,
  signal?: AbortSignal,
  contextText?: string | readonly string[],
): Promise<AutoRetrieveBackground | undefined> {
  return prepareBackground(knowledge, agent, text, signal, contextText)
}

async function prepareBackground(
  knowledge: KnowledgeService,
  agent: AutoRetrieveAgent,
  text: string,
  signal?: AbortSignal,
  contextText?: string | readonly string[],
  turn?: AdmittedTurn,
): Promise<AutoRetrieveBackground | undefined> {
  try {
    if (signal?.aborted) return undefined
    if (!knowledge.isEnabled() || !knowledge.getConfig().autoRetrieve) {
      retrievalHistories.get(knowledge)?.delete(agent.id)
      return undefined
    }

    // Resolve an explicit base against the complete registry BEFORE enabled
    // scope and auto-retrieve switches/weights. Naming an inaccessible or
    // opted-out base must fail closed instead of searching other bases.
    const quote = readerFollowup(text)
    if (quote === null) return
    if (quote) text = quote.question
    const scope = knowledge.resolveInvocationScope()
    const namedBase = findNamedBase(scope.all, text)
    const bases = scope.enabled.filter(base => {
      if (namedBase && base.id !== namedBase.id) return false
      const config = knowledge.getConfigFor(base.id)
      return config.autoRetrieve && config.autoRetrieveWeight > 0
    })
    if (bases.length === 0) {
      retrievalHistories.get(knowledge)?.delete(agent.id)
      return undefined
    }

    // A follow-up must not append a previous scope's user terms, particularly
    // when the new scope uses another remote reranker.
    const baseIds = bases.map(base => base.id)
    const history = retrievalHistory(knowledge, agent.id, JSON.stringify([...baseIds].sort()))
    const order = ++history.sequence
    if (turn) turn.binding = { history, order, question: text }
    const now = Date.now()
    const queryPlan = planAutoRetrieveQueries(text, quote ? [] : contextText ?? history.recent.map(entry => entry.text))
    const currentQuery = queryPlan.primary
    if (currentQuery.length === 0) return undefined
    const throttled = now - history.lastInjection < AUTO_RETRIEVE_MIN_INTERVAL_MS
    const prevKeywords = history.keywords
    const intent = retrievalIntent(text, queryPlan) ?? (quote && /[?？]/u.test(text) ? { topicSignal: [], identifiers: [] } : undefined)
    if (!intent) return undefined
    const { topicSignal } = intent
    // The named library is already enforced by scope. Codes in that name
    // need not reappear in each document, but any other code still must.
    const identifiers = namedBase
      ? intent.identifiers.filter(id => !containsStrictIdentifier(namedBase.name, id))
      : intent.identifiers
    // A short deictic query inherits the prior topic only for same-topic
    // throttling; self-contained current messages never carry old topics.
    const sameTopic = prevKeywords.length > 0 && topicSignal.some(keyword => prevKeywords.includes(keyword))
    if (signal?.aborted) return undefined

    const background = (rendered: { text: string; deliveredKeys: string[] }, hits: SearchHit[]): AutoRetrieveBackground => {
      let committed = false
      const sources = new VisibleSources()
      if (knowledge.getConfig().autoRetrieveCitation !== false) {
        sources.delivered(hits, rendered.deliveredKeys, rendered.text)
        sources.align(rendered.text)
      }
      return {
        message: {
          role: 'user',
          content: [{ type: 'text', text: rendered.text }],
          source: { kind: 'dsh-knowledge', ...(sources.items.length ? { knowledgeSources: sources.items } : {}) },
          id: crypto.randomUUID(),
        },
        commit() {
          if (committed) return
          committed = true
          // A late delivery still contributes its visible evidence, but must
          // not reset the throttle for the newest delivered topic.
          if (order > history.lastCommitted) {
            history.lastCommitted = order
            history.lastInjection = Date.now()
            history.keywords = topicSignal
          }
          const nextInjected = history.chunks
          for (const key of rendered.deliveredKeys) nextInjected.add(key)
          while (nextInjected.size > AUTO_RETRIEVE_MAX_MEMORY) {
            const oldest = nextInjected.values().next().value as string | undefined
            if (oldest === undefined) break
            nextInjected.delete(oldest)
          }
        },
      }
    }

    const verify = knowledge.evidenceVerifierFor?.(baseIds)
    // Share one budget across model readiness, retrieval and any rerank.
    // No pre-step may activate a cold model or use a remote embedding.
    const deadlineAt = Date.now() + AUTO_RETRIEVE_RERANK_TIMEOUT_MS
    const budgetSignal = AbortSignal.timeout(AUTO_RETRIEVE_RERANK_TIMEOUT_MS)
    const executionSignal = signal !== undefined ? AbortSignal.any([signal, budgetSignal]) : budgetSignal
    if (quote) {
      // The selection is untrusted data. Never send it to a reranker or
      // widen the lookup to a different base on a stale or ambiguous match.
      const evidence = await awaitWithSignal(
        knowledge.readerEvidence(baseIds, quote.title, quote.selected, text, executionSignal, deadlineAt), executionSignal)
      if (!evidence || executionSignal.aborted || retrievalHistories.get(knowledge)?.get(agent.id) !== history) return
      const fresh = evidence.filter(hit => !history.chunks.has(hit.chunkId) && !history.chunks.has(readerKey(hit)))
      if (!fresh.length) return
      const cap = Math.min(AUTO_RETRIEVE_TOP_K, knowledge.getConfigFor(fresh[0].baseId).autoRetrieveWeight)
      const hits = fresh.slice(0, throttled && sameTopic ? Math.min(1, cap) : cap)
      const rendered = measureDisplay(configuredCounter(), () =>
        renderReaderEvidence(hits, text, quote.selected, knowledge.getConfig().autoRetrieveCitation !== false))
      return rendered && background(rendered, hits)
    }
    const searchRequest = {
      query: currentQuery,
      ...(queryPlan.enhanced !== undefined ? { queries: [queryPlan.enhanced] } : {}),
      topK: verify ? 16 : AUTO_RETRIEVE_CANDIDATE_POOL,
      ...(verify ? { multiHop: true } : {}),
      mode: 'lexical' as const,
      ...(namedBase ? { baseId: namedBase.id } : { baseIds }),
    }
    const searchStartedAt = Date.now()
    let searchResult: SearchResult
    const plan = localSearchPlan(knowledge, baseIds)
    const currentPlan = () => !executionSignal.aborted && retrievalHistories.get(knowledge)?.get(agent.id) === history
      && plan?.current()
    let warmLocalModel: string | undefined
    try {
      if (plan) {
        const status = await awaitWithSignal(knowledge.getLocalModelStatus(plan.model), executionSignal).catch(() => undefined)
        if (!currentPlan()) return undefined
        if (status?.status === 'ready' && status.runtimeState === 'loaded' && status.model === plan.model) {
          warmLocalModel = plan.model
        }
      }
      const options = { rerank: 'skip' as const, signal: executionSignal, deadlineAt, ...(warmLocalModel || verify ? { invocation: true } : {}) }
      const lexical = () => awaitWithSignal(knowledge.search(searchRequest, options), executionSignal)
      if (warmLocalModel) {
        try {
          searchResult = await awaitWithSignal(knowledge.search({ ...searchRequest, mode: 'hybrid' },
            { ...options, warmLocalModel }), executionSignal)
        } catch {
          // The worker can be evicted between the status probe and dispatch.
          // Retry only the original authorized lexical request, never a load.
          if (!currentPlan() || Date.now() >= deadlineAt) return undefined
          searchResult = await lexical()
        }
        if (!currentPlan()) return undefined
      } else {
        searchResult = await lexical()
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

    const hasVectors = searchResult.mode === 'hybrid' || searchResult.mode === 'vector'
      || searchResult.scoreKind === 'vector_similarity' || searchResult.retrieval?.vector?.succeeded === true
      || searchResult.hits.some(hit => hit.vectorScore !== undefined)
    if (hasVectors && (!warmLocalModel || searchResult.retrieval?.requestedMode !== 'hybrid'
      || searchResult.retrieval.effectiveMode !== searchResult.mode)) return undefined
    if (warmLocalModel && (searchResult.reranked || searchResult.scoreKind === 'rerank')) return undefined
    // Remove previously delivered evidence before relevance gates, rerank, and
    // seat allocation. An old top hit can no longer consume the winner slot or
    // prevent a genuinely fresh lower-ranked delta from being injected.
    const injected = new VisibleEvidence(history.chunks)
    if (verify) {
      const current = () => !signal?.aborted && retrievalHistories.get(knowledge)?.get(agent.id) === history
        && (!plan || plan.current())
      const passages = await verify(text, searchResult.hits, current, signal)
      if (!passages?.length || !current() || passages.length > (throttled && sameTopic ? 1 : AUTO_RETRIEVE_TOP_K)) return
      const counts = new Map<string, number>()
      let fresh = false
      for (const { hit, ranges } of passages) {
        if (ranges.some(([start, end]) => !injected.contains(hit.chunkId, start, end))) fresh = true
        const count = (counts.get(hit.baseId) ?? 0) + 1
        if (count > knowledge.getConfigFor(hit.baseId).autoRetrieveWeight) return
        counts.set(hit.baseId, count)
      }
      if (!fresh) return
      const verified = renderVerifiedBackground(passages, id => bases.find(b => b.id === id)?.name ?? id,
        knowledge.getConfig().autoRetrieveCitation !== false, identifiers)
      if (!verified) return
      return { ...background(verified, passages.map(p => p.hit)), answerCheck: createAnswerCheck(text, passages, verified.sections, verified.origins) }
    }
    const relevanceQuery = queryPlan.enhanced ?? currentQuery
    const quantities = quantityChecks(text)
    const supportsDetail = evidenceConstraint(text, quantities)
    const compatible = qualifierConstraint(text, currentQuery)
    const value = requestedValue(text)
    const supportsQuestion = (visible: string, title: string, body?: string) =>
      (!value || value(body ?? '')) && compatible(visible) && supportsDetail(visible, title)
    const comparison = comparesIdentifiers(text, identifiers)
    const sharesTopic = keywordConstraint(relevanceQuery, namedBase?.name, comparison ? identifiers : undefined)
    const coverage = comparison
      ? { required: true, checks: identifiers.map(id => (excerpt: string) => containsStrictIdentifier(excerpt, id)) }
      : quantities.length > 1 ? { required: false, checks: quantities } : comparisonCoverage(text)
    const basesById = new Map(bases.map(base => [base.id, base]))
    const nameOf = (id: string): string => basesById.get(id)?.name ?? id
    const preview = (hit: SearchHit, score = hit.score): AutoRetrieveCandidate => ({
      hit, score, ...renderAutoRetrieveHit(hit, nameOf(hit.baseId), relevanceQuery),
    })
    const relevant = ({ hit, matchText, bodyText }: AutoRetrieveCandidate) =>
      sharesTopic(matchText) && supportsQuestion(matchText, hit.documentTitle, bodyText) && (comparison
        ? identifiers.some(identifier => containsStrictIdentifier(matchText, identifier))
        : identifiers.every(identifier => containsStrictIdentifier(matchText, identifier)))
    const hits = searchResult.hits.filter(hit => basesById.has(hit.baseId))
    const delivered = hits.filter(hit => injected.contains(hit.chunkId, 0, hit.text.length))
    if (hits.length === 0) return undefined
    const scored = measureDisplay(configuredCounter(), () => hits
      .filter(hit => !delivered.some(old => old === hit || repeatedPassage(old, hit)))
      .map(hit => preview(history.chunks.size ? trimCoveredNeighbours(hit, injected) : hit))
      .filter(candidate => !injected.covers(candidate) && relevant(candidate)))
    if (scored.length === 0) return undefined
    const localGate = warmLocalModel && (hasVectors || searchResult.scoreKind === 'rrf')
      ? localEvidenceGate(knowledge, searchResult, scored, { query: currentQuery, text, identifiers, comparison, relevant })
      : undefined
    if (!localGate) scored.sort((a, b) => b.score - a.score)
    // Do not send an incomplete comparison to a remote provider.
    if (coverage?.required && !coverage.checks.every(check => scored.some(candidate => check(candidate.matchText)))) return undefined
    const participating = [...new Set(scored.map(candidate => candidate.hit.baseId))].map(id => ({ id }))
    // The user can disable invocation, change scope or opt out while retrieval
    // is in flight. Check before sending evidence off-device and again before
    // delivery. Disposing the agent also invalidates its pending request.
    function stillEnabled(): boolean {
      if (signal?.aborted || retrievalHistories.get(knowledge)?.get(agent.id) !== history
        || !knowledge.isEnabled() || !knowledge.getConfig().autoRetrieve) return false
      const current = new Set(knowledge.resolveInvocationScope().enabled.map(base => base.id))
      return participating.every(({ id }) => {
        if (!current.has(id)) return false
        const config = knowledge.getConfigFor(id)
        return config.autoRetrieve && config.autoRetrieveWeight > 0
      })
    }
    const commonReranker = () => namedBase !== undefined
      ? rerankSettingsForBase(knowledge, namedBase.id)
      : knowledge.rerankSettings(participating)
    // A local hybrid request never sends its candidates to a remote service,
    // even if the vector lane failed or returned no hits.
    const rerank = warmLocalModel ? undefined : commonReranker()
    let ranked = scored
    let scoreKind: EvidenceGate = localGate ?? 'lexical'
    const remote = rerank !== undefined && !rerank.model.startsWith('local:') && scored.length > 1
    const localModel = 'local:Xenova/bge-reranker-base'
    const permitsLocalScoring = () => knowledge.getConfig().rerankModel?.trim() === localModel
      && participating.every(({ id }) => knowledge.getConfigFor(id).rerankModel?.trim() === localModel)
    if (localGate && hasVectors && typeof knowledge.scoreAutoEvidence === 'function' && permitsLocalScoring()) {
      const eligible = scored.filter(localGate)
      if (!eligible.length || !stillEnabled() || !currentPlan()) return undefined
      const question = fitHeadTailToTokens(relevanceQuery, 128)
      const tokens = Math.max(1, Math.min(352, 480 - estimateContextTokens(question)))
      const scores = await awaitWithSignal(knowledge.scoreAutoEvidence(question, eligible.map(candidate => ({
        hit: candidate.hit, text: clipAroundQuery(candidate.matchText, relevanceQuery, tokens),
      })), deadlineAt, executionSignal), executionSignal)
      if (scores === null || !stillEnabled() || !currentPlan() || !permitsLocalScoring()) return undefined
      if (scores && scores.length === eligible.length && scores.every(n => Number.isFinite(n) && n >= 0 && n <= 1)) {
        ranked = eligible.map((candidate, i) => ({ ...candidate, score: scores[i] })).sort((a, b) => b.score - a.score)
        scoreKind = 'rerank'
      }
    }
    if (remote) {
      try {
        const { rerankCandidates } = await import('../knowledge/rerank.js')
        if (!stillEnabled()) return undefined
        const current = commonReranker()
        if (current?.model !== rerank.model || current.baseUrl !== rerank.baseUrl || current.apiKey !== rerank.apiKey) return undefined
        const remainingMs = Math.ceil(deadlineAt - Date.now())
        if (remainingMs <= 0) throw new DOMException('auto-retrieve rerank deadline expired', 'TimeoutError')
        const rerankQuery = fitHeadTailToTokens(relevanceQuery, 128)
        const evidenceBudget = Math.max(1, Math.min(352, 480 - estimateContextTokens(rerankQuery)))
        // Share a score only for byte-identical input in this request, after
        // checking every participating base. Keep distinct citation targets.
        const inputs = new Map<string, string>()
        const ids = scored.map(candidate => {
          const text = clipAroundQuery(candidate.matchText, relevanceQuery, evidenceBudget)
          const id = inputs.get(text) ?? candidate.hit.chunkId
          inputs.set(text, id)
          return id
        })
        const scores = await awaitWithSignal(rerankCandidates(
          rerank.baseUrl, rerank.model, rerank.apiKey, rerankQuery,
          [...inputs].map(([text, id]) => ({ id, text })),
          {
            topN: AUTO_RETRIEVE_CANDIDATE_POOL,
            timeoutMs: remainingMs,
            deadlineAt,
            retries: 0,
            signal: executionSignal,
          },
        ), executionSignal)
        if (signal?.aborted) return undefined
        if (budgetSignal.aborted) throw abortReason(budgetSignal)
        const reranked = scored.flatMap((candidate, index) => {
          const score = scores.get(ids[index])
          return score === undefined ? [] : [{ ...candidate, score }]
        }).sort((a, b) => b.score - a.score)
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
    if (!stillEnabled()) return undefined
    const chosen = selectAutoRetrieveEvidence(
      ranked, scoreKind, throttled && sameTopic ? 1 : AUTO_RETRIEVE_TOP_K,
      id => basesById.has(id) ? knowledge.getConfigFor(id).autoRetrieveWeight : 0,
      coverage,
    )
    if (chosen.length === 0 || signal?.aborted) return undefined

    // A remote round trip can outlive a document. A bounded page lookup is
    // needed only for the up-to-three winners, never for every candidate.
    const current = remote && typeof knowledge.listChunks === 'function'
      ? chosen.filter(({ hit }) => knowledge.listChunks(hit.docId, 1, hit.index, false)[0]?.id === hit.chunkId)
      : chosen
    const compact = compactAutoWindows(current, preview,
      candidate => relevant(candidate) && (!localGate || localGate(candidate)), coverage)
    // A referenced target need not repeat the original subject. Only fill
    // a free local seat when its premise is visible, never send an otherwise
    // ineligible passage to a reranker or bypass a provider's ranking.
    let companion: AutoRetrieveCandidate | undefined
    if (!remote && scoreKind !== 'rerank' && !identifiers.length && compact.length === 1 && !(throttled && sameTopic)) {
      const first = compact[0]
      const target = linkedEvidence(text, first.hit, first.anchorText ?? '', hits)
      const score = localGate
        ? searchResult.retrieval?.lexical.succeeded ? target?.lexicalScore : undefined
        : target?.score
      if (target && score !== undefined && Number.isFinite(score) && score >= LEXICAL_MIN_SCORE
        && knowledge.getConfigFor(target.baseId).autoRetrieveWeight >= 2) {
        const next = preview(trimCoveredNeighbours(target, injected))
        if (next.anchorText && !injected.covers(next) && sharesTopic(next.matchText) && compatible(next.matchText)
          && supportsDetail(next.matchText, target.documentTitle, true)
          && linkedEvidence(text, first.hit, first.anchorText ?? '', [{ ...target, text: next.anchorText, contextWindow: undefined }])) {
          companion = next
        }
      }
    }
    const final = companion ? [...compact, companion] : compact
    const rendered = measureDisplay(configuredCounter(), () => renderAutoRetrieveBackground(final, nameOf, relevanceQuery, identifiers,
      knowledge.getConfig().autoRetrieveCitation !== false, (match, title, body) =>
        supportsQuestion(match, title, body) || (companion?.matchText === match && companion.hit.documentTitle === title), comparison))
    if (rendered === undefined || signal?.aborted) return undefined

    return background(rendered, final.map(candidate => candidate.hit))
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
  if (background !== undefined) {
    agent.inject(background.message)
    background.commit()
  }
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
