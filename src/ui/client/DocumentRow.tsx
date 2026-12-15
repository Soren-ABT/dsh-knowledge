import { memo } from 'react'
import type { DocumentSummary } from './api.js'
import type { LiveProgress } from './use-document-snapshot.js'
import { C, formatRelativeTime, formatSize } from './theme.js'
import { processingStageLabel } from './processing-evidence.js'
import { IconCheck, IconFolder, fileVisual } from './icons.js'
import type { Translate } from './locales.js'

export function Checkbox(props: {
  checked: boolean
  indeterminate?: boolean
  onChange: (next: boolean) => void
  ariaLabel?: string
}): JSX.Element {
  return (
    <button
      type="button"
      role="checkbox"
      aria-checked={props.indeterminate === true ? 'mixed' : props.checked}
      aria-label={props.ariaLabel}
      title={props.ariaLabel}
      className="kb-doc-check"
      onClick={(e) => { e.stopPropagation(); props.onChange(!props.checked) }}
    >
      {props.indeterminate === true ? '–' : props.checked ? <IconCheck size={10} /> : null}
    </button>
  )
}

/** Localized failure reason for a failed row (Cherry's code → i18n, fallback free text). */
function failureReasonLabel(doc: DocumentSummary, t: Translate): string {
  switch (doc.errorCode) {
    case 'interrupted':
      return t('errorInterrupted')
    case 'dimension_mismatch':
      return `${t('errorDimensionMismatch')}: ${doc.embeddingError ?? ''}`
    case 'parse_failed':
      return `${t('errorParseFailed')}: ${doc.embeddingError ?? ''}`
    case 'embedding_provider':
      return `${t('errorEmbeddingProvider')}: ${doc.embeddingError ?? ''}`
    default:
      return doc.embeddingError ?? t('embeddingFailed')
  }
}

function docTypeLabel(doc: DocumentSummary, t: Translate): string {
  if (doc.sourceType === 'url') return t('tabUrl')
  if (doc.sourceType === 'text') return t('tabText')
  if (doc.sourceType === 'directory') return t('tabDir')
  const name = doc.fileName ?? ''
  const dot = name.lastIndexOf('.')
  if (dot < 0) return 'FILE'
  return name.slice(dot + 1).toUpperCase()
}

export function isPending(doc: DocumentSummary, lexicalOnly: boolean): boolean {
  return doc.status === 'pending' && !(lexicalOnly && doc.chunkCount > 0)
}

interface RowStatus {
  doc: DocumentSummary
  progress?: LiveProgress
  importing: boolean
  optimistic: boolean
  lexicalOnly: boolean
  t: Translate
}

function Status({ doc, progress, importing, optimistic, lexicalOnly, t }: RowStatus): JSX.Element {
  const directory = doc.sourceType === 'directory'
  const phase = progress?.phase ?? doc.indexingPhase
  const step = progress?.processingProgress ?? doc.processingProgress
  const percent = progress?.progress ?? doc.indexingProgress ?? 0
  if (importing || optimistic || phase !== undefined || doc.status === 'processing') {
    const label = importing ? t('statusImporting')
      : !directory && step ? processingStageLabel(step, t)
      : phase === 'parsing' || (optimistic && !phase) ? t('statusParsing')
      : directory || !phase ? t('statusProcessing') : `${t('statusProcessing')} ${percent}%`
    return (
      <span className="kb-doc-status" style={{ color: C.accent }}>
        <span className="kb-spinner" />
        {label}
      </span>
    )
  }
  if (doc.status === 'failed') {
    const label = doc.errorCode === 'parse_failed' ? t('errorParseFailed') : t('embeddingFailed')
    const counts = doc.embeddingProgress
    const reason = (counts ? `${counts.completed}/${counts.total} ${t('chunks')} · ` : '') + failureReasonLabel(doc, t)
    return (
      <span className="kb-doc-status" style={{ color: C.danger }} tabIndex={0} role="img" aria-label={`${label}: ${reason}`} title={reason}>
        ✕ {label}
      </span>
    )
  }
  if (directory || doc.status === 'completed') {
    const partial = doc.processing?.completeness === 'partial'
    return (
      <span title={doc.processing?.warnings.map(warning => warning.message).join('\n')} className="kb-doc-status" style={{ color: partial ? C.warn : C.success }}>
        <IconCheck size={12} />{partial ? t('processingPartial') : t('ready')}
      </span>
    )
  }
  return isPending(doc, lexicalOnly)
    ? <span className="kb-doc-status" style={{ color: C.muted }}>{t('statusPending')}</span>
    : <span className="kb-doc-status" style={{ color: C.muted }} title={t('lexicalOnlyHint')}>{t('lexicalOnly')}</span>
}

interface RowProps extends RowStatus {
  checked: boolean
  tick: number // refresh relative time once a minute
  toggleDoc: (id: string, next: boolean) => void
  openDocument: (id: string, mode: 'preview' | 'chunks') => void
  drillIntoDirectory: (id: string) => void
  menuOpen: boolean
  setContextMenu: (menu: { x: number; y: number; doc: DocumentSummary; anchor?: HTMLButtonElement } | null) => void
}

export const DocumentRow = memo(function DocumentRow(props: RowProps): JSX.Element {
  const { doc, t, checked, toggleDoc, openDocument, drillIntoDirectory, setContextMenu, menuOpen } = props
  const open = (): void => doc.sourceType === 'directory' ? drillIntoDirectory(doc.id) : openDocument(doc.id, 'preview')
  const visual = doc.sourceType === 'directory' ? { color: '#f5a623', icon: IconFolder }
    : doc.sourceType === 'url' ? { color: '#10b981', icon: fileVisual('page').icon }
    : fileVisual(doc.fileName ?? 'text.txt')
  const DocIcon = visual.icon
  return (
    <div className="kb-row kb-doc"
      onClick={open}
      onContextMenu={event => { event.preventDefault(); setContextMenu({ x: event.clientX, y: event.clientY, doc }) }}
    >
      <Checkbox checked={checked} onChange={next => toggleDoc(doc.id, next)} ariaLabel={doc.title} />
      <button type="button" title={doc.title} className="kb-doc-open">
        <span className="kb-doc-glyph" style={{ color: visual.color }}>
          <DocIcon size={doc.sourceType === 'directory' ? 16 : 15} color={visual.color} />
        </span>
        <span>
          <span className="kb-doc-title">{doc.title}</span>
          <span className="kb-doc-meta">
            {doc.sourceType === 'directory'
              ? `${doc.childCount ?? 0} ${t('docCount')}`
              : `${doc.chunkCount}${t('chunkCount')} · ${formatSize(doc.charCount)}`}
          </span>
        </span>
      </button>
      <span className="kb-doc-type">{docTypeLabel(doc, t)}</span>
      <Status {...props} />
      <span className="kb-doc-time">
        {doc.updatedAt !== undefined ? formatRelativeTime(doc.updatedAt, t) : ''}
      </span>
      <button type="button" className="kb-iconbtn kb-doc-more" aria-expanded={menuOpen}
        aria-label={`${t('rowActions')} · ${doc.title}`} title={t('rowActions')}
        onClick={event => {
          event.stopPropagation()
          const anchor = event.currentTarget
          const box = anchor.getBoundingClientRect()
          setContextMenu(menuOpen ? null : { x: box.right, y: box.bottom, doc, anchor })
        }}>⋯</button>
    </div>
  )
})
