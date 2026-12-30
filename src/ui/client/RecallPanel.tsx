import { type JSX, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { serializeContextWindow } from '../../knowledge/context.js'
import type { KnowledgeApi, SearchHit, SearchMode, SearchResult } from './api.js'
import { IconBook, IconCheck, IconSearch } from './icons.js'
import type { KnowledgeKey, Translate } from './locales.js'
import { listenForEscape } from './panel-escape.js'
import { SourceReferences } from './processing-evidence.js'
import { C, style } from './theme.js'

export interface RecallDraft {
  query: string
  groupByDocument: boolean
  semantic?: boolean
  requireEvidence?: boolean
  multiHop?: boolean
  exactVector?: boolean
  history: readonly string[]
}

export const emptyRecallDraft: RecallDraft = { query: '', groupByDocument: false, history: [] }

// Keep only the draft in the parent while the drawer is closed. Results are
// snapshots of one request and must be invalidated on edits or dismissal.
export function RecallPanel(props: {
  api: KnowledgeApi
  baseId: string
  draft: RecallDraft
  indexed?: boolean
  onChange: React.Dispatch<React.SetStateAction<RecallDraft>>
  t: Translate
}): JSX.Element {
  const { api, baseId, draft, onChange, t } = props
  const [historyOpen, setHistoryOpen] = useState(false)
  const [busy, setBusy] = useState(false)
  const [result, setResult] = useState<SearchResult | null>(null)
  const [error, setError] = useState<string | null>(null)
  const request = useRef<AbortController | null>(null)
  const historyRef = useRef<HTMLDivElement>(null)
  const hasHistory = draft.history.length > 0
  const canSearch = draft.query.trim().length > 0 && !busy
  useEffect(() => listenForEscape(historyRef.current, () => setHistoryOpen(false)), [hasHistory, historyOpen])
  useLayoutEffect(() => () => {
    request.current?.abort()
    request.current = null
  }, [])

  function update(fields: Partial<RecallDraft>): void {
    request.current?.abort()
    request.current = null
    setHistoryOpen(false)
    setBusy(false)
    setResult(null)
    setError(null)
    onChange(prev => ({ ...prev, ...fields }))
  }

  async function search(text: string): Promise<void> {
    const query = text.trim()
    if (!query) return
    update({ query })
    const controller = new AbortController()
    request.current = controller
    setBusy(true)
    try {
      const response = await api.search({
        query, baseId, ...(draft.groupByDocument ? { groupByDocument: true } : {}),
        ...(draft.semantic ? { adaptive: true, mode: 'hybrid' as const } : {}),
        ...(draft.requireEvidence ? { requireEvidence: true } : {}),
        ...(draft.multiHop ? { multiHop: true } : {}),
        ...(props.indexed && draft.exactVector ? { exactVector: true } : {}),
      }, controller.signal)
      // Some hosts can finish a request even after the fetch was cancelled.
      if (controller.signal.aborted) return
      setResult(response)
      onChange(prev => ({ ...prev, history: [query, ...prev.history.filter(q => q !== query)].slice(0, 20) }))
    } catch (reason) {
      if (!controller.signal.aborted) setError(reason instanceof Error ? reason.message : String(reason))
    } finally {
      if (request.current === controller) {
        request.current = null
        setBusy(false)
      }
    }
  }

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 12, minHeight: 0, height: '100%' }}>
      <div style={{ display: 'flex', gap: 8, alignItems: 'center', position: 'relative' }}
        onBlur={e => { if (!e.currentTarget.contains(e.relatedTarget)) setHistoryOpen(false) }}>
        <div style={{ flex: 1, minWidth: 0, display: 'flex', alignItems: 'center', gap: 6, border: `1px solid ${C.border}`, borderRadius: 8, padding: '6px 10px', background: C.surface }}>
          <IconSearch size={14} color={C.muted} />
          <input
            autoFocus
            style={{ flex: 1, border: 'none', background: 'transparent', outline: 'none', fontSize: 13, color: C.text, minWidth: 0 }}
            placeholder={t('searchPlaceholder')}
            aria-label={t('searchPlaceholder')}
            value={draft.query}
            onChange={e => update({ query: e.target.value })}
            onKeyDown={e => {
              if (e.key === 'Enter' && !e.nativeEvent.isComposing && e.keyCode !== 229 && canSearch) void search(draft.query)
            }}
          />
          {hasHistory && (
            <button style={{ ...style.iconOnlyButton, width: 22, height: 22 }} aria-expanded={historyOpen}
              onClick={() => setHistoryOpen(v => !v)} aria-label={t('recallHistory')}>🕘</button>
          )}
        </div>
        <button className="kb-primary" style={style.primary} disabled={!canSearch} onClick={() => void search(draft.query)}>{t('searchButton')}</button>
        {hasHistory && historyOpen && (
          <div ref={historyRef} data-kb-popup="" style={{ position: 'absolute', top: 'calc(100% + 4px)', left: 0, right: 0, zIndex: 40, maxHeight: 220, overflowY: 'auto', background: C.overlay, border: `1px solid ${C.border}`, borderRadius: 10, boxShadow: '0 10px 32px rgba(0,0,0,0.18)', padding: 4 }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', padding: '2px 8px' }}>
              <span style={{ fontSize: 11, color: C.muted }}>{t('recallHistory')}</span>
              <button style={{ ...style.ghostButton, color: C.danger, fontSize: 11 }} onClick={() => {
                setHistoryOpen(false)
                onChange(prev => ({ ...prev, history: [] }))
              }}>{t('recallHistoryClear')}</button>
            </div>
            {draft.history.map(query => (
              <div key={query} className="kb-row" style={{ display: 'flex', alignItems: 'center', gap: 6, borderRadius: 7 }}>
                <button style={{ ...style.ghostButton, display: 'block', textAlign: 'left', flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}
                  onClick={() => void search(query)}>{query}</button>
                <button style={style.iconOnlyButton} aria-label={t('recallHistoryRemove')}
                  onClick={() => onChange(prev => ({ ...prev, history: prev.history.filter(q => q !== query) }))}>✕</button>
              </div>
            ))}
          </div>
        )}
      </div>
      <label style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 6, cursor: 'pointer', fontSize: 12 }}>
        <input type="checkbox" style={{ accentColor: C.accent, margin: 0 }} aria-label={t('recallGroupByDocument')}
          checked={draft.groupByDocument} onChange={e => update({ groupByDocument: e.target.checked })} />
        {t('recallGroupByDocument')}
        <span style={{ color: C.muted }}>{t('recallGroupByDocumentHint')}</span>
      </label>
      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 12 }}>
        {(['semantic', 'multiHop', 'requireEvidence'] as const).map(key => (
          <label key={key} style={{ display: 'flex', alignItems: 'center', gap: 6, cursor: 'pointer', fontSize: 12 }}>
            <input type="checkbox" style={{ accentColor: C.accent, margin: 0 }} checked={!!draft[key]}
              onChange={e => update({ [key]: e.target.checked })} />
            {t(key === 'semantic' ? 'recallSemantic' : key === 'multiHop' ? 'recallMultiHop' : 'recallRequireEvidence')}
          </label>
        ))}
      </div>
      {props.indexed && <label style={{ display: 'flex', alignItems: 'center', gap: 6, cursor: 'pointer', fontSize: 12 }}>
        <input type="checkbox" style={{ accentColor: C.accent, margin: 0 }} checked={!!draft.exactVector}
          onChange={event => update({ exactVector: event.target.checked })} />
        {t('vectorForceExact')}
      </label>}
      {busy ? (
        <div role="status" style={style.empty}><span className="kb-spinner" style={style.spinner} /> {t('recallSearching')}</div>
      ) : error !== null ? (
        <div role="alert" style={{ ...style.warningHint, overflowWrap: 'anywhere' }}>{error}</div>
      ) : result === null ? (
        <div style={style.empty}>
          <div style={{ fontSize: 14, fontWeight: 600, color: C.text, marginBottom: 6 }}>{t('recallEmptyTitle')}</div>
          <div style={{ fontSize: 12 }}>{t('recallEmptyDesc')}</div>
        </div>
      ) : (
        <div style={{ flex: 1, minHeight: 0, overflowY: 'auto' }} className="kb-scroll">
          <RecallSummary result={result} t={t} />
          {result.evidenceStatus === 'insufficient' && <div role="status" style={style.warningHint}>{t('recallInsufficient')}</div>}
          {result.evidenceStatus === 'unavailable' && <div role="alert" style={style.warningHint}>{t('recallEvidenceUnavailable')}</div>}
          {result.hits.map((hit, index) => (
            <RecallResultCard key={hit.chunkId} hit={hit} index={index} kind={hit.hop?.scoreKind ?? result.scoreKind} t={t} />
          ))}
        </div>
      )}
    </div>
  )
}

const modeLabel: Record<SearchMode, KnowledgeKey> = {
  auto: 'modeAuto', lexical: 'modeLexical', vector: 'modeVector', hybrid: 'modeHybrid',
}

function scoreLabel(kind: SearchResult['scoreKind'], t: Translate): string {
  if (kind === 'rrf') return 'RRF'
  if (kind === 'adaptive_fusion') return t('recallAdaptiveFusion')
  if (kind === 'graph_fusion') return t('recallGraphFusion')
  if (kind === 'vector_similarity') return t('recallSimilarity')
  if (kind === 'rerank') return t('reranked')
  return t('recallRelevance')
}

function formatScore(score: number, kind: SearchResult['scoreKind']): string {
  return score.toFixed(kind === 'rrf' || kind === 'adaptive_fusion' || kind === 'graph_fusion' ? 4 : 3)
}

function RecallSummary({ result, t }: { result: SearchResult; t: Translate }): JSX.Element {
  const { retrieval, rerank, hits } = result
  const mode = retrieval?.effectiveMode ?? result.mode
  const warnings: string[] = []
  if (retrieval) {
    for (const type of ['lexical', 'vector'] as const) {
      const lane = retrieval[type]
      if (lane.errorCode || (lane.attempted && !lane.succeeded)) {
        warnings.push([t(modeLabel[type]), t('recallUnavailable'), lane.errorCode].filter(Boolean).join(' · '))
      }
    }
    if ((retrieval.vector.succeeded || retrieval.lexical.succeeded)
        && retrieval.requestedMode !== 'auto' && retrieval.requestedMode !== mode) {
      warnings.push(t('recallFallback').replace('{requested}', t(modeLabel[retrieval.requestedMode])).replace('{actual}', t(modeLabel[mode])))
    }
  }
  if (rerank?.status === 'degraded') warnings.push(rerank.error?.message || t('recallRerankFailed'))
  const failed = retrieval && !retrieval.vector.succeeded && !retrieval.lexical.succeeded && warnings.length > 0
  return <>
    {warnings.length > 0 && <div role="alert" style={{ ...style.warningHint, color: C.text, marginBottom: 10, overflowWrap: 'anywhere' }}>
      {warnings.map(message => <div key={message}>{message}</div>)}
    </div>}
    <div role="status" style={{ display: 'flex', flexWrap: 'wrap', gap: 10, fontSize: 12, color: C.muted, paddingBottom: 8, borderBottom: `1px solid ${C.border}`, marginBottom: 8 }}>
      {!failed && mode && <span>{t(modeLabel[mode])}</span>}
      {retrieval?.vector.vectorMode && <span>{t(retrieval.vector.vectorMode === 'int8' ? 'vectorInt8'
        : retrieval.vector.vectorMode === 'exact' ? 'vectorExact' : 'vectorMixed')}</span>}
      {retrieval?.vector.rescored !== undefined &&
        <span>{t('vectorRescored').replace('{count}', String(retrieval.vector.rescored))}</span>}
      <span>{hits.length} {t('recallResultsSuffix')}</span>
      <span>{result.elapsedMs} ms</span>
      {rerank?.status === 'applied' && <span>{t('reranked')} · {rerank.elapsedMs ?? 0} ms</span>}
      {hits.some(hit => !hit.hop) && <span>{t('recallTopScore')} {formatScore(Math.max(...hits.filter(hit => !hit.hop).map(hit => hit.score)), result.scoreKind)}</span>}
    </div>
    {hits.length === 0 && !failed && <div style={style.empty}>
      <strong style={{ color: C.text }}>{t('recallNoMatches')}</strong>
      <div style={{ marginTop: 6 }}>{t('recallNoMatchesHint')}</div>
    </div>}
  </>
}

function RecallResultCard(props: { hit: SearchHit; index: number; t: Translate; kind: SearchResult['scoreKind'] }): JSX.Element {
  const { hit, index, t } = props
  const [expanded, setExpanded] = useState(false)
  const [copyState, setCopyState] = useState<'idle' | 'copied' | 'failed'>('idle')
  useEffect(() => {
    if (copyState !== 'copied') return
    const timer = window.setTimeout(() => setCopyState('idle'), 2000)
    return () => window.clearTimeout(timer)
  }, [copyState])
  // Keep the collapsed scan view and copied citation anchored to the
  // canonical hit. Only the explicit detail view expands into the exact
  // before → anchor → after evidence sequence used by the service.
  const displayText = expanded && hit.contextWindow !== undefined
    ? serializeContextWindow(hit.contextWindow)
    : hit.text
  const copy = async (): Promise<void> => {
    try {
      // Copy a full Markdown citation (quote + source) so the excerpt can be
      // pasted into the conversation with its traceable source line.
      await navigator.clipboard.writeText(citationMarkdown(hit, t))
      setCopyState('copied')
    } catch {
      setCopyState('failed')
    }
  }
  return (
    <div style={{ border: `1px solid ${C.border}`, borderRadius: 8, background: C.surface, marginBottom: 8 }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, padding: '6px 10px' }}>
        <span style={{ display: 'inline-flex', alignItems: 'center', justifyContent: 'center', width: 20, height: 20, borderRadius: 6, background: C.surface2, color: C.muted, fontSize: 12, flexShrink: 0 }}>{index + 1}</span>
        <span style={{ display: 'flex', alignItems: 'center', gap: 4, flex: 1, minWidth: 0 }}>
          <IconBook size={13} color={C.muted} />
          <span style={{ fontSize: 12, color: C.muted, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{hit.documentTitle}</span>
          <span style={{ fontSize: 12, color: C.muted, flexShrink: 0 }}>#{hit.index + 1}</span>
        </span>
        <span style={{ fontSize: 12, color: C.muted, textAlign: 'right', flexShrink: 0, fontVariantNumeric: 'tabular-nums' }}>
          {hit.hop && t('recallLinked') + ' · '}{scoreLabel(props.kind, t)} {formatScore(hit.score, props.kind)}
        </span>
        <button style={{ ...style.iconOnlyButton, width: 20, height: 20 }} aria-label={t('recallCopy')} onClick={() => void copy()}>
          {copyState === 'copied' ? <IconCheck size={12} color={C.success} /> : '⧉'}
        </button>
        <button style={{ ...style.iconOnlyButton, width: 20, height: 20 }} aria-label={t(expanded ? 'recallCollapse' : 'recallExpand')} onClick={() => setExpanded(v => !v)}>
          {expanded ? '▴' : '▾'}
        </button>
      </div>
      <div style={{ padding: '0 10px 10px' }}>
        {copyState === 'failed' && <div role="alert" style={style.warningHint}>{t('recallCopyFailed')}</div>}
        <p style={{
          margin: 0, fontSize: 13, color: C.muted, lineHeight: 1.6, whiteSpace: 'pre-wrap', wordBreak: 'break-word',
          ...(expanded ? {} : { display: '-webkit-box', WebkitLineClamp: 2, WebkitBoxOrient: 'vertical', overflow: 'hidden' }),
        }}>{displayText}</p>
        <SourceReferences documentId={hit.docId} spans={hit.sourceSpans} t={t} />
      </div>
    </div>
  )
}

function citationMarkdown(hit: SearchHit, t: Translate): string {
  const quote = hit.text.split(/\r\n?|\n/).map(line => `> ${line}`).join('\n')
  const source = [hit.documentTitle, hit.heading].filter(Boolean).join(' / ').replace(/[\r\n]+/g, ' ')
  const pages = [...new Set(hit.sourceSpans?.map(span => span.pageIndex).filter(i => i !== undefined))]
  const location = [`#${hit.index + 1}`, ...pages.map(i => t('sourcePage').replace('{page}', String(i + 1)))].join(' · ')
  return `${quote}\n>\n> — ${source} · ${location}${t('citationSource').replace('{id}', hit.baseId)}`
}
