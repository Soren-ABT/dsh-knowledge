/** A repository may have multiple independent tasks, each with its own cache
 * and health check. Only explicit user actions download or tokenize anything. */
import { useEffect, useRef, useState, type JSX } from 'react'
import type { KnowledgeApi, LocalModelKind, LocalModelSummary, LocalTokenizerPreview } from './api.js'
import type { Translate } from './locales.js'
import { IconDownload, IconRefresh, IconTrash, IconX } from './icons.js'
import { ModelRuntimeStatus } from './ModelRuntimeStatus.js'
import { C, progressFill, style } from './theme.js'
import { startVisiblePoll } from './visible-poll.js'
import { isVerifiedLocalModel } from './use-local-model-status.js'

const tasks = {
  embedding: { name: 'modelEmbedding', hint: 'customEmbeddingHint' },
  reranking: { name: 'modelReranking', hint: 'customRerankHint' },
  tokenizer: { name: 'modelTokenizer', hint: 'customTokenizerHint' },
} as const

type Props = { api: KnowledgeApi; t: Translate }
type ActionProps = Props & { refresh: () => void }
const message = (err: unknown): string => err instanceof Error ? err.message : String(err)
const hint = { margin: '6px 0 0', fontSize: 12, color: C.muted, lineHeight: 1.5 }
const row = { ...style.actionsRow, marginTop: 10 }
const modelKey = (model: Pick<LocalModelSummary, 'kind' | 'id'>) => model.kind + ':' + model.id

export function HuggingFaceModels({ api, t }: Props): JSX.Element {
  const [models, setModels] = useState<LocalModelSummary[] | null>(null)
  const [pollError, setPollError] = useState<string | null>(null)
  const [generation, setGeneration] = useState(0)
  const refresh = () => setGeneration(value => value + 1)
  const [latest, setLatest] = useState('')
  // Keep the latest explicit addition beside the form. Do not reorder cards
  // on each status change while a user is interacting with one of them.
  const priority = (model: LocalModelSummary) => modelKey(model) === latest ? 0 : model.support === 'experimental' ? 1 : 2

  // Keep model inventory independent of OCR and optional services. A failure
  // in one component must not hide successful downloads in another.
  useEffect(() => startVisiblePoll(async signal => {
    try {
      const next = await api.listLocalModels(signal)
      if (signal.aborted) return null
      setModels(current => JSON.stringify(current) === JSON.stringify(next) ? current : next)
      setPollError(null)
      return next.some(model => model.status === 'downloading' || model.status === 'validating'
        || model.health === 'checking' || model.runtimeState === 'loading') ? 1000 : 10_000
    } catch (err) {
      if (!signal.aborted) setPollError(message(err))
      return 3000
    }
  }), [api, generation])

  return (
    <>
      <CustomModelForm api={api} t={t} refresh={refresh} onAdded={setLatest} />
      {pollError !== null && (
        <div role="alert" style={{ ...style.error, marginBottom: 12 }}>
          {t('statusPollFailed')} · {pollError}
          <button type="button" style={style.button} onClick={refresh}><IconRefresh size={13} />{t('localModelRefresh')}</button>
        </div>
      )}
      {models === null && pollError === null && <p role="status" style={hint}>{t('localModelLoading')}</p>}
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(min(100%, 320px), 1fr))', gap: 14 }}>
        {models?.slice().sort((a, b) => priority(a) - priority(b)).map(model => (
          <ModelCard key={modelKey(model)} model={model} api={api} t={t} refresh={refresh} />
        ))}
        {models?.length === 0 && <div style={style.empty}>{t('noLocalModels')}</div>}
      </div>
    </>
  )
}

function CustomModelForm({ api, t, refresh, onAdded }: ActionProps & { onAdded: (key: string) => void }): JSX.Element {
  const [kind, setKind] = useState<LocalModelKind>('embedding')
  const [repo, setRepo] = useState('')
  const [accepted, setAccepted] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [added, setAdded] = useState('')
  const id = repo.trim()
  const register = async (): Promise<void> => {
    if (!id || !accepted || busy) return
    setBusy(true)
    setError(null)
    setAdded('')
    try {
      await api.registerCustomLocalModel(id, kind)
      setRepo('')
      setAccepted(false)
      setAdded(id)
      onAdded(modelKey({ id, kind }))
    } catch (err) {
      setError(message(err))
    } finally {
      setBusy(false)
      refresh()
    }
  }

  return (
    <form style={{ ...style.card, marginBottom: 16 }} onSubmit={event => { event.preventDefault(); void register() }}>
      <h3 style={style.cardTitle}>{t('customModelTitle')}</h3>
      <div style={row}>
        <select aria-label={t('customModelTask')} style={{ ...style.input, width: 'auto' }}
          disabled={busy} value={kind} onChange={event => {
            setKind(event.target.value as LocalModelKind)
            setAccepted(false)
            setError(null)
            setAdded('')
          }}>
          {(Object.keys(tasks) as LocalModelKind[]).map(key => <option key={key} value={key}>{t(tasks[key].name)}</option>)}
        </select>
        <input aria-label={t('customModelRepoId')} style={{ ...style.input, flex: '1 1 220px', minWidth: 0 }}
          placeholder="owner/model" autoCapitalize="none" spellCheck={false}
          value={repo} disabled={busy} onChange={event => {
            setRepo(event.target.value)
            setAccepted(false)
            setError(null)
            setAdded('')
          }} />
        <button type="submit" className="kb-primary" style={style.primary} disabled={!id || !accepted || busy}>
          <IconDownload size={13} />{t('customModelAdd')}
        </button>
      </div>
      <p style={hint}>{t(tasks[kind].hint)}</p>
      <label style={{ ...hint, display: 'flex', alignItems: 'flex-start', gap: 6 }}>
        <input type="checkbox" disabled={busy || !id} checked={accepted} onChange={event => setAccepted(event.target.checked)} />
        {t('customModelAccept')}
      </label>
      {error !== null && <div role="alert" style={style.error}>{error}</div>}
      {added && <p role="status" style={{ ...hint, color: C.successText, overflowWrap: 'anywhere' }}>{t('localModelAdded').replace('{id}', added)}</p>}
    </form>
  )
}

function ModelCard({ model, api, t, refresh }: ActionProps & { model: LocalModelSummary }): JSX.Element {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [confirmRemove, setConfirmRemove] = useState(false)
  const { id, kind, status, support } = model
  const task = t(tasks[kind].name)
  const ready = isVerifiedLocalModel(model)
  const downloading = status === 'downloading'
  const validating = status === 'validating' || model.health === 'checking'
  const failed = status === 'error' || status === 'unhealthy' || (status === 'ready' && !ready && !validating)
  const metadata = [
    task,
    support && t(support === 'official' ? 'officialSupport' : 'experimentalSupport'),
    model.dimensions && t('modelDimensions').replace('{n}', String(model.dimensions)),
    model.pooling && t('modelPooling').replace('{pooling}', model.pooling),
    model.maxTokens && `${model.maxTokens} tokens`,
  ].filter(Boolean).join(' · ')

  const run = async (operation: () => Promise<LocalModelSummary>): Promise<void> => {
    setError(null)
    setBusy(true)
    setConfirmRemove(false)
    try {
      await operation()
    } catch (err) {
      setError(message(err))
    } finally {
      setBusy(false)
      refresh()
    }
  }

  return (
    <article aria-label={`${task} · ${id}`} style={{ ...style.card, overflowWrap: 'anywhere', minWidth: 0 }}>
      <div style={{ ...style.actionsRow, justifyContent: 'space-between' }}>
        <strong style={{ fontSize: 14 }}>{model.name}</strong>
        {ready && <span style={{ fontSize: 12, color: C.successText }}>{t('modelFilesReady')}</span>}
      </div>
      <code style={{ ...hint, display: 'block' }}>{id}</code>
      <p style={hint}>{metadata}</p>
      {kind === 'embedding' && status !== 'not_downloaded' && !downloading && <ModelRuntimeStatus model={model} t={t} />}
      {ready && model.lastCheckedAt !== undefined && (
        <p style={hint}>
          {t('modelLastValidated').replace('{time}', new Date(model.lastCheckedAt).toLocaleString())}
          {model.latencyMs !== undefined && ` · ${model.latencyMs} ms`}
        </p>
      )}
      {ready && model.revision && (
        <details style={hint}>
          <summary style={{ cursor: 'pointer' }}>{t('modelRevision')} · {model.revision.slice(0, 12)}</summary>
          <code style={{ userSelect: 'all' }}>{model.revision}</code>
        </details>
      )}
      {failed && <p style={{ ...hint, color: C.danger }}>{model.message || t('localModelError')}</p>}
      {ready && kind === 'tokenizer' && model.message && <p role="status" style={style.warningHint}>{model.message}</p>}
      {error !== null && <div role="alert" style={style.error}>{error}</div>}
      {downloading || validating ? (
        <div style={{ marginTop: 10 }}>
          {downloading && (
            <div style={{ height: 6, borderRadius: 999, background: C.surface2, overflow: 'hidden' }}>
              <div className="kb-progress-fill" style={progressFill(model.progress)} />
            </div>
          )}
          <div style={{ ...row, justifyContent: 'space-between' }}>
            <span role="status" style={hint}>{downloading ? `${t('localModelDownloading')} ${Math.floor(model.progress)}%` : t('modelFilesValidating')}</span>
            {downloading && (
              <button type="button" className="kb-btn" style={style.button} disabled={busy} onClick={() => void run(() => api.cancelLocalModel(id, kind))}>
                <IconX size={13} />{t('localModelCancel')}
              </button>
            )}
          </div>
        </div>
      ) : confirmRemove ? (
        <>
          <p style={hint}>{t('localModelConfirmRemove').replace('{task}', task).replace('{id}', id)}</p>
          <div style={row}>
            <button type="button" style={style.button} onClick={() => setConfirmRemove(false)}>{t('cancel')}</button>
            <button type="button" className="kb-danger-primary" style={style.primaryDanger} onClick={() => void run(() => api.removeLocalModel(id, kind))}>
              {t('localModelRemove')}
            </button>
          </div>
        </>
      ) : (
        <div style={row}>
          {!ready && (
            <button type="button" className="kb-btn" style={style.button} disabled={busy} onClick={() => void run(() => api.downloadLocalModel(id, kind))}>
              <IconDownload size={13} />{failed ? t('localModelRetry') : t('localModelDownload')}
            </button>
          )}
          {(ready || failed) && (
            <button type="button" className="kb-btn" style={style.button} disabled={busy} onClick={() => void run(() => api.selfTestLocalModel(id, kind))}>
              <IconRefresh size={13} />{t('modelRevalidate')}
            </button>
          )}
          {(ready || failed || support === 'experimental') && (
            <button type="button" className="kb-dangerbtn" style={{ ...style.iconOnlyButton, marginLeft: 'auto' }}
              title={t('localModelRemove')} aria-label={t('localModelRemove')} disabled={busy} onClick={() => setConfirmRemove(true)}>
              <IconTrash size={14} />
            </button>
          )}
        </div>
      )}
      {ready && kind === 'tokenizer' && (
        <TokenizerPreview key={model.lastCheckedAt} api={api} t={t} id={id} directory={model.tokenizerDir} />
      )}
    </article>
  )
}

function TokenizerPreview({ api, t, id, directory }: Props & { id: string; directory?: string }): JSX.Element {
  const [text, setText] = useState('')
  const [result, setResult] = useState<LocalTokenizerPreview | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const request = useRef<AbortController | null>(null)
  useEffect(() => () => request.current?.abort(), [])

  // Never upload on a keystroke. An edit also invalidates the previous
  // result, even if its response was already on the way when aborted.
  const preview = async (): Promise<void> => {
    request.current?.abort()
    const controller = new AbortController()
    request.current = controller
    setError(null)
    setBusy(true)
    setResult(null)
    try {
      const value = await api.tokenizeLocalText(id, text, controller.signal)
      if (!controller.signal.aborted) setResult(value)
    } catch (err) {
      if (!controller.signal.aborted) setError(message(err))
    } finally {
      if (!controller.signal.aborted) setBusy(false)
    }
  }

  return (
    <div style={{ marginTop: 12, paddingTop: 12, borderTop: `1px solid ${C.border}` }}>
      <textarea aria-label={t('tokenizerText')} placeholder={t('tokenizerText')} style={style.textarea}
        maxLength={8192} value={text} spellCheck={false} autoComplete="off"
        onChange={event => {
          request.current?.abort()
          setBusy(false)
          setResult(null)
          setError(null)
          setText(event.target.value)
        }} />
      <p style={hint}>{t('tokenizerPreviewHint')}</p>
      <div style={row}>
        <button type="button" style={style.button} className="kb-btn" disabled={!text || busy} onClick={() => void preview()}>
          {busy ? t('tokenizerPreviewing') : t('tokenizerPreview')}
        </button>
        {result && (
          <span role="status" style={{ fontSize: 12 }}>
            {t('tokenizerCount').replace('{count}', String(result.count))}
            {result.truncated && ' · ' + t('tokenizerTruncated').replace('{count}', String(result.tokens.length))}
          </span>
        )}
      </div>
      {result && result.tokens.length > 0 && (
        <div style={{ ...row, gap: 5, maxHeight: 170, overflowY: 'auto' }}>
          {result.tokens.map((token, index) => (
            <code key={index} style={{ ...style.chunk, padding: '3px 6px', margin: 0, whiteSpace: 'pre-wrap' }}>
              <bdi>{token}</bdi> <span style={{ color: C.muted }}>#{result.ids[index]}</span>
            </code>
          ))}
        </div>
      )}
      {error !== null && <div role="alert" style={style.error}>{error}</div>}
      {directory && (
        <details style={hint}>
          <summary style={{ cursor: 'pointer' }}>{t('tokenizerPath')}</summary>
          <input aria-label={t('tokenizerPath')} style={{ ...style.input, marginTop: 6 }} readOnly value={directory}
            onFocus={event => event.currentTarget.select()} />
          <p style={hint}>{t('tokenizerPathHint')}</p>
        </details>
      )}
    </div>
  )
}
