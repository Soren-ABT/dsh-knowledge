/**
 * Dialog system for the knowledge panel: modal shell, create/edit-base,
 * confirm, single-prompt (rename), and the Cherry Studio-style add-document
 * dialog with 文本/文件/网页 tabs, multi-file upload and drag-drop.
 * @module dsh-knowledge/client/dialogs
 */

import { useEffect, useRef, useState } from 'react'
import type { ReactNode } from 'react'
import { OperationUnconfirmed } from './api.js'
import type { BaseSummary, KnowledgeApi, KnowledgeConfig, SearchMode } from './api.js'
import { C, style } from './theme.js'
import { IconCheck, IconX } from './icons.js'
import type { Translate } from './locales.js'
import { listenForEscape } from './panel-escape.js'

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
        <div key={toast.id} style={style.toast}>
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
          {props.details.map((detail, index) => <li key={index}>{detail}</li>)}
        </ul>
      )}
      <div style={{ ...style.actionsRow, justifyContent: 'flex-end' }}>
        <button style={style.button} onClick={props.onClose}>✕</button>
        <button className="kb-danger-primary" style={style.primaryDanger} onClick={props.onConfirm} disabled={props.busy === true}>{props.confirmLabel}</button>
      </div>
    </Modal>
  )
}

export function ExportBaseDialog({ base, api, t, onClose }: {
  base: BaseSummary; api: KnowledgeApi; t: Translate; onClose: () => void
}): JSX.Element {
  const [directory, setDirectory] = useState('')
  const [estimate, setEstimate] = useState<{ bytes: number; external: number }>()
  const [job, setJob] = useState<string>()
  const [lostReceipt, setLostReceipt] = useState<string>()
  const activeExport = useRef<string | undefined>(undefined)
  const [counts, setCounts] = useState<{ done: number; total: number; cancellable: boolean }>()
  const [cancelState, setCancelState] = useState<'waiting' | 'late' | 'cancelled'>()
  const [result, setResult] = useState<Awaited<ReturnType<KnowledgeApi['exportBase']>>>()
  const [error, setError] = useState('')
  useEffect(() => {
    let live = true
    api.estimateBaseExport(base.id).then(value => { if (live) setEstimate(value) })
      .catch(reason => { if (live) setError(String(reason)) })
    return () => { live = false }
  }, [api, base.id])
  useEffect(() => {
    if (!job) return
    let live = true
    let pending = false
    const timer = window.setInterval(async () => {
      if (pending) return
      pending = true
      try {
        const value = await api.getProcessingStatus()
        if (live && activeExport.current === job) {
          setCounts(value.exporting)
          // A cancellation request can arrive before registration.
          if (value.exporting?.cancellable) setCancelState(state => state === 'late' ? undefined : state)
        }
      } catch { /* The operation receipt is authoritative. */ }
      finally { pending = false }
    }, 1200)
    return () => { live = false; window.clearInterval(timer) }
  }, [job, api])
  const track = async (request: ReturnType<KnowledgeApi['exportBase']>) => {
    setLostReceipt(undefined)
    setError('')
    try { setResult(await request) }
    catch (reason) {
      if (reason instanceof OperationUnconfirmed && reason.operationId) {
        setLostReceipt(reason.operationId)
        return
      }
      if ((reason as { code?: string })?.code === 'export_cancelled') setCancelState('cancelled')
      else setError(String(reason))
    }
    activeExport.current = undefined
    setJob(undefined)
  }
  const submit = async () => {
    if (activeExport.current || result || !directory.trim()) return
    const id = Array.from(crypto.getRandomValues(new Uint8Array(16)), n => n.toString(16).padStart(2, '0')).join('')
    activeExport.current = id
    setJob(id)
    setCancelState(undefined)
    setCounts(undefined)
    await track(api.exportBase(base.id, directory.trim(), id))
  }
  const size = (bytes: number) => {
    const unit = Math.min(5, Math.floor(Math.log10(Math.max(1, bytes)) / 3))
    return new Intl.NumberFormat(undefined, { maximumSignificantDigits: 3 }).format(bytes / 1000 ** unit)
      + ' ' + ['B', 'kB', 'MB', 'GB', 'TB', 'PB'][unit]
  }
  const cancel = async () => {
    if (!job || activeExport.current !== job) return
    setError('')
    setCancelState('waiting')
    try {
      const reply = await api.cancelBaseExport(base.id, job)
      if (activeExport.current === job && lostReceipt) void track(api.followBaseExport(lostReceipt))
      if (activeExport.current === job && !reply.cancelled) setCancelState(current => current === 'waiting' ? 'late' : current)
    } catch (reason) {
      if (activeExport.current !== job) return
      setCancelState(undefined)
      setError(String(reason))
    }
  }
  return (
    <Modal title={t('exportBase') + ' · ' + base.name} width={480} onClose={() => { if (!job || lostReceipt) onClose() }}>
      <div style={{ fontSize: 13, lineHeight: 1.6, overflowWrap: 'anywhere' }}>
        {result ? <div role="status">
          <strong>{result.path}</strong> · {size(result.bytes)}
          {result.external > 0 && <div>{t('exportExternal')} · {result.external}</div>}
          {result.incomplete > 0 && <div>{t('exportIncomplete')} · {result.incomplete}</div>}
          {result.cleanupPending && <p>{t('exportCleanup')}</p>}
          {result.resumeFailed && <p style={{ color: C.danger }}>{t('exportResume')}</p>}
        </div> : <>
          <p>{t('exportHint')}</p>
          <label style={style.label}>{t('exportFolder')}
            <input autoFocus style={style.input} disabled={!!job} value={directory} onChange={event => setDirectory(event.target.value)} />
          </label>
          {estimate && <p>{t('exportSize')} · <strong>{size(estimate.bytes)}</strong>
            {estimate.external > 0 && <><br />{t('exportExternal')} · {estimate.external}</>}</p>}
          {!job && cancelState === 'cancelled' && <div role="status">{t('exportCancelled')}</div>}
          {lostReceipt && <div role="alert">{t('exportDisconnected')}<br />
            <code>operationId={lostReceipt}</code><br /><code>exportId={job}</code>
          </div>}
          {job && !lostReceipt && <div role="status">{t(cancelState === 'late' || counts?.cancellable === false ? 'exportFinishing' : 'exportingBase')}… {counts?.total ? counts.done + ' / ' + counts.total : ''}
            <progress style={{ width: '100%' }} value={counts?.total ? counts.done : undefined} max={counts?.total || 1} />
          </div>}
        </>}
        {error && <p role="alert" style={{ color: C.danger }}>{error}</p>}
      </div>
      <div style={{ ...style.actionsRow, justifyContent: 'flex-end' }}>
        {lostReceipt && <button style={style.button} onClick={onClose}>{t('close')}</button>}
        {lostReceipt && <button className="kb-primary" style={style.primary}
          onClick={() => void track(api.followBaseExport(lostReceipt))}>{t('exportReconnect')}</button>}
        {job ? <button style={style.button} disabled={!!cancelState || counts?.cancellable === false} onClick={() => void cancel()}>{t('cancel')}</button>
          : <button style={style.button} onClick={onClose}>{t('close')}</button>}
        {!result && !job && <button className="kb-primary" style={style.primary} disabled={!directory.trim() || !estimate}
          onClick={() => void submit()}>{t('exportBase')}</button>}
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
    if (props.busy || submitting || value.trim().length === 0) return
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
        <button className="kb-primary" style={style.primary} disabled={props.busy || submitting || value.trim().length === 0} onClick={submit}>OK</button>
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
export type RestoreEmbeddingConfig = { provider: 'none' } | {
  provider: 'openai' | 'ollama' | 'local'
  baseUrl?: string
  model: string
  apiKey?: string
}

export function RestoreBaseDialog(props: {
  defaultName: string
  sourceProvider?: KnowledgeConfig['embeddingProvider']
  t: Translate
  busy?: boolean
  onRestore: (name: string, config?: RestoreEmbeddingConfig) => void
  onClose: () => void
}): JSX.Element {
  const [name, setName] = useState(props.defaultName)
  const [provider, setProvider] = useState<'keep' | RestoreEmbeddingConfig['provider']>('keep')
  const [model, setModel] = useState('')
  const [baseUrl, setBaseUrl] = useState('')
  const [apiKey, setApiKey] = useState('')
  const [keepConnection, setKeepConnection] = useState(true)
  const modelChanged = provider !== 'keep' && provider !== 'none'
  const remote = provider === 'openai' || provider === 'ollama'
  const sameRemote = remote && provider === props.sourceProvider
  const useSaved = sameRemote && keepConnection
  return (
    <Modal title={props.t('rebuildBase')} onClose={props.onClose} width={460}>
      <p style={{ fontSize: 13, margin: '0 0 16px', lineHeight: 1.6 }}>{props.t('restoreHint')}</p>
      <div style={style.field}>
        <label style={style.label}>{props.t('baseName')}</label>
        <input autoFocus style={style.input} value={name} onChange={(e) => setName(e.target.value)} />
      </div>
      <div style={style.field}>
        <label style={style.label}>{props.t('embeddingModel')}</label>
        <select style={style.input} value={provider} onChange={(e) => {
          const next = e.target.value as typeof provider
          setModel('')
          setKeepConnection(true)
          setBaseUrl(next === 'ollama' && next !== props.sourceProvider ? 'http://127.0.0.1:11434' : '')
          setApiKey('')
          setProvider(next)
        }}>
          <option value="keep">{props.t('restoreKeepModel')}</option>
          <option value="none">{props.t('providerNone')}</option>
          <option value="openai">{props.t('providerOpenAI')}</option>
          <option value="ollama">Ollama</option>
          <option value="local">{props.t('providerLocal')}</option>
        </select>
      </div>
      {modelChanged && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 8, marginTop: 8 }}>
          <div style={style.field}>
            <label style={style.label}>{props.t('modelId')}</label>
            <input
              style={style.input}
              list="kb-restore-model-list"
              value={model}
              placeholder={provider === 'local' ? 'onnx-community/Qwen3-Embedding-0.6B-ONNX' : 'text-embedding-3-small'}
              onChange={(e) => setModel(e.target.value)}
            />
            <datalist id="kb-restore-model-list">
              {provider === 'local' && (
                <>
                  <option value="onnx-community/Qwen3-Embedding-0.6B-ONNX" />
                  <option value="Xenova/bge-small-zh-v1.5" />
                  <option value="Xenova/bge-small-en-v1.5" />
                  <option value="Xenova/gte-small" />
                </>
              )}
              {provider !== 'local' && (
                <>
                  <option value="text-embedding-3-small" />
                  <option value="text-embedding-3-large" />
                  <option value="bge-m3" />
                  <option value="bge-large-zh-v1.5" />
                </>
              )}
            </datalist>
          </div>
          {sameRemote && (
            <label style={style.label}>
              <input type="checkbox" checked={keepConnection} onChange={e => setKeepConnection(e.target.checked)} />
              {' '}{props.t('restoreKeepConnection')}
            </label>
          )}
          {remote && !useSaved && (
            <>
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
              <small>{props.t('restoreConnectionHint')}</small>
            </>
          )}
        </div>
      )}
      <div style={{ ...style.actionsRow, justifyContent: 'flex-end' }}>
        <button style={style.button} onClick={props.onClose}>{props.t('cancel')}</button>
        <button
          className="kb-primary" style={style.primary}
          disabled={props.busy === true || name.trim().length === 0 || (modelChanged && model.trim().length === 0)}
          onClick={() => props.onRestore(
            name.trim(),
            modelChanged
              ? { provider, model: model.trim(), ...(useSaved ? {} : {
                  baseUrl: baseUrl.trim(), apiKey: apiKey.trim(),
                }) }
              : provider === 'none' ? { provider } : undefined,
          )}
        >
          {props.t('rebuildBase')}
        </button>
      </div>
    </Modal>
  )
}

// ── create base ──────────────────────────────────────────────────────────────

export interface CreateSharePointBaseOptions {
  target: string
  /** Changed Graph connection fields (tenant/client/secret/baseUrl/tokenUrl). */
  settings?: Partial<KnowledgeConfig>
  /** Settings persist separately, even if resolving the new drive fails. */
  onSaved: () => void
}

export function CreateBaseDialog(props: {
  t: Translate
  groups: readonly string[]
  initialGroup?: string
  busy?: boolean
  canConfigureSharePoint?: boolean
  sharepointSettings?: Pick<KnowledgeConfig,
    'sharepointTenantId' | 'sharepointClientId' | 'sharepointClientSecret' | 'sharepointBaseUrl' | 'sharepointTokenUrl'>
  onCreate: (name: string, description: string, group?: string, sharepoint?: CreateSharePointBaseOptions) => void
  onClose: () => void
}): JSX.Element {
  const [name, setName] = useState('')
  const [description, setDescription] = useState('')
  const [group, setGroup] = useState(
    props.initialGroup !== undefined && props.groups.includes(props.initialGroup) ? props.initialGroup : ''
  )
  const [source, setSource] = useState<'internal' | 'sharepoint'>('internal')
  const [target, setTarget] = useState('')
  const [connectionOpen, setConnectionOpen] = useState(false)
  const [saved, setSaved] = useState(false)
  const initial = props.sharepointSettings
  // Configuration can arrive after the dialog opens. Use saved values
  // until each field is edited, including an intentional empty string.
  const [tenantDraft, setTenantId] = useState<string>()
  const [clientDraft, setClientId] = useState<string>()
  const [clientSecret, setClientSecret] = useState('')
  const [baseDraft, setBaseUrl] = useState<string>()
  const [tokenDraft, setTokenUrl] = useState<string>()
  const tenantId = tenantDraft ?? initial?.sharepointTenantId ?? ''
  const clientId = clientDraft ?? initial?.sharepointClientId ?? ''
  const baseUrl = baseDraft ?? initial?.sharepointBaseUrl ?? ''
  const tokenUrl = tokenDraft ?? initial?.sharepointTokenUrl ?? ''
  const secretSaved = props.sharepointSettings?.sharepointClientSecret !== undefined
    && props.sharepointSettings.sharepointClientSecret !== ''
  const canConnect = props.canConfigureSharePoint === true
  const graph = source === 'sharepoint'
  const lostPermission = graph && !canConnect
  useEffect(() => {
    if (lostPermission) props.onClose()
  }, [lostPermission, props.onClose])
  const submit = (): void => {
    if (lostPermission) return
    const settings: Partial<KnowledgeConfig> = {}
    if (tenantId !== (initial?.sharepointTenantId ?? '')) settings.sharepointTenantId = tenantId.trim()
    if (clientId !== (initial?.sharepointClientId ?? '')) settings.sharepointClientId = clientId.trim()
    if (clientSecret !== '') settings.sharepointClientSecret = clientSecret
    if (baseUrl !== (initial?.sharepointBaseUrl ?? '')) settings.sharepointBaseUrl = baseUrl.trim()
    if (tokenUrl !== (initial?.sharepointTokenUrl ?? '')) settings.sharepointTokenUrl = tokenUrl.trim()
    props.onCreate(
      name.trim(),
      description.trim(),
      group.trim() === '' ? undefined : group.trim(),
      graph
        ? {
            target: target.trim(),
            ...(Object.keys(settings).length > 0 ? { settings } : {}),
            onSaved: () => {
              setSaved(true)
              setClientSecret(current => current === clientSecret ? '' : current)
            },
          }
        : undefined,
    )
  }
  return (
    <Modal title={props.t('newBase')} onClose={props.onClose} width={460}>
      <div style={style.field}>
        <label style={style.label}>{props.t('baseName')}</label>
        <input autoFocus style={style.input} value={name} onChange={(e) => setName(e.target.value)} />
      </div>
      {canConnect && (
        <div style={style.field}>
          <label style={style.label}>{props.t('sourceKind')}</label>
          <select style={style.input} value={source} onChange={(e) => setSource(e.target.value === 'sharepoint' ? 'sharepoint' : 'internal')}>
            <option value="internal">{props.t('sourceInternal')}</option>
            <option value="sharepoint">{props.t('sourceSharePoint')}</option>
          </select>
        </div>
      )}
      {saved && canConnect && <div role="status" style={style.hint}>{props.t('sharePointSettingsSaved')}</div>}
      {graph && canConnect && (
        <>
          <div style={style.field}>
            <label style={style.label}>{props.t('sharePointTarget')}</label>
            <input
              style={style.input}
              value={target}
              placeholder="https://contoso.sharepoint.com/sites/HR"
              onChange={(e) => setTarget(e.target.value)}
            />
            <div style={style.hint}>{props.t('sharePointTargetHint')}</div>
          </div>
          <div style={style.field}>
            <button style={style.accordionHeader} onClick={() => setConnectionOpen(open => !open)}>
              <span>{props.t('sharePointConnection')}</span>
              <span style={{ color: C.muted, fontSize: 12 }}>{connectionOpen ? '▾' : '▸'}</span>
            </button>
            {connectionOpen && (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 8, marginTop: 8 }}>
                <div style={style.hint}>{props.t('sharePointSaveScope')}</div>
                <input style={style.input} value={tenantId} placeholder={props.t('sharePointTenantId')} onChange={(e) => setTenantId(e.target.value)} />
                <input style={style.input} value={clientId} placeholder={props.t('sharePointClientId')} onChange={(e) => setClientId(e.target.value)} />
                <input style={style.input} type="password" value={clientSecret} placeholder={props.t('sharePointClientSecret')} onChange={(e) => setClientSecret(e.target.value)} />
                {secretSaved && <div style={style.hint}>{props.t('sharePointSecretSaved')}</div>}
                <input style={style.input} value={baseUrl} placeholder={props.t('sharePointBaseUrl')} onChange={(e) => setBaseUrl(e.target.value)} />
                <input style={style.input} value={tokenUrl} placeholder={props.t('sharePointTokenUrl')} onChange={(e) => setTokenUrl(e.target.value)} />
                <div style={style.hint}>{props.t('sharePointConnectionHint')}</div>
              </div>
            )}
          </div>
        </>
      )}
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
          disabled={props.busy === true || name.trim().length === 0 || lostPermission || (graph && target.trim().length === 0)}
          onClick={submit}
        >
          {props.t('create')}
        </button>
      </div>
    </Modal>
  )
}

/** Administrator-only Microsoft Graph connection settings. */
export function SharePointSettingsDialog(props: {
  t: Translate
  settings: Pick<KnowledgeConfig,
    'sharepointTenantId' | 'sharepointClientId' | 'sharepointClientSecret' | 'sharepointBaseUrl' | 'sharepointTokenUrl'>
  busy?: boolean
  onSave: (patch: Partial<KnowledgeConfig>) => void
  onClose: () => void
}): JSX.Element {
  const initial = props.settings
  const [tenantId, setTenantId] = useState(initial.sharepointTenantId)
  const [clientId, setClientId] = useState(initial.sharepointClientId)
  const [clientSecret, setClientSecret] = useState('')
  const [baseUrl, setBaseUrl] = useState(initial.sharepointBaseUrl)
  const [tokenUrl, setTokenUrl] = useState(initial.sharepointTokenUrl)
  const secretSaved = initial.sharepointClientSecret !== ''
  const submit = (): void => {
    const patch: Partial<KnowledgeConfig> = {}
    if (tenantId !== initial.sharepointTenantId) patch.sharepointTenantId = tenantId.trim()
    if (clientId !== initial.sharepointClientId) patch.sharepointClientId = clientId.trim()
    if (clientSecret !== '') patch.sharepointClientSecret = clientSecret
    if (baseUrl !== initial.sharepointBaseUrl) patch.sharepointBaseUrl = baseUrl.trim()
    if (tokenUrl !== initial.sharepointTokenUrl) patch.sharepointTokenUrl = tokenUrl.trim()
    props.onSave(patch)
  }
  return (
    <Modal title={props.t('sharePointConnection')} onClose={props.onClose} width={460}>
      <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
        <input style={style.input} value={tenantId} placeholder={props.t('sharePointTenantId')} onChange={(e) => setTenantId(e.target.value)} />
        <input style={style.input} value={clientId} placeholder={props.t('sharePointClientId')} onChange={(e) => setClientId(e.target.value)} />
        <input style={style.input} type="password" value={clientSecret} placeholder={props.t('sharePointClientSecret')} onChange={(e) => setClientSecret(e.target.value)} />
        {secretSaved && <div style={style.hint}>{props.t('sharePointSecretSaved')}</div>}
        <input style={style.input} value={baseUrl} placeholder={props.t('sharePointBaseUrl')} onChange={(e) => setBaseUrl(e.target.value)} />
        <input style={style.input} value={tokenUrl} placeholder={props.t('sharePointTokenUrl')} onChange={(e) => setTokenUrl(e.target.value)} />
        <div style={style.hint}>{props.t('sharePointConnectionHint')}</div>
      </div>
      <div style={{ ...style.actionsRow, justifyContent: 'flex-end', marginTop: 16 }}>
        <button style={style.button} onClick={props.onClose}>{props.t('cancel')}</button>
        <button className="kb-primary" style={style.primary} disabled={props.busy === true} onClick={submit}>{props.t('save')}</button>
      </div>
    </Modal>
  )
}

// ── add data source (Cherry Studio style: file → OS picker, dir/url → dialogs) ──

const FILE_ACCEPT = '.txt,.md,.markdown,.mdx,.csv,.html,.htm,.json,.log,.pdf,.docx,.doc,.pptx,.ppt,.xlsx,.xls,.epub'
const MAX_FILES = 20
export { FILE_ACCEPT, MAX_FILES }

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
