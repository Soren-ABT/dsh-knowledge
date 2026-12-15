import { useEffect, useMemo, useState } from 'react'
import type { CSSProperties } from 'react'
import type { ChunkView, DocumentSummary, KnowledgeApi } from './api.js'
import type { Translate } from './locales.js'
import { accentSoft, C, formatSize, style } from './theme.js'
import { EvidenceInspector, ProcessingSummary, SourceReferences } from './processing-evidence.js'
import { docIconStyle, fileVisual } from './icons.js'
import { readPreviewPdf } from './pdf-preview.js'
import { PAGE_SIZE, PageControls, lastPage } from './PageControls.js'
import {
  chunkPreviewBodyId,
  collapseAllChunks,
  collapsedChunkExpansion,
  expandAllChunks,
  isChunkExpanded,
  toggleChunkExpansion,
} from './chunk-expansion.js'

const PREVIEW_RAW_TEXT_LIMIT = 200_000

type Content =
  | { kind: 'error'; message: string }
  | { kind: 'text'; text: string; truncated: boolean }
  | { kind: 'pdf'; url: string }
  | { kind: 'chunks'; items: ChunkView[] }

export function DocumentDetailPanel(props: {
  doc: DocumentSummary
  api: KnowledgeApi
  t: Translate
  initialMode: 'preview' | 'chunks'
  onBack: () => void
}): JSX.Element {
  const { api, doc, t } = props
  const [mode, setMode] = useState<'preview' | 'chunks' | 'evidence'>(props.initialMode)
  const [pageIndex, setPageIndex] = useState(0)
  const [chunkPage, setChunkPage] = useState(0)
  const [attempt, setAttempt] = useState(0)
  const [result, setResult] = useState<{ key: string; content: Content } | null>(null)
  const showPage = (index: number): void => { setPageIndex(index); setMode('preview') }
  const page = Math.min(chunkPage, lastPage(doc.chunkCount))
  const isPdfPreview = doc.sourceType === 'file' && (doc.fileName ?? '').toLowerCase().endsWith('.pdf')
  const key = JSON.stringify([doc.id, doc.processing?.revision, doc.updatedAt, mode, page, attempt])
  const content = result?.key === key ? result.content : null

  // Exactly one tab owns the request and its data. A delayed response cannot
  // publish in a different document, revision or page, even on an old host.
  useEffect(() => {
    setResult(null)
    if (mode === 'evidence') return
    const controller = new AbortController()
    const { signal } = controller
    let objectUrl: string | undefined
    const load = async (): Promise<Content> => {
      if (mode === 'chunks') {
        const offset = page * PAGE_SIZE
        const items = await api.listChunks(doc.id, PAGE_SIZE, offset, signal)
        if (items.length > PAGE_SIZE || (offset > 0 && (!items.length || items[0].index < offset))) {
          throw new Error(t('chunkPageChanged'))
        }
        return { kind: 'chunks', items }
      }
      if (isPdfPreview) {
        const response = await fetch(`/knowledge/documents/${encodeURIComponent(doc.id)}/raw`, {
          signal: AbortSignal.any([signal, AbortSignal.timeout(30_000)]),
        })
        const pdf = await readPreviewPdf(response, t('pdfTooLarge'), t('pdfFormatUnknown'))
        signal.throwIfAborted()
        objectUrl = URL.createObjectURL(pdf)
        return { kind: 'pdf', url: objectUrl }
      }
      const detail = await api.getDocument(doc.id, { rawTextLimit: PREVIEW_RAW_TEXT_LIMIT }, signal)
      return { kind: 'text', text: detail.rawText ?? '', truncated: detail.rawTextTruncated === true }
    }
    void load().then(value => {
      if (!signal.aborted) setResult({ key, content: value })
    }).catch((reason: unknown) => {
      if (!signal.aborted) setResult({ key, content: { kind: 'error', message: reason instanceof Error ? reason.message : String(reason) } })
    })
    return () => {
      controller.abort()
      if (objectUrl) URL.revokeObjectURL(objectUrl)
    }
  }, [api, doc.id, isPdfPreview, key, mode, page, t])

  const visual = doc.sourceType === 'url'
    ? { color: '#10b981', icon: fileVisual('page').icon }
    : fileVisual(doc.fileName ?? 'text.txt')
  const DocIcon = visual.icon

  const tabStyle = (active: boolean): CSSProperties => ({
    border: 'none',
    background: active ? accentSoft : 'transparent',
    color: active ? C.accent : C.muted,
    cursor: 'pointer',
    fontSize: 12,
    fontWeight: 600,
    padding: '4px 10px',
    borderRadius: 6,
  })
  return (
    <div style={style.card}>
      <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 8, marginBottom: 10 }}>
        <button className="kb-row" style={style.button} onClick={props.onBack}>← {t('back')}</button>
        <span style={docIconStyle(visual.color)}><DocIcon size={16} color={visual.color} /></span>
        <span title={doc.title} style={{ flex: '1 1 160px', minWidth: 0, display: 'flex', flexDirection: 'column' }}>
          <span style={{ ...style.docTitle, display: 'block', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
            {doc.title}
          </span>
          <span style={style.docMeta}>{doc.chunkCount}{t('chunkCount')} · {formatSize(doc.charCount)}</span>
        </span>
        <span style={{ display: 'flex', gap: 2, background: C.surface2, borderRadius: 8, padding: 2, flexWrap: 'wrap' }}>
          <button className="kb-row" aria-pressed={mode === 'preview'} style={tabStyle(mode === 'preview')} onClick={() => setMode('preview')}>{t('preview')}</button>
          <button className="kb-row" aria-pressed={mode === 'chunks'} style={tabStyle(mode === 'chunks')} onClick={() => setMode('chunks')}>{t('chunks')} ({doc.chunkCount})</button>
          {doc.processing ? <button className="kb-row" aria-pressed={mode === 'evidence'} style={tabStyle(mode === 'evidence')} onClick={() => setMode('evidence')}>{t('evidence')}</button> : null}
        </span>
      </div>

      <ProcessingSummary processing={doc.processing} t={t} />
      {mode === 'chunks' && <PageControls t={t} count={doc.chunkCount} page={page} onPage={setChunkPage} />}
      <div key={key} className="kb-scroll" style={{ maxHeight: 'calc(100vh - 250px)', overflowY: 'auto', marginTop: 8 }}>
        {mode === 'evidence' ? (
          <EvidenceInspector api={api} documentId={doc.id} revision={doc.processing?.revision} t={t} onPage={showPage} />
        ) : content === null ? (
          <div role="status" style={style.empty}>{t('processing')}</div>
        ) : content.kind === 'error' ? (
          <div role="alert" style={{ ...style.empty, overflowWrap: 'anywhere' }}>
            <div style={{ color: C.danger, marginBottom: 8 }}>{isPdfPreview && mode === 'preview' ? t('pdfPreviewFailed') + ' · ' : ''}{content.message}</div>
            {isPdfPreview && mode === 'preview' && (
              <a href={`/knowledge/documents/${encodeURIComponent(doc.id)}/raw`} download={doc.fileName}
                style={{ ...style.button, marginRight: 8 }}>{t('pdfDownload')}</a>
            )}
            <button type="button" style={style.button} onClick={() => setAttempt(value => value + 1)}>{t('evidenceRetry')}</button>
          </div>
        ) : content.kind === 'pdf' ? (
          <iframe src={`${content.url}#page=${pageIndex + 1}`} title={doc.title} style={{
            width: '100%', height: 'calc(100vh - 320px)', minHeight: 420,
            border: `1px solid ${C.border}`, borderRadius: 8, background: '#fff',
          }} />
        ) : content.kind === 'text' ? (
          <>
            {content.truncated && <div style={{ ...style.warningHint, marginBottom: 8 }}>
              {t('previewTruncated').replace('{count}', String(PREVIEW_RAW_TEXT_LIMIT))}
            </div>}
            {content.text === '' ? <div style={style.empty}>{t('noDocsHint')}</div> : (
              <pre style={{ whiteSpace: 'pre-wrap', fontSize: 12, margin: 0, color: C.text, lineHeight: 1.6, wordBreak: 'break-word', fontFamily: 'inherit' }}>{content.text}</pre>
            )}
          </>
        ) : (
          <ChunkCards doc={doc} chunks={content.items} t={t} onPage={isPdfPreview ? showPage : undefined} />
        )}
      </div>
    </div>
  )
}

function ChunkCards({ doc, chunks, t, onPage }: {
  doc: DocumentSummary
  chunks: ChunkView[]
  t: Translate
  onPage?: (index: number) => void
}): JSX.Element {
  const [chunkExpansion, setChunkExpansion] = useState(collapsedChunkExpansion)
  const chunkIds = useMemo(() => chunks.map(chunk => chunk.id), [chunks])
  const anyChunkExpanded = chunkExpansion.allExpanded || chunkExpansion.expandedChunkIds.size > 0
  return (
    <>
      {chunks.length > 0 && (
        <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 6, marginBottom: 8 }}>
          <button
            type="button"
            className="kb-row"
            style={{ ...style.button, padding: '4px 8px', fontSize: 11, ...(chunkExpansion.allExpanded ? { opacity: 0.5, cursor: 'default' } : {}) }}
            disabled={chunkExpansion.allExpanded}
            onClick={() => setChunkExpansion(expandAllChunks())}
          >
            {t('chunksExpandAll')}
          </button>
          <button
            type="button"
            className="kb-row"
            style={{ ...style.button, padding: '4px 8px', fontSize: 11, ...(!anyChunkExpanded ? { opacity: 0.5, cursor: 'default' } : {}) }}
            disabled={!anyChunkExpanded}
            onClick={() => setChunkExpansion(collapseAllChunks())}
          >
            {t('chunksCollapseAll')}
          </button>
        </div>
      )}
      {chunks.length === 0 ? (
        <div style={style.empty}>{t('lexicalOnly')}</div>
      ) : (
        chunks.map(chunk => {
          const expanded = isChunkExpanded(chunkExpansion, chunk.id)
          const bodyId = chunkPreviewBodyId(doc.id, chunk.id)
          const toggleLabel = t(expanded ? 'chunkCollapse' : 'chunkExpand')
          return (
            <div key={chunk.id} style={{ border: `1px solid ${C.border}`, borderRadius: 8, marginBottom: 8, background: C.surface }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 8, padding: '6px 10px', borderBottom: `1px solid ${C.border}` }}>
                <span style={{ display: 'inline-flex', alignItems: 'center', justifyContent: 'center', minWidth: 20, height: 20, padding: '0 6px', borderRadius: 5, background: C.accent, color: 'var(--dsw-alias-label-primary-foreground, #fff)', fontSize: 11, fontWeight: 600 }}>{chunk.index + 1}</span>
                <span style={{ flex: 1, minWidth: 0, fontSize: 11, color: C.muted, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                  {chunk.heading !== undefined ? chunk.heading : ''}
                </span>
                <span style={{ fontSize: 11, color: C.muted, flexShrink: 0 }}>{estimateTokens(chunk.text)} tokens</span>
                <button
                  type="button"
                  className="kb-iconbtn"
                  style={{ ...style.iconOnlyButton, width: 22, height: 22, flexShrink: 0 }}
                  aria-label={toggleLabel}
                  title={toggleLabel}
                  aria-expanded={expanded}
                  aria-controls={bodyId}
                  onClick={() => setChunkExpansion(current => toggleChunkExpansion(current, chunkIds, chunk.id))}
                >
                  {expanded ? '▴' : '▾'}
                </button>
              </div>
              <p id={bodyId} style={{
                margin: 0, padding: '8px 10px', fontSize: 13, color: C.muted, lineHeight: 1.6,
                whiteSpace: 'pre-wrap', wordBreak: 'break-word',
                ...(expanded ? {} : { display: '-webkit-box', WebkitLineClamp: 2, WebkitBoxOrient: 'vertical', overflow: 'hidden' }),
              }}>{chunk.text}</p>
              <div style={{ padding: '0 10px 8px' }}><SourceReferences documentId={doc.id} spans={chunk.sourceSpans} t={t} revision={doc.processing?.revision} onPage={onPage} /></div>
            </div>
          )
        })
      )}
    </>
  )
}

/** Rough token estimate matching the host's heuristic (CJK ≈ 1.5 chars, latin ≈ 4). */
function estimateTokens(text: string): number {
  const cjk = (text.match(/[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uac00-\ud7af]/g) ?? []).length
  const latin = text.length - cjk
  return Math.max(1, Math.ceil(cjk / 1.5 + latin / 4))
}
