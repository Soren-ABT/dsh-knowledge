import { type JSX, memo } from 'react'
import type { DocumentSummary } from './api.js'
import type { LiveProgress } from './use-document-snapshot.js'
import { formatRelativeTime, formatSize } from './theme.js'
import { processingStageLabel } from './processing-evidence.js'
import { IconCheck, IconDoc, IconFolder, IconGlobe, IconLink, fileVisual } from './icons.js'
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
  const detail = (message: string): string => doc.embeddingError ? `${message}: ${doc.embeddingError}` : message
  switch (doc.errorCode) {
    case 'interrupted':
      return t('errorInterrupted')
    case 'dimension_mismatch':
      return detail(t('errorDimensionMismatch'))
    case 'parse_failed':
      return detail(t('errorParseFailed'))
    case 'embedding_provider':
      return detail(t('errorEmbeddingProvider'))
    default:
      return detail(t('embeddingFailed'))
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
      <span className="kb-doc-status" data-state="working" title={label}>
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
      <span className="kb-doc-status" data-state="failed" tabIndex={0} role="img" aria-label={reason} title={reason}>
        {label}
      </span>
    )
  }
  if (directory || doc.status === 'completed') {
    const partial = doc.processing?.completeness === 'partial'
    return (
      <span title={doc.processing?.warnings.map(warning => warning.message).join('\n')} className="kb-doc-status" data-state={partial ? 'partial' : 'ready'}>
        {partial ? t('processingPartial') : t('ready')}
      </span>
    )
  }
  return isPending(doc, lexicalOnly)
    ? <span className="kb-doc-status" data-state="pending">{t('statusPending')}</span>
    : <span className="kb-doc-status" data-state="lexical" title={t('lexicalOnlyHint')}>{t('lexicalOnly')}</span>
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
    : doc.sourceType === 'url' ? { color: '#10b981', icon: IconLink }
    : fileVisual(doc.fileName ?? 'text.txt')
  const DocIcon = visual.icon === IconGlobe ? IconDoc : visual.icon
  const folder = doc.sourceType === 'directory'
  const chunks = folder ? '' : doc.chunkCount.toLocaleString()
  const size = folder ? '' : formatSize(doc.charCount)
  const meta = folder ? `${(doc.childCount ?? 0).toLocaleString()}${t('docCount')}`
    : `${chunks}${t('chunkCount')} · ${size}`
  const type = docTypeLabel(doc, t)
  const updated = doc.updatedAt === undefined ? '' : formatRelativeTime(doc.updatedAt, t)
  return (
    <div className="kb-row kb-doc" data-checked={checked || undefined}
      onClick={open}
      onContextMenu={event => { event.preventDefault(); setContextMenu({ x: event.clientX, y: event.clientY, doc }) }}
    >
      <Checkbox checked={checked} onChange={next => toggleDoc(doc.id, next)} ariaLabel={doc.title} />
      <button type="button" title={doc.title} aria-label={doc.title} aria-description={meta} data-doc-id={doc.id} className="kb-doc-open">
        <DocIcon size={17} color={visual.color} />
        <span className="kb-doc-title" title={`${doc.title}\n${type} · ${meta}${updated ? ' · ' + updated : ''}`}>{doc.title}</span>
        {folder && <span className="kb-folder-count">{meta}</span>}
      </button>
      <span className="kb-doc-type" title={type}>{type}</span>
      <span className="kb-doc-chunks" title={chunks || undefined}>{chunks}</span>
      <span className="kb-doc-size" title={size ? t('estimatedSizeHint') : undefined}>{size}</span>
      <Status {...props} />
      <span className="kb-doc-time">{updated}</span>
      <button type="button" className="kb-iconbtn kb-more kb-doc-more" aria-expanded={menuOpen}
        aria-label={`${t('rowActions')} · ${doc.title}`} title={t('rowActions')}
        onClick={event => {
          event.stopPropagation()
          const anchor = event.currentTarget
          const box = anchor.getBoundingClientRect()
          setContextMenu(menuOpen ? null : { x: box.right, y: box.bottom, doc, anchor })
        }} />
    </div>
  )
})
