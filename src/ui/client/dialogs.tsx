/**
 * Dialog system for the knowledge panel: modal shell, create/edit-base,
 * confirm, single-prompt (rename), and the Cherry Studio-style add-document
 * dialog with 文本/文件/网页 tabs, multi-file upload and drag-drop.
 * @module dsh-knowledge/client/dialogs
 */

import { useEffect, useRef, useState } from 'react'
import type { JSX, ReactNode } from 'react'
import type { KnowledgeApi, SearchMode } from './api.js'
import { C, style } from './theme.js'
import { IconCheck, IconX } from './icons.js'
import type { Translate } from './locales.js'
import { listenForEscape } from './panel-escape.js'
import { useReadyLocalModels } from './use-local-model-status.js'

// ── toasts ───────────────────────────────────────────────────────────────────

export interface Toast {
  id: number
  kind: 'success' | 'error' | 'info' | 'warning'
  text: string
}

export function Toasts(props: { toasts: readonly Toast[]; onDismiss?: (id: number) => void }): JSX.Element | null {
  if (props.toasts.length === 0) return null
  return (
    <div style={style.toastStack}>
      {props.toasts.map(toast => (
        <div key={toast.id} className="kb-toast" style={style.toast}>
          {toast.kind === 'success'
            ? <IconCheck size={14} color={C.success} />
            : toast.kind === 'error'
              ? <IconX size={14} color={C.danger} />
              : toast.kind === 'warning'
                ? <IconX size={14} color="#f5a524" />
                : null}
          <span style={{ userSelect: 'text', whiteSpace: 'pre-wrap', wordBreak: 'break-word' }}>{toast.text}</span>
          <button style={style.toastClose} onClick={() => props.onDismiss?.(toast.id)} aria-label="close">
            <IconX size={12} color={C.muted} />
          </button>
        </div>
      ))}
    </div>
  )
}

// ── modal shell ──────────────────────────────────────────────────────────────

export function Modal(props: {
  title: string
  onClose: () => void
  children: ReactNode
  width?: number
}): JSX.Element {
  const ref = useRef<HTMLDivElement>(null)
  useEffect(() => listenForEscape(ref.current, props.onClose), [props.onClose])
  return (
    <div style={style.modalBackdrop} onClick={props.onClose}>
      <div
        ref={ref} role="dialog" aria-modal="true" aria-label={props.title}
        style={{ ...style.modal, ...(props.width !== undefined ? { width: props.width } : {}) }}
        onClick={(e) => e.stopPropagation()}
      >
        <div style={style.modalHeader}>
          <strong style={{ fontSize: 14 }}>{props.title}</strong>
          <button style={style.closeButton} onClick={props.onClose}><IconX size={14} /></button>
        </div>
        {props.children}
      </div>
    </div>
  )
}

export function ConfirmDialog(props: {
  title: string
  message: string
  confirmLabel: string
  /** Optional impact lines, rendered as a list under the message (used by the
   *  cascading-delete confirmation to name the exact scope being removed). */
  details?: readonly string[]
  busy?: boolean
  onConfirm: () => void
  onClose: () => void
}): JSX.Element {
  return (
    <Modal title={props.title} onClose={props.onClose} width={400}>
      <p style={{ fontSize: 13, margin: '0 0 16px', lineHeight: 1.6 }}>{props.message}</p>
      {props.details !== undefined && props.details.length > 0 && (
        <ul style={{ margin: '0 0 16px', padding: '8px 12px 8px 28px', fontSize: 12, lineHeight: 1.8, background: C.surface2, borderRadius: 6 }}>
          {props.details.map(detail => <li key={detail}>{detail}</li>)}
        </ul>
      )}
      <div style={{ ...style.actionsRow, justifyContent: 'flex-end' }}>
        <button style={style.button} onClick={props.onClose}>✕</button>
        <button className="kb-danger-primary" style={style.primaryDanger} onClick={props.onConfirm} disabled={props.busy === true}>{props.confirmLabel}</button>
      </div>
    </Modal>
  )
}

export function PromptDialog(props: {
  title: string
  label: string
  initial: string
  /** The parent's in-flight flag. When it falls back to false the action has
   *  settled, so the submit latch below is released: parents keep this dialog
   *  mounted on FAILURE (they only close it on success), and without this the OK
   *  button stayed disabled forever after one failed rename/create, forcing the
   *  user to close the dialog and retype everything. */
  busy?: boolean
  onOk: (value: string) => void
  onClose: () => void
}): JSX.Element {
  const [value, setValue] = useState(props.initial)
  const [submitting, setSubmitting] = useState(false)
  useEffect(() => {
    if (props.busy !== true) setSubmitting(false)
  }, [props.busy])
  const submit = (): void => {
    if (submitting || value.trim().length === 0) return
    // Debounce repeat Enter/click: the parent closes the dialog on success,
    // but a double-firing onOk would otherwise run the action twice (e.g.
    // creating two bases).
    setSubmitting(true)
    props.onOk(value.trim())
  }
  return (
    <Modal title={props.title} onClose={props.onClose} width={400}>
      <div style={style.field}>
        <label style={style.label}>{props.label}</label>
        <input
          autoFocus
          style={style.input}
          value={value}
          onChange={(e) => setValue(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter') submit()
          }}
        />
      </div>
      <div style={{ ...style.actionsRow, justifyContent: 'flex-end' }}>
        <button style={style.button} onClick={props.onClose}>✕</button>
        <button className="kb-primary" style={style.primary} disabled={submitting || value.trim().length === 0} onClick={submit}>OK</button>
      </div>
    </Modal>
  )
}

// ── restore / rebuild base ────────────────────────────────────────────────────

/** Cherry's note-create: a title + content text document added straight to the base. */
export function TextDocumentDialog(props: {
  t: Translate
  busy?: boolean
  onCreate: (title: string, content: string) => void
  onClose: () => void
}): JSX.Element {
  const [title, setTitle] = useState('')
  const [content, setContent] = useState('')
  return (
    <Modal title={props.t('tabText')} onClose={props.onClose} width={460}>
      <div style={style.field}>
        <label style={style.label}>{props.t('baseName')}</label>
        <input
          autoFocus
          style={style.input}
          value={title}
          placeholder={props.t('textTitlePlaceholder')}
          onChange={(e) => setTitle(e.target.value)}
        />
      </div>
      <div style={style.field}>
        <label style={style.label}>{props.t('textContentLabel')}</label>
        <textarea
          style={{ ...style.textarea, minHeight: 180 }}
          value={content}
          placeholder={props.t('textContentPlaceholder')}
          onChange={(e) => setContent(e.target.value)}
        />
      </div>
      <div style={{ ...style.actionsRow, justifyContent: 'flex-end' }}>
        <button style={style.button} onClick={props.onClose}>{props.t('cancel')}</button>
        <button
          className="kb-primary" style={style.primary}
          disabled={props.busy === true || title.trim().length === 0 || content.trim().length === 0}
          onClick={() => props.onCreate(title.trim(), content)}
        >
          {props.t('tabText')}
        </button>
      </div>
    </Modal>
  )
}

/** Embedding configuration chosen for the rebuilt base (undefined = keep the source base's config). */
export interface RestoreEmbeddingConfig {
  provider: 'openai' | 'ollama' | 'local'
  baseUrl: string
  model: string
  apiKey: string
}

export function RestoreBaseDialog(props: {
  api: KnowledgeApi
  localModel?: string
  defaultName: string
  t: Translate
  busy?: boolean
  onRestore: (name: string, config?: RestoreEmbeddingConfig) => void
  onClose: () => void
}): JSX.Element {
  const [name, setName] = useState(props.defaultName)
  // Keep the source configuration unless the user explicitly chose a
  // replacement. Recheck availability when opening this dialog.
  const [provider, setProvider] = useState<'none' | 'openai' | 'ollama' | 'local'>(props.localModel ? 'local' : 'none')
  const [model, setModel] = useState(props.localModel ?? '')
  const [baseUrl, setBaseUrl] = useState('')
  const [apiKey, setApiKey] = useState('')
  const modelChanged = provider !== 'none'
  const localModels = useReadyLocalModels(props.api, provider === 'local')
  const selectedModel = provider === 'local' && !localModels.embeddings.includes(model) ? '' : model.trim()
  return (
    <Modal title={props.t('rebuildBase')} onClose={props.onClose} width={460}>
      <p style={{ fontSize: 13, margin: '0 0 16px', lineHeight: 1.6 }}>{props.t('restoreHint')}</p>
      <div style={style.field}>
        <label style={style.label}>{props.t('baseName')}</label>
        <input autoFocus style={style.input} value={name} onChange={(e) => setName(e.target.value)} />
      </div>
      <div style={style.field}>
        <label style={style.label}>{props.t('embeddingModel')}</label>
        <select style={style.input} aria-label={props.t('embeddingProvider')} value={provider} onChange={(e) => {
          const next = e.target.value as typeof provider
          setModel(next === 'local' ? props.localModel ?? '' : '')
          setBaseUrl(next === 'ollama' ? 'http://127.0.0.1:11434' : '')
          setApiKey('')
          setProvider(next)
        }}>
          <option value="none">{props.t('restoreKeepModel')}</option>
          <option value="local">{props.t('providerLocal')}</option>
          <option value="openai">{props.t('providerOpenAI')}</option>
          <option value="ollama">Ollama</option>
        </select>
      </div>
      {provider === 'local' && (
        <div style={style.field}>
          <label style={style.label}>{props.t('modelId')}</label>
          <select style={style.input} aria-label={props.t('modelId')} disabled={props.busy || localModels.loading}
            value={selectedModel} onChange={event => setModel(event.target.value)}>
            <option value="" disabled>
              {props.t(localModels.loading ? 'localModelLoading' : localModels.embeddings.length ? 'selectModelPlaceholder' : 'noLocalModelsReady')}
            </option>
            {localModels.embeddings.map(id => <option value={id} key={id}>{id}</option>)}
          </select>
          {localModels.error && <div role="alert" style={style.error}>{localModels.error}</div>}
          <p style={style.hint}>{props.t('localModelHint')}</p>
        </div>
      )}
      {modelChanged && provider !== 'local' && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 8, marginTop: 8 }}>
          <div style={style.field}>
            <label style={style.label}>{props.t('modelId')}</label>
            <input
              style={style.input}
              list="kb-restore-model-list"
              value={model}
              placeholder={provider === 'ollama' ? 'nomic-embed-text' : 'text-embedding-3-small'}
              onChange={(e) => setModel(e.target.value)}
            />
            <datalist id="kb-restore-model-list">
              {provider === 'openai' && (
                <>
                  <option value="text-embedding-3-small" />
                  <option value="text-embedding-3-large" />
                  <option value="bge-m3" />
                  <option value="bge-large-zh-v1.5" />
                </>
              )}
            </datalist>
          </div>
          <div style={style.field}>
            <label style={style.label}>{props.t('baseUrlLabel')}</label>
            <input
              style={style.input}
              value={baseUrl}
              placeholder={provider === 'ollama' ? 'http://127.0.0.1:11434' : 'https://api.openai.com/v1'}
              onChange={(e) => setBaseUrl(e.target.value)}
            />
          </div>
          {provider === 'openai' && (
            <div style={style.field}>
              <label style={style.label}>{props.t('apiKeyLabel')}</label>
              <input style={style.input} type="password" value={apiKey} onChange={(e) => setApiKey(e.target.value)} />
            </div>
          )}
        </div>
      )}
      <div style={{ ...style.actionsRow, justifyContent: 'flex-end' }}>
        <button style={style.button} onClick={props.onClose}>{props.t('cancel')}</button>
        <button
          className="kb-primary" style={style.primary}
          disabled={props.busy === true || name.trim().length === 0 || (modelChanged && selectedModel === '')}
          onClick={() => props.onRestore(
            name.trim(),
            modelChanged
              ? { provider, baseUrl: baseUrl.trim(), model: selectedModel, apiKey: apiKey.trim() }
              : undefined,
          )}
        >
          {props.t('rebuildBase')}
        </button>
      </div>
    </Modal>
  )
}

// ── create base ──────────────────────────────────────────────────────────────

export function CreateBaseDialog(props: {
  t: Translate
  groups: readonly string[]
  initialGroup?: string
  busy?: boolean
  onCreate: (name: string, description: string, group?: string) => void
  onClose: () => void
}): JSX.Element {
  const [name, setName] = useState('')
  const [description, setDescription] = useState('')
  const [group, setGroup] = useState(
    props.initialGroup !== undefined && props.groups.includes(props.initialGroup) ? props.initialGroup : ''
  )
  return (
    <Modal title={props.t('newBase')} onClose={props.onClose} width={440}>
      <div style={style.field}>
        <label style={style.label}>{props.t('baseName')}</label>
        <input autoFocus style={style.input} value={name} onChange={(e) => setName(e.target.value)} />
      </div>
      <div style={style.field}>
        <label style={style.label}>{props.t('baseDescription')}</label>
        <textarea style={{ ...style.textarea, minHeight: 60 }} value={description} onChange={(e) => setDescription(e.target.value)} />
      </div>
      <div style={style.field}>
        <label style={style.label}>{props.t('groupName')}</label>
        <select style={style.input} value={group} onChange={(e) => setGroup(e.target.value)}>
          <option value="">{props.t('ungrouped')}</option>
          {props.groups.map(g => <option key={g} value={g}>{g}</option>)}
        </select>
      </div>
      <div style={{ ...style.actionsRow, justifyContent: 'flex-end' }}>
        <button style={style.button} onClick={props.onClose}>{props.t('cancel')}</button>
        <button
          className="kb-primary" style={style.primary}
          disabled={props.busy === true || name.trim().length === 0}
          onClick={() => props.onCreate(name.trim(), description.trim(), group.trim() === '' ? undefined : group.trim())}
        >
          {props.t('create')}
        </button>
      </div>
    </Modal>
  )
}

// ── add data source (Cherry Studio style: file → OS picker, dir/url → dialogs) ──

const FILE_ACCEPT = '.txt,.md,.markdown,.mdx,.csv,.html,.htm,.json,.log,.pdf,.docx,.doc,.pptx,.ppt,.xlsx,.xls,.epub'
const MAX_FILES = 20
/**
 * Upload cap: the JSON upload API limits bodies to 32MB, so a base64 payload
 * leaves ~24MB for the file itself. Pre-checked client-side with headroom
 * (22MB) so oversized files fail with a clear message, not a server 500.
 */
const MAX_UPLOAD_BYTES = 22 * 1024 * 1024
export { FILE_ACCEPT, MAX_FILES, MAX_UPLOAD_BYTES }

/** Extension set shared by the directory import filter (Cherry's directory scan skips others). */
export const SUPPORTED_IMPORT_EXTENSIONS = new Set(FILE_ACCEPT.split(',').map(ext => ext.slice(1)))

// ── helpers ──────────────────────────────────────────────────────────────────

export function readFileAsBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => {
      const result = typeof reader.result === 'string' ? reader.result : ''
      const idx = result.indexOf(',')
      resolve(idx >= 0 ? result.slice(idx + 1) : result)
    }
    reader.onerror = () => reject(new Error('failed to read file'))
    reader.readAsDataURL(file)
  })
}

/** Re-exported for type consumers of the client dictionary surface. */
export type { SearchMode }
