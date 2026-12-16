/**
 * Cherry Studio-style per-base retrieval settings panel (the 设置 view): the
 * exact section order of RagConfigPanel — 文档处理, 嵌入模型, 重排模型,
 * Top K + 相似度阈值, and a collapsed 高级设置 accordion — with a
 * 重置 / 保存 footer and dirty tracking.
 * @module dsh-knowledge/client/rag-config
 */

import { useEffect, useMemo, useState } from 'react'
import { encoderAddress } from '../../encoder-endpoint.js'
import { limitSetting, settingLimits, overlapLimits, type NumericSetting } from '../../setting-limits.js'
import { remainingEdits } from './settings-draft.js'
import { watchLocalModel, KnowledgeApi } from './api.js'
import type { BaseConfig, BaseSummary, EmbeddingProvider, KnowledgeAuthEvent, KnowledgeConfig, LocalModelStatus, ModelSuggestions, SearchMode, UsageOverview, UsageOverviewUser, UsageTimeseriesPoint } from './api.js'
import { accentSoft, C, style } from './theme.js'
import { IconRefresh } from './icons.js'
import { ModelRuntimeStatus } from './ModelRuntimeStatus.js'
import { OcrInstallCard } from './OcrInstallCard.js'
import { WORKING_CONFIG_EVENT } from './working-collapse-model.js'
import type { KnowledgeKey, Translate } from './locales.js'

export const SEARCH_MODE_LABEL: Record<SearchMode, KnowledgeKey> = {
  auto: 'modeAuto',
  hybrid: 'modeHybrid',
  vector: 'modeVector',
  lexical: 'modeLexical',
}

const EMBEDDING_PROVIDER_LABEL: Record<EmbeddingProvider, KnowledgeKey> = {
  none: 'providerNone',
  openai: 'providerOpenAI',
  ollama: 'providerOllama',
  local: 'providerLocal',
}

interface PanelProps {
  base: BaseSummary
  globalConfig: KnowledgeConfig
  api: KnowledgeApi
  t: Translate
  busy: boolean
  /** True when the signed-in user may mark a base available to everyone. */
  currentUserId?: string
  canManageShared?: boolean
  canModels?: boolean
  onSaved: () => void | Promise<void>
}

export function RagConfigPanel(props: PanelProps): JSX.Element {
  const { base, globalConfig, api, t, busy, canManageShared = false, canModels = true, onSaved } = props
  // The panel edits one of two rows: this base's overrides or the global
  // defaults. The switch lives inside the panel so an existing base stays
  // selected while filling in defaults for base-less conversation searches.
  const [scope, setScope] = useState<'base' | 'global'>('base')
  const baseInitial = useMemo<KnowledgeConfig>(() => {
    const settings = { ...globalConfig, ...base.config }
    const chunkSize = limitSetting('chunkSize', settings.chunkSize, globalConfig.chunkSize)
    return { ...settings, chunkSize,
      topK: limitSetting('topK', settings.topK, 6),
      embeddingBatchSize: limitSetting('embeddingBatchSize', settings.embeddingBatchSize, 32),
      chunkOverlap: limitSetting('chunkOverlap', settings.chunkOverlap, 0, chunkSize),
      chunkTokenLimit: limitSetting('chunkTokenLimit', settings.chunkTokenLimit, 0),
      importConcurrency: limitSetting('importConcurrency', settings.importConcurrency, 2),
      urlRefreshHours: limitSetting('urlRefreshHours', settings.urlRefreshHours, 0),
    }
  }, [globalConfig, base.config])

  const initial = useMemo<KnowledgeConfig>(
    () => (scope === 'global' ? { ...globalConfig } : baseInitial),
    [scope, baseInitial, globalConfig],
  )

  // Only form controls populate this patch. The server summary may contain
  // redacted values and partial nested objects that cannot be written back.
  const [committed, setEdits] = useState<Partial<KnowledgeConfig>>({})
  const [draft, setDraft] = useState<{ key: NumericSetting; raw: string }>()
  const current = { ...initial, ...committed }
  // Keep the raw input during typing. Derive the patch for Save without
  // persisting a transient clamp (e.g. 8 → 80 → 800) to the overlap.
  const edits = { ...committed }
  if (draft?.raw.trim() && Number.isFinite(Number(draft.raw))) {
    const n = limitSetting(draft.key, Number(draft.raw), 0, current.chunkSize)
    edits[draft.key] = n
    if (draft.key === 'chunkSize' && current.chunkOverlap >= n) edits.chunkOverlap = n - 1
  }
  const values = { ...initial, ...edits }
  const escapeSeparator = (value: string) => value.replace(/\n/g, '\\n').replace(/\t/g, '\\t')
  const decodeSeparator = (value: string) => value.replace(/\\n/g, '\n').replace(/\\t/g, '\t')
  const savedValue = (field: keyof KnowledgeConfig) =>
    field === 'chunkSeparator' ? decodeSeparator(values.chunkSeparator) : values[field]
  const maskedKeys = ['embeddingApiKey', 'rerankApiKey', 'mineruApiKey', 'mineruLocalApiKey', 'imageCaptionApiKey'] as const
  type MaskedKey = typeof maskedKeys[number]
  const changedKeys = (Object.keys(edits) as Array<keyof KnowledgeConfig>)
    .filter(key => key === 'chunkSeparator'
      ? decodeSeparator(values.chunkSeparator) !== decodeSeparator(initial.chunkSeparator)
      : values[key] !== initial[key] || (scope === 'base' && maskedKeys.some(field => key === field)))
  // `shared` is not a retrieval setting, so it lives outside the
  // KnowledgeConfig form values and is saved as a per-base flag.
  const [shared, setShared] = useState(base.config?.shared === true)
  useEffect(() => { setShared(base.config?.shared === true) }, [base.id, base.config?.shared])
  const [advancedOpen, setAdvancedOpen] = useState(false)
  const [localStatus, setLocalStatus] = useState<LocalModelStatus | null>(null)
  const [suggestions, setSuggestions] = useState<ModelSuggestions>({ embedding: [], local: [], rerank: [], ollamaEmbedding: [], ollamaVision: [] })
  // Models actually downloaded/installed on this machine — the pickers below
  // are dropdowns over these lists, not free-typed names.
  const [localUnavailable, setLocalUnavailable] = useState(false)
  const [downloadedEmbeddings, setReadyLocalEmbeddings] = useState<string[]>([])
  const defaultEncoder = 'onnx-community/Qwen3-Embedding-0.6B-ONNX'
  const [defaultReady, setDefaultReady] = useState(false)
  // The accelerator can be installed without a second CPU ONNX download.
  const hasDefault = localStatus?.model === defaultEncoder ? localStatus.status === 'ready' : defaultReady
  // Inventory is a snapshot. The active encoder can finish downloading
  // (or disappear) while this panel stays open.
  const readyEncoders = new Set(hasDefault ? [defaultEncoder, ...downloadedEmbeddings] : downloadedEmbeddings)
  if (localStatus?.model) {
    if (localStatus.status === 'ready') readyEncoders.add(localStatus.model)
    else readyEncoders.delete(localStatus.model)
  }
  const readyLocalEmbeddings = [...readyEncoders]
  const [readyLocalRerankers, setReadyLocalRerankers] = useState<string[]>([])
  const [ollamaEmbeddingModels, setOllamaEmbeddingModels] = useState<string[]>([])
  const [ollamaCaptionModels, setOllamaCaptionModels] = useState<string[]>([])
  // Distinguish "Ollama has no models" from "Ollama is unreachable" — an
  // empty list caused by a connection failure should not look like a model
  // that was never pulled.
  const [ollamaEmbeddingUnreachable, setOllamaEmbeddingUnreachable] = useState(false)
  const [ollamaCaptionUnreachable, setOllamaCaptionUnreachable] = useState(false)
  const [saveError, setSaveError] = useState<string | null>(null)
  /** Cherry's dimension probe is running (save button shows a pending state). */
  const [saving, setSaving] = useState(false)
  const [probing, setProbing] = useState(false)
  const [processorChecking, setProcessorChecking] = useState(false)
  const [processorGeneration, setProcessorGeneration] = useState(0)
  const [processorCheckResult, setProcessorCheckResult] = useState<{ key: string; message: string } | null>(null)
  const [processorCheckError, setProcessorCheckError] = useState(false)
  // Admin usage dashboard. Loaded only for managers (the host route requires
  // `settings`), so ordinary readers never call the admin endpoint.
  const [usageOverview, setUsageOverview] = useState<UsageOverview | null>(null)
  const [usageSeries, setUsageSeries] = useState<UsageTimeseriesPoint[]>([])
  const [usageState, setUsageState] = useState<'loading' | 'ready' | 'error'>('loading')
  const [authEvents, setAuthEvents] = useState<KnowledgeAuthEvent[]>([])

  useEffect(() => {
    if (!canModels) return
    let cancelled = false
    void api.getModelSuggestions().then(result => { if (!cancelled) setSuggestions(result) }).catch(() => {})
    return () => { cancelled = true }
  }, [api, canModels])

  // Downloaded local models (Settings → Local Models): ready embedding
  // models feed the `local` embedding dropdown, ready rerankers the rerank
  // suggestions (as `local:` prefixed ids).
  useEffect(() => {
    if (!canModels) return
    let cancelled = false
    void api.listLocalModels().then(list => {
      if (cancelled) return
      setLocalUnavailable(false)
      const ready = list.filter(m => m.status === 'ready').map(m => ({ id: m.id, kind: m.kind as string }))
      setReadyLocalEmbeddings(ready.filter(m => m.kind === 'embedding').map(m => m.id))
      setReadyLocalRerankers(ready.filter(m => m.kind === 'reranking').map(m => m.id))
    }).catch(() => {
      if (cancelled) return
      setLocalUnavailable(true)
      setReadyLocalEmbeddings([])
      setReadyLocalRerankers([])
    })
    return () => { cancelled = true }
  }, [api, canModels])

  useEffect(() => {
    setDefaultReady(false)
    if (!canModels) return
    let cancelled = false
    void api.getLocalModelStatus(defaultEncoder, scope === 'base' ? base.id : undefined).then(status => {
      if (!cancelled) setDefaultReady(status.model === defaultEncoder && status.status === 'ready')
    }).catch(() => {})
    return () => { cancelled = true }
  }, [api, canModels, scope, base.id, defaultEncoder])

  // Installed Ollama models, per relevant base URL: the embedding picker
  // uses the embedding base URL, the captioning picker its own.
  const ollamaBaseFor = (field: 'embeddingBaseUrl' | 'imageCaptionBaseUrl'): string =>
    values[field].trim() || (scope === 'base' && globalConfig[field].trim()) || 'http://127.0.0.1:11434'

  // Resolve the default Ollama tag for display only. Discovery must
  // never change a populated base's encoder behind the operator's back.
  const modelChoices = (current: string, installed: readonly string[]) =>
    current && !installed.includes(current) && installed.includes(current + ':latest')
      ? [current, ...installed] : installed
  const embeddingChoices = modelChoices(values.embeddingModel, ollamaEmbeddingModels)
  const captionChoices = modelChoices(values.imageCaptionModel, ollamaCaptionModels)
  // A single placeholder keeps the saved ID visible even without a catalog.
  const fallbackOption = (current: string, choices: readonly string[], empty: string, unavailable: boolean) => {
    if (choices.includes(current)) return null
    const status = unavailable || !choices.length ? empty : ''
    const label = status
      ? (current.trim() ? current + ' — ' : '') + status
      : current.trim() ? current + t('staleModelSuffix') : t('selectModelPlaceholder')
    return <option value="">{label}</option>
  }


  useEffect(() => {
    setOllamaEmbeddingModels([])
    if (!canModels || values.embeddingProvider !== 'ollama') return
    let cancelled = false
    const base = ollamaBaseFor('embeddingBaseUrl')
    void api.listOllamaModels(base).then(({ models }) => {
      if (cancelled) return
      const names = models.map(m => m.name)
      setOllamaEmbeddingModels(names)
      setOllamaEmbeddingUnreachable(false)
    }).catch(() => {
      if (cancelled) return
      setOllamaEmbeddingModels([])
      setOllamaEmbeddingUnreachable(true)
    })
    return () => { cancelled = true }
  }, [api, canModels, scope, base.id, values.embeddingProvider, values.embeddingModel, values.embeddingBaseUrl, globalConfig.embeddingBaseUrl])
  useEffect(() => {
    setOllamaCaptionModels([])
    if (!canModels || values.imageCaptionProvider !== 'ollama') return
    let cancelled = false
    const base = ollamaBaseFor('imageCaptionBaseUrl')
    void api.listOllamaModels(base).then(({ models }) => {
      if (cancelled) return
      const names = models.map(m => m.name)
      setOllamaCaptionModels(names)
      setOllamaCaptionUnreachable(false)
    }).catch(() => {
      if (cancelled) return
      setOllamaCaptionModels([])
      setOllamaCaptionUnreachable(true)
    })
    return () => { cancelled = true }
  }, [api, canModels, scope, base.id, values.imageCaptionProvider, values.imageCaptionModel, values.imageCaptionBaseUrl, globalConfig.imageCaptionBaseUrl])

  useEffect(() => {
    if (!canManageShared) return
    // Older/partial embedders may not expose the admin usage surface yet.
    if (typeof api.usage !== 'function' || typeof api.usageTimeseries !== 'function') {
      setUsageState('error')
      return
    }
    let cancelled = false
    setUsageState('loading')
    void Promise.all([api.usage(), api.usageTimeseries(30)])
      .then(([overview, series]) => {
        if (cancelled) return
        setUsageOverview(overview)
        setUsageSeries(series)
        setUsageState('ready')
      })
      .catch(() => {
        if (!cancelled) setUsageState('error')
      })
    return () => { cancelled = true }
  }, [api, canManageShared])

  const [accountError, setAccountError] = useState('')
  const [updatingUser, setUpdatingUser] = useState(false)
  const toggleUser = async (userId: string, disabled: boolean): Promise<void> => {
    setAccountError('')
    setUpdatingUser(true)
    try {
      await api.setUserControls(userId, { disabled })
      try { setUsageOverview(await api.usage()) }
      catch { setUsageState('error') }
    } catch (error) {
      setAccountError(error instanceof Error ? error.message : String(error))
    } finally { setUpdatingUser(false) }
  }

  useEffect(() => {
    if (!canManageShared || typeof api.authEvents !== 'function') return
    let cancelled = false
    void api.authEvents().then(list => { if (!cancelled) setAuthEvents(list) }).catch(() => {})
    return () => { cancelled = true }
  }, [api, canManageShared])

  const listId = (kind: 'embedding' | 'local' | 'rerank'): string => `kb-${kind}-models-${scope === 'base' ? base.id : 'global'}`

  useEffect(() => {
    setLocalStatus(null)
    if (!canModels || values.embeddingProvider !== 'local') return
    const model = values.embeddingModel.trim() || defaultEncoder
    return watchLocalModel(api, model, scope === 'base' ? base.id : undefined, setLocalStatus)
  }, [api, canModels, values.embeddingProvider, values.embeddingModel, scope, base.id, defaultEncoder])

  // Switching scopes drops unsaved edits on purpose: the two forms describe
  // different rows (base overrides vs. global defaults), so carrying a
  // half-edited value across could apply it to the wrong one.
  const switchScope = (next: 'base' | 'global'): void => {
    if (saving || next === scope) return
    setScope(next)
    setProcessorGeneration(n => n + 1)
    setDraft(undefined)
    setEdits({})
    setShared(base.config?.shared === true)
    setSaveError(null)
  }

  const dirty = changedKeys.length > 0
    || (scope === 'base' && canManageShared && shared !== (base.config?.shared === true))
  const processorKeys = ['documentProcessorProvider', 'mineruLocalUrl', 'mineruLocalApiKey', 'mineruTier'] as const
  const processorDirty = processorKeys.some(key => changedKeys.includes(key))
  const processorKey = JSON.stringify([base.id, scope, processorGeneration, initial.documentProcessorProvider, initial.mineruLocalUrl, initial.mineruTier])
  const checkProcessor = async (): Promise<void> => {
    setProcessorChecking(true)
    setProcessorCheckResult(null)
    try {
      const result = await api.checkProcessor(base.id)
      setProcessorCheckError(false)
      setProcessorCheckResult({ key: processorKey, message: `${t('processorCheckSuccess')} · MinerU ${result.version} · ${result.tiers.join(', ')}` })
    } catch (error) {
      setProcessorCheckError(true)
      setProcessorCheckResult({ key: processorKey, message: error instanceof Error ? error.message : String(error) })
    } finally {
      setProcessorChecking(false)
    }
  }

  // Cherry semantics: switching the embedding model of a NON-EMPTY base that
  // already HAS vectors is refused by the host (the user must rebuild via
  // 重建知识库). Warn BEFORE the user saves, so a refused save never reads
  // as "my selection did nothing".
  const embeddingChanged = values.embeddingProvider !== initial.embeddingProvider
    || values.embeddingModel !== initial.embeddingModel
  const modelId = (config: KnowledgeConfig) => config.embeddingModel.trim() || (config.embeddingProvider === 'local' ? defaultEncoder : '')
  // A saved blank local ID follows the runtime default. Keep an unfilled
  // choice blank when the user has just switched providers.
  const localSelection = embeddingChanged ? values.embeddingModel : modelId(values)
  const endpoint = (config: KnowledgeConfig) => encoderAddress({ ...config,
    embeddingBaseUrl: config.embeddingBaseUrl.trim() || (scope === 'base' ? globalConfig.embeddingBaseUrl : '') })
  const encoderChanged = values.embeddingProvider !== initial.embeddingProvider || modelId(values) !== modelId(initial)
    || (initial.embeddingProvider !== 'local' && endpoint(values) !== endpoint(initial))
  const needsRebuild = encoderChanged && initial.embeddingProvider !== 'none' && !!modelId(initial) && (base.documentCount ?? 0) > 0
  const configError = (error: unknown) => {
    const { code, message } = (error as { code?: string; message?: unknown } | null) ?? {}
    if (code === 'embedding_rebuild') {
      if (scope === 'global') {
        return (typeof message === 'string' ? message : t('embeddingSwitchWarning')) + ' ' + t('embeddingInheritedWarning')
      }
      return t('embeddingSwitchWarning')
    }
    if (code === 'embedding_busy') return t('embeddingBusy')
    if (code === 'embedding_source_missing') return t('embeddingSourceMissing')
    return error instanceof Error ? error.message : String(error)
  }

  const patch = (p: Partial<KnowledgeConfig>): void => {
    if (processorKeys.some(key => key in p)) setProcessorGeneration(n => n + 1)
    setEdits(prev => ({ ...prev, ...p }))
  }

  const inheritKey = (field: MaskedKey) => scope === 'base' && (
    <button type="button" style={style.button} disabled={busy || edits[field] === ''}
      onClick={() => patch({ [field]: '' })}>
      {t(edits[field] === '' ? 'inheritPending' : 'inheritApiKey')}
    </button>
  )

  const numberField = (key: NumericSetting, fallback?: number) => ({
    value: draft?.key === key ? draft.raw : current[key] ?? fallback,
    onChange: (event: { target: { value: string } }) => setDraft({ key, raw: event.target.value }),
    onBlur: () => {
      if (draft?.key !== key) return
      setEdits(edits)
      setDraft(undefined)
    },
  })
  const clearSaved = () => {
    setEdits(previous => remainingEdits(previous, edits))
    setDraft(previous => previous === draft ? undefined : previous)
  }

  const saveScope = async (): Promise<void> => {
    setSaveError(null)
    // Cherry's dimension probe: before saving a changed embedding config, embed
    // a probe text so a wrong-dimension or unavailable model fails the save up
    // front instead of surfacing later at import time (the host re-checks on
    // every embed and would refuse mid-import).
    // A blank model would clear a base override and inherit an unrelated
    // encoder, even though a dimension probe may use a provider default.
    const captionChanged = values.imageCaptionProvider !== initial.imageCaptionProvider
      || values.imageCaptionModel !== initial.imageCaptionModel
    if (embeddingChanged && values.embeddingProvider !== 'none' && !values.embeddingModel.trim()) {
      setSaveError(t('embeddingModel') + ' · ' + t('selectModelPlaceholder'))
      return
    }
    if (captionChanged && values.imageCaptionProvider !== 'off' && !values.imageCaptionModel.trim()) {
      setSaveError(t('imageCaptionHint') + ' · ' + t('selectModelPlaceholder'))
      return
    }
    const endpointChanged = changedKeys.includes('embeddingBaseUrl')
    if (values.embeddingProvider === 'openai' && (embeddingChanged || endpointChanged) &&
        !(values.embeddingBaseUrl.trim() || (scope === 'base' && globalConfig.embeddingBaseUrl.trim()))) {
      setSaveError(t('dimensionProbeFailed') + ' · ' + t('embeddingBaseUrl'))
      return
    }
    if (canModels && (embeddingChanged || endpointChanged) && values.embeddingProvider !== 'none') {
      setProbing(true)
      try {
        const dimensions = await api.probeEmbeddingDimensions({
          provider: values.embeddingProvider,
          ...(scope === 'base' ? { baseId: base.id } : {}),
          ...(changedKeys.includes('embeddingBaseUrl') ? { baseUrl: values.embeddingBaseUrl } : {}),
          model: values.embeddingModel,
          ...(changedKeys.includes('embeddingApiKey') ? (scope === 'base' && !values.embeddingApiKey.trim()
            ? { inheritApiKey: true } : { apiKey: values.embeddingApiKey }) : {}),
        })
        if (!Number.isFinite(dimensions) || dimensions <= 0) {
          throw new Error('embedding returned an invalid dimension')
        }
      } catch (err) {
        setProbing(false)
        setSaveError(`${t('dimensionProbeFailed')}: ${err instanceof Error ? err.message : String(err)}`)
        return
      }
      setProbing(false)
    }
    if (scope === 'global') {
      // Global defaults are a merged override row: send only what changed, so
      // unrelated overrides (and other settings that share the same domain
      // slot) stay exactly as they are.
      const patch: Record<string, unknown> = {}
      for (const key of changedKeys) patch[key] = savedValue(key)
      try {
        const next = await api.setConfig(patch as Partial<KnowledgeConfig>)
        if (typeof window !== 'undefined' && typeof CustomEvent === 'function') {
          window.dispatchEvent(new CustomEvent(WORKING_CONFIG_EVENT, {
            detail: { collapseWorking: next.collapseWorking === true },
          }))
        }
        clearSaved()
        await onSaved()
      } catch (err) {
        setSaveError(configError(err))
      }
      return
    }
    const overrides: BaseConfig = {}
    for (const key of changedKeys) {
      const value = savedValue(key)
      const inherited = key === 'chunkSeparator' ? decodeSeparator(globalConfig.chunkSeparator) : globalConfig[key]
      // A string field set back to its global value clears the override.
      ;(overrides as Record<string, unknown>)[key] = value === inherited && typeof value === 'string' ? '' : value
    }
    if (canManageShared && shared !== (base.config?.shared === true)) overrides.shared = shared
    try {
      await api.updateBase(base.id, { config: overrides })
      if (processorDirty) setProcessorGeneration(n => n + 1)
      clearSaved()
      await onSaved()
    } catch (err) {
      // The host refuses switching an already-configured embedding model on a
      // non-empty base (Cherry's restore route) — surface that guidance.
      setSaveError(configError(err))
    }
  }

  const save = async (): Promise<void> => {
    if (saving) return
    setSaving(true)
    try { await saveScope() } finally { setSaving(false) }
  }

  // Hybrid and Auto may fall back to vector-only scores.
  const usesThreshold = values.rerankModel.trim() !== '' || values.searchMode !== 'lexical'

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 16, minHeight: 0 }}>
      <div style={{ ...style.card, flex: 1, overflowY: 'auto' }} className="kb-scroll kb-rag-config">
        <div role="group" aria-label={t('settings')} style={{ display: 'flex', gap: 8, marginBottom: 8 }}>
          {(['base', 'global'] as const).map(item => (
            <button
              key={item}
              type="button"
              style={{ ...style.button, ...(scope === item ? { color: C.accent, borderColor: C.accent, background: accentSoft } : {}) }}
              disabled={saving}
              onClick={() => switchScope(item)}
            >
              {t(item === 'base' ? 'scopeBase' : 'scopeGlobal')}
            </button>
          ))}
        </div>
        <div style={{ ...style.hint, marginTop: 0, marginBottom: 16, lineHeight: 1.6 }}>
          {scope === 'base' ? t('scopeBaseHint') : t('scopeGlobalHint')}
        </div>
        {scope === 'base' && (
          <div style={{ ...style.hint, marginTop: 0, marginBottom: 16, lineHeight: 1.6 }}>
            {t('effectiveConfig')}: {t(EMBEDDING_PROVIDER_LABEL[baseInitial.embeddingProvider])}
            {modelId(baseInitial) !== '' ? ` · ${modelId(baseInitial)}` : ''}
            {' · '}{t('searchMode')}: {t(SEARCH_MODE_LABEL[baseInitial.searchMode])}
            {' · '}{t('threshold')}: {baseInitial.similarityThreshold.toFixed(2)}
          </div>
        )}
        {scope === 'base' && canManageShared && (
          <label style={{
            display: 'flex', alignItems: 'flex-start', gap: 8, padding: '10px 0 14px',
            borderBottom: `1px solid ${C.border}`, marginBottom: 14, cursor: 'pointer',
          }}>
            <input
              type="checkbox"
              checked={shared} disabled={saving || busy}
              style={{ marginTop: 2 }}
              onChange={event => setShared(event.target.checked)}
            />
            <span>
              <span style={{ fontSize: 13, fontWeight: 600, color: C.text }}>{t('availableToEveryone')}</span>
              <span style={{ display: 'block', fontSize: 11.5, color: C.muted, lineHeight: 1.5 }}>{t('sharedHint')}</span>
            </span>
          </label>
        )}
        {/* 文档处理 */}
        <Section title={t('docProcessing')} hint={t('docProcessingHint')}>
          <select
            style={style.input}
            value={values.documentProcessorProvider}
            aria-label={t('docProcessing')}
            onChange={(e) => { patch({ documentProcessorProvider: e.target.value as KnowledgeConfig['documentProcessorProvider'] }); setProcessorCheckResult(null) }}
          >
            <option value="builtin">{t('processorBuiltin')}</option>
            <option value="mineru-local">{t('mineruLocalOption')}</option>
            <option value="mineru">{t('mineruOption')}</option>
          </select>
          {values.documentProcessorProvider === 'mineru' && (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 12, marginTop: 12 }}>
              <input
                style={style.input}
                type="password"
                placeholder="MinerU API Key"
                value={values.mineruApiKey}
                onChange={(e) => patch({ mineruApiKey: e.target.value })}
              />
              {inheritKey('mineruApiKey')}
              <input
                style={style.input}
                placeholder={t('mineruHostPlaceholder')}
                value={values.mineruApiHost}
                onChange={(e) => patch({ mineruApiHost: e.target.value })}
              />
              <div style={{ fontSize: 13, color: C.muted, lineHeight: 1.6 }}>
                {t('processorMineruDesc')}
              </div>
            </div>
          )}
          {values.documentProcessorProvider === 'mineru-local' && (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 12, marginTop: 12 }}>
              <label style={{ display: 'block', fontSize: 13, lineHeight: 1.5 }}>{t('mineruLocalUrl')}
                <input style={{ ...style.input, marginTop: 6 }} value={values.mineruLocalUrl ?? 'http://127.0.0.1:8000'} onChange={e => patch({ mineruLocalUrl: e.target.value })} spellCheck={false} />
              </label>
              <label style={{ display: 'block', fontSize: 13, lineHeight: 1.5 }}>{t('mineruLocalKey')}
                <input style={{ ...style.input, marginTop: 6 }} type="password" autoComplete="new-password" value={values.mineruLocalApiKey ?? ''} onChange={e => patch({ mineruLocalApiKey: e.target.value })} />
                {inheritKey('mineruLocalApiKey')}
              </label>
              <label style={{ display: 'block', fontSize: 13, lineHeight: 1.5 }}>{t('mineruTier')}
                <select style={{ ...style.input, marginTop: 6 }} value={values.mineruTier ?? 'basic'} onChange={e => patch({ mineruTier: e.target.value as KnowledgeConfig['mineruTier'] })}>
                  <option value="flash">{t('mineruFlash')}</option><option value="basic">{t('mineruBasic')}</option>
                  <option value="standard">{t('mineruStandard')}</option><option value="advanced">{t('mineruAdvanced')}</option>
                </select>
              </label>
              <div style={{ fontSize: 13, color: C.muted, lineHeight: 1.6 }}>{t('mineruLocalDesc')} <a href="https://github.com/opendatalab/MinerU/blob/mineru-4.0.6-released/LICENSE.md" target="_blank" rel="noreferrer">MinerU license</a></div>
              {scope === 'base' && (
                <>
                  <button type="button" style={style.button} disabled={!canModels || busy || processorChecking || processorDirty} onClick={() => void checkProcessor()}>{t(processorChecking ? 'processorChecking' : 'processorCheck')}</button>
                  <div style={{ fontSize: 13, color: C.muted }}>{t('processorCheckSaved')}</div>
                  {!processorDirty && processorCheckResult?.key === processorKey && <div role="status" style={{ fontSize: 12, color: processorCheckError ? C.danger : C.success }}>{processorCheckResult.message}</div>}
                </>
              )}
            </div>
          )}
          <FieldRow label={t('processingTimeout')}>
            <input type="number" style={style.input} {...settingLimits.documentProcessingTimeoutMs} step={1000} {...numberField('documentProcessingTimeoutMs', 1_800_000)} />
          </FieldRow>
          <FieldRow label={t('importConcurrency')} hint={t('importConcurrencyHint')}>
            <input
              type="number"
              style={{ ...style.input, width: 100 }}
              {...settingLimits.importConcurrency}
              step={1}
              aria-label={t('importConcurrency')}
              {...numberField('importConcurrency', 2)}
            />
          </FieldRow>
          <FieldRow label={t('structuredChunking')} hint={t('structuredChunkingHint')}>
            <Switch checked={values.structuredChunking ?? true} onChange={v => patch({ structuredChunking: v })} />
          </FieldRow>
          {/* 图表描述（VLM） */}
          <div style={{ display: 'flex', flexDirection: 'column', gap: 12, marginTop: 16 }}>
            <div style={{ fontSize: 13, color: C.muted, lineHeight: 1.6 }}>{t('imageCaptionHint')}</div>
            <select
              style={style.input}
              value={values.imageCaptionProvider}
              onChange={(e) => {
                const provider = e.target.value as 'off' | 'openai' | 'ollama'
                if (provider === 'ollama') {
                  // Don't carry a leftover openai model name into the Ollama
                  // dropdown; auto-pick the first installed vision model.
                  const next = captionChoices.includes(values.imageCaptionModel)
                    ? values.imageCaptionModel
                    : (captionChoices[0] ?? '')
                  patch({ imageCaptionProvider: provider, imageCaptionModel: next })
                } else {
                  patch({ imageCaptionProvider: provider, ...(provider === 'openai' && { imageCaptionModel: '' }) })
                }
              }}
            >
              <option value="off">{t('imageCaptionOff')}</option>
              <option value="openai">{t('imageCaptionOpenAI')}</option>
              <option value="ollama">{t('imageCaptionOllama')}</option>
            </select>
            {values.imageCaptionProvider !== 'off' && (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                {values.imageCaptionProvider === 'ollama' && canModels ? (
                  <select
                    style={style.input}
                    value={captionChoices.includes(values.imageCaptionModel) ? values.imageCaptionModel : ''}
                    onChange={(e) => { if (e.target.value !== '') patch({ imageCaptionModel: e.target.value }) }}
                  >
                    {fallbackOption(values.imageCaptionModel, captionChoices, ollamaCaptionUnreachable ? t('ollamaUnreachable') : t('noOllamaModels'), ollamaCaptionUnreachable)}
                    {captionChoices.map(name => <option key={name} value={name}>{name}</option>)}
                  </select>
                ) : (
                  <input
                    style={style.input}
                    placeholder={t('visionModelPlaceholder')}
                    value={values.imageCaptionModel}
                    onChange={(e) => patch({ imageCaptionModel: e.target.value })}
                  />
                )}
                <input
                  style={style.input}
                  placeholder={values.imageCaptionProvider === 'ollama'
                    ? t('captionBaseUrlOllamaPlaceholder')
                    : t('captionBaseUrlPlaceholder')}
                  value={values.imageCaptionBaseUrl}
                  onChange={(e) => patch({ imageCaptionBaseUrl: e.target.value })}
                />
                {values.imageCaptionProvider === 'openai' && (
                  <>
                    <input
                      style={style.input}
                      type="password"
                      placeholder="API Key"
                      value={values.imageCaptionApiKey}
                      onChange={(e) => patch({ imageCaptionApiKey: e.target.value })}
                    />
                    {inheritKey('imageCaptionApiKey')}
                  </>
                )}
              </div>
            )}
          </div>
          {/* Managed OCR is machine-wide, so it belongs to the global
              defaults rather than a per-base override. */}
          {scope === 'global' && <OcrInstallCard api={api} t={t} compact />}
        </Section>

        {/* 嵌入模型 */}
        <Section title={t('embeddingProvider')} hint={t('perBaseHint')}>
          <select
            style={style.input}
            value={values.embeddingProvider}
            onChange={(e) => {
              const provider = e.target.value as EmbeddingProvider
              if (provider === 'local') {
                // Keep the current model only when it is actually a
                // downloaded local model; otherwise auto-pick the first
                // ready one (or leave it unset). Never inject a default name
                // the user has not downloaded — that made the dropdown show
                // a model that does not exist.
                const next = readyLocalEmbeddings.includes(values.embeddingModel)
                  ? values.embeddingModel
                  : (readyLocalEmbeddings[0] ?? '')
                patch({ embeddingProvider: provider, embeddingModel: next })
              } else if (provider === 'ollama') {
                // Same for Ollama: a leftover name from another provider
                // (e.g. a local model id) must not appear in the Ollama
                // dropdown as if it were installed there.
                const next = embeddingChoices.includes(values.embeddingModel)
                  ? values.embeddingModel
                  : (embeddingChoices[0] ?? '')
                // Auto-fill the well-known local Ollama endpoint so a user
                // creating a fresh base does not retype http://127.0.0.1:11434
                // every time (the model name is already auto-picked).
                const nextBase = values.embeddingBaseUrl.trim() === ''
                  ? 'http://127.0.0.1:11434'
                  : values.embeddingBaseUrl
                patch({ embeddingProvider: provider, embeddingModel: next, embeddingBaseUrl: nextBase })
              } else {
                // OpenAI-compatible endpoints have their own model IDs.
                patch({ embeddingProvider: provider, ...(provider === 'openai' && { embeddingModel: '' }) })
              }
            }}
          >
            <option value="none">{t('providerNone')}</option>
            <option value="openai">{t('providerOpenAI')}</option>
            <option value="ollama">{t('providerOllama')}</option>
            <option value="local">{t('providerLocal')}</option>
          </select>
          {values.embeddingProvider === 'local' && (
            <div style={{ marginTop: 10 }}>
              <label style={style.label}>{t('embeddingModel')}</label>
              {!canModels ? (
                <input style={style.input} aria-label={t('embeddingModel')} value={values.embeddingModel} onChange={e => patch({ embeddingModel: e.target.value })} />
              ) : <select
                style={style.input}
                value={readyLocalEmbeddings.includes(localSelection) ? localSelection : ''}
                onChange={(e) => { if (e.target.value !== '') patch({ embeddingModel: e.target.value }) }}
              >
                {fallbackOption(localSelection, readyLocalEmbeddings, localUnavailable ? t('pipelineUnavailable') : t('noLocalModelsReady'), localUnavailable)}
                {readyLocalEmbeddings.map(id => <option key={id} value={id}>{id}</option>)}
              </select>}
              {localStatus !== null && (
                <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginTop: 8, fontSize: 12 }}>
                  {localStatus.status === 'downloading' && (
                    <>
                      <span className="kb-spinner" style={style.spinner} />
                      <span style={{ color: C.accent }}>{t('localModelDownloading')} {Math.floor(localStatus.progress)}%</span>
                      <div style={{ flex: 1, height: 4, borderRadius: 2, background: C.surface2 }}>
                        <div style={{ width: `${localStatus.progress}%`, height: 4, borderRadius: 2, background: C.accent }} />
                      </div>
                    </>
                  )}
                  {(localStatus.status === 'ready' || localStatus.runtimeState === 'loading' || localStatus.runtimeState === 'error') && (
                    <ModelRuntimeStatus model={localStatus} t={t} />
                  )}
                  {localStatus.status === 'error' && (
                    <span style={{ color: C.danger }} title={localStatus.message}>✕ {t('localModelError')}</span>
                  )}
                  {localStatus.status === 'idle' && localStatus.runtimeState !== 'loading' && localStatus.runtimeState !== 'error' && (
                    <span style={{ color: C.muted }}>{t('localModelHint')}</span>
                  )}
                </div>
              )}
            </div>
          )}
          {values.embeddingProvider === 'ollama' && (
            <div style={{ display: 'flex', gap: 10, marginTop: 10, flexWrap: 'wrap' }}>
              <div style={{ flex: '1 1 220px', minWidth: 0 }}>
                <label style={style.label}>{t('embeddingModel')}</label>
                {!canModels ? (
                  <input style={style.input} aria-label={t('embeddingModel')} value={values.embeddingModel} onChange={e => patch({ embeddingModel: e.target.value })} />
                ) : <select
                  style={style.input}
                  value={embeddingChoices.includes(values.embeddingModel) ? values.embeddingModel : ''}
                  onChange={(e) => { if (e.target.value !== '') patch({ embeddingModel: e.target.value }) }}
                >
                  {fallbackOption(values.embeddingModel, embeddingChoices, ollamaEmbeddingUnreachable ? t('ollamaUnreachable') : t('noOllamaModels'), ollamaEmbeddingUnreachable)}
                  {embeddingChoices.map(name => <option key={name} value={name}>{name}</option>)}
                </select>}
              </div>
              <div style={{ flex: '1 1 220px', minWidth: 0 }}>
                <label style={style.label}>{t('embeddingBaseUrl')}</label>
                <input style={style.input} value={values.embeddingBaseUrl} onChange={(e) => patch({ embeddingBaseUrl: e.target.value })} />
              </div>
            </div>
          )}
          {values.embeddingProvider === 'openai' && (
            <>
              <div style={{ display: 'flex', gap: 10, marginTop: 10, flexWrap: 'wrap' }}>
                <div style={{ flex: '1 1 220px', minWidth: 0 }}>
                  <label style={style.label}>{t('embeddingModel')}</label>
                  <input
                    list={listId('embedding')}
                    style={style.input}
                    value={values.embeddingModel}
                    onChange={(e) => patch({ embeddingModel: e.target.value })}
                  />
                </div>
                <div style={{ flex: '1 1 220px', minWidth: 0 }}>
                  <label style={style.label}>{t('embeddingBaseUrl')}</label>
                  <input style={style.input} value={values.embeddingBaseUrl} onChange={(e) => patch({ embeddingBaseUrl: e.target.value })} />
                </div>
              </div>
              <div style={{ marginTop: 10 }}>
                <label style={style.label}>{t('embeddingApiKey')}</label>
                <input
                  style={style.input}
                  type="password" autoComplete="new-password"
                  value={values.embeddingApiKey ?? ''}
                  onChange={(e) => patch({ embeddingApiKey: e.target.value })}
                />
                {inheritKey('embeddingApiKey')}
              </div>
            </>
          )}
          {values.embeddingProvider !== 'none' && (
            <div style={{ marginTop: 10 }}>
              <label style={style.label} htmlFor={`embedding-batch-${base.id}`}>{t('batchSize')}</label>
              <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
                <input
                  id={`embedding-batch-${base.id}`}
                  style={{ ...style.input, width: 100 }}
                  type="number" {...settingLimits.embeddingBatchSize} step={1}
                  {...numberField('embeddingBatchSize')}
                />
                {[1, 4, 8].map(size => (
                  <button key={size} type="button" style={style.button} onClick={() => patch({ embeddingBatchSize: size })}>{size}</button>
                ))}
              </div>
              <div style={style.hint}>{t('embeddingBatchHint')}</div>
              {values.embeddingProvider === 'local' && (
                <div style={style.hint}>{t('embeddingEffectiveBatch')}: {Math.min(values.embeddingBatchSize, 8)} / {Math.min(values.embeddingBatchSize, 128)}</div>
              )}
            </div>
          )}
          {scope === 'base' && needsRebuild && (
            <div style={{ marginTop: 10 }}>
              <div style={style.warningHint}>{t('embeddingSwitchWarning')}</div>
            </div>
          )}
        </Section>

        {/* 重排模型 */}
        <Section title={t('rerankModel')} hint={t('rerankHint')}>
          <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap' }}>
            <div style={{ flex: '1 1 220px', minWidth: 0 }}>
              <label style={style.label}>{t('modelLabel')}</label>
              <input
                list={listId('rerank')}
                style={style.input}
                value={values.rerankModel}
                onChange={(e) => patch({ rerankModel: e.target.value })}
              />
            </div>
            <div style={{ flex: '1 1 220px', minWidth: 0 }}>
              <label style={style.label}>{t('rerankBaseUrl')}</label>
              <input style={style.input} value={values.rerankBaseUrl} onChange={(e) => patch({ rerankBaseUrl: e.target.value })} />
            </div>
          </div>
          <div style={{ marginTop: 10 }}>
            <label style={style.label}>{t('rerankApiKey')}</label>
            <input
              style={style.input}
              type="password" autoComplete="new-password"
              value={values.rerankApiKey ?? ''}
              onChange={(e) => patch({ rerankApiKey: e.target.value })}
            />
            {inheritKey('rerankApiKey')}
          </div>
          <div style={{ marginTop: 10 }}>
            <label style={style.label}>{t('rerankCandidates')}
              <input aria-label={t('rerankCandidates')} type="number" style={style.input}
                {...settingLimits.rerankCandidates} step={1} {...numberField('rerankCandidates', 0)} />
            </label>
            <div style={style.hint}>{t('rerankCandidatesHint')}</div>
          </div>
          {values.rerankModel.startsWith('local:') && (
            <div style={{ marginTop: 10 }}>
              <label style={style.label}>{t('localRerankTimeoutMs')}</label>
              <input
                style={style.input}
                type="number"
                {...settingLimits.localRerankTimeoutMs}
                step={5_000}
                {...numberField('localRerankTimeoutMs')}
              />
              <div style={style.hint}>{t('localRerankTimeoutHint')}</div>
            </div>
          )}
        </Section>

        <section aria-label={t('retrievalTuning')} style={{ marginBottom: 20, padding: '18px 18px 4px', border: `1px solid ${C.border}`, borderRadius: 14, background: C.surface2 }}>
          <h3 style={{ fontSize: 15, fontWeight: 600, margin: '0 0 18px', color: C.text }}>{t('retrievalTuning')}</h3>
          <Section title={t('searchMode')} hint={t('searchModeHint')}>
            <select
              style={style.input}
              value={values.searchMode}
              onChange={(e) => patch({ searchMode: e.target.value as SearchMode })}
            >
              {(['auto', 'hybrid', 'vector', 'lexical'] as const).map(mode => (
                <option key={mode} value={mode}>{t(SEARCH_MODE_LABEL[mode])}</option>
              ))}
            </select>
          </Section>
          {/* Top K + 阈值 */}
          <Section title={t('topK')} hint={t('topKHint')}>
            <Slider
              value={values.topK}
              {...settingLimits.topK}
              step={1}
              onChange={(v) => patch({ topK: v })}
              minLabel="1"
              maxLabel="50"
              format={(v) => String(v)}
            />
          </Section>
          {usesThreshold && (
            <Section title={t('threshold')} hint={t('thresholdHint')}>
              <Slider
                value={values.similarityThreshold}
                {...settingLimits.similarityThreshold}
                step={0.01}
                onChange={(v) => patch({ similarityThreshold: v })}
                minLabel="0.00"
                maxLabel="1.00"
                format={(v) => v.toFixed(2)}
              />
            </Section>
          )}

          {/* 上下文拼接 */}
          <Section title={t('siblingChunks')} hint={t('siblingChunksHint')}>
            <Slider
              value={values.siblingChunks}
              {...settingLimits.siblingChunks}
              step={1}
              onChange={(v) => patch({ siblingChunks: v })}
              minLabel="0"
              maxLabel="3"
              format={(v) => String(v)}
            />
          </Section>
        </section>

        {/* 用量（管理员） */}
        {canManageShared && (
          <Section title={t('usage')} hint={t('usageHint')}>
            {accountError && <div role="alert" style={style.error}>{accountError}</div>}
            {usageState === 'loading' && <div style={style.empty}>{t('usageLoading')}</div>}
            {usageState === 'error' && <div style={style.error}>{t('usageLoadFailed')}</div>}
            {usageState === 'ready' && usageOverview !== null && usageBody(usageOverview, usageSeries, t, toggleUser, updatingUser, props.currentUserId)}
            {authEvents.length > 0 && (
              <div style={{ marginTop: 18 }}>
                <h3 style={{ fontSize: 14, fontWeight: 600, margin: '0 0 8px', color: C.text }}>{t('usageSignIns')}</h3>
                {authEvents.slice(0, 10).map(event => (
                  <div key={`${event.userId}-${event.at}-${event.detail}`} style={{ padding: '7px 9px', marginBottom: 5, borderRadius: 7, fontSize: 12, color: C.text, border: `1px solid ${C.border}` }}>
                    <strong>{event.userId}</strong> · {t(event.ok ? 'usageSignedIn' : 'usageFailed')} · {event.detail}
                    <div style={{ color: C.muted, fontSize: 11.5 }}>{new Date(event.at).toLocaleString()}</div>
                  </div>
                ))}
              </div>
            )}
          </Section>
        )}

        {/* 高级设置 */}
        <div style={{ borderTop: `1px solid ${C.border}`, paddingTop: 8 }}>
          <button style={style.accordionHeader} onClick={() => setAdvancedOpen(v => !v)}>
            <span>{t('advancedSettings')}</span>
            <span style={{ color: C.muted, fontSize: 12 }}>{advancedOpen ? '▾' : '▸'}</span>
          </button>
          {advancedOpen && (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 12, paddingTop: 4 }}>
              <FieldRow label={t('smartChunk')} hint={t('smartChunkHint')}>
                <Switch checked={values.smartChunk} onChange={(v) => patch({ smartChunk: v })} />
              </FieldRow>
              <FieldRow label={t('semanticChunk')} hint={t('semanticChunkHint')}>
                <Switch checked={values.semanticChunk} onChange={(v) => patch({ semanticChunk: v })} />
              </FieldRow>
              {values.semanticChunk && (
                <FieldRow label={t('semanticChunkThreshold')} hint={t('semanticChunkThresholdHint')}>
                  <input
                    style={{ ...style.input, width: 100 }}
                    type="number"
                    {...settingLimits.semanticChunkThreshold}
                    step={0.05}
                    {...numberField('semanticChunkThreshold')}
                  />
                </FieldRow>
              )}
              <FieldRow label={t('chunkTokenLimit')} hint={t('chunkTokenLimitHint')}>
                <input
                  style={{ ...style.input, width: 100 }}
                  type="number"
                  {...settingLimits.chunkTokenLimit}
                  {...numberField('chunkTokenLimit')}
                />
              </FieldRow>
              <FieldRow label={t('conflictStrategy')} hint={t('conflictStrategyHint')}>
                <select
                  style={{ ...style.input, width: 140 }}
                  value={values.conflictStrategy}
                  onChange={(e) => patch({ conflictStrategy: e.target.value as 'keep' | 'replace' | 'rename' })}
                >
                  <option value="rename">{t('conflictRename')}</option>
                  <option value="replace">{t('conflictReplace')}</option>
                  <option value="keep">{t('conflictKeep')}</option>
                </select>
              </FieldRow>
              <FieldRow label={t('urlRefreshHours')} hint={t('urlRefreshHoursHint')}>
                <input
                  style={{ ...style.input, width: 100 }}
                  type="number"
                  {...settingLimits.urlRefreshHours}
                  {...numberField('urlRefreshHours')}
                />
              </FieldRow>
              <FieldRow label={t('resumeInterrupted')} hint={t('resumeInterruptedHint')}>
                <input
                  type="checkbox"
                  checked={values.resumeInterruptedOnStartup}
                  onChange={(e) => patch({ resumeInterruptedOnStartup: e.target.checked })}
                />
              </FieldRow>
              <FieldRow label={t('autoRetrieve')} hint={t('autoRetrieveHint')}>
                <input
                  type="checkbox"
                  checked={values.autoRetrieve}
                  onChange={(e) => patch({ autoRetrieve: e.target.checked })}
                />
              </FieldRow>
              {scope === 'global' && <>
                <FieldRow label={t('researchPlacement')} hint={t('researchPlacementHint')}>
                  <select disabled={values.researchIndexerOnly} style={style.input} aria-label={t('researchPlacement')} value={values.researchPlacement ?? 'indexer'}
                    onChange={e => patch({ researchPlacement: e.target.value === 'harness' ? 'harness' : 'indexer' })}>
                    <option value="indexer">{t('researchIndexer')}</option>
                    <option value="harness">{t('researchHarness')}</option>
                  </select>
                </FieldRow>
                {values.researchPlacement === 'harness' &&
                  <FieldRow label={t('researchDisconnect')} hint={t('researchDisconnectHint')}>
                    <input type="number" style={style.input} aria-label={t('researchDisconnect')} min={0} max={300}
                      value={values.researchDisconnectSeconds ?? 15}
                      onChange={e => patch({ researchDisconnectSeconds: Math.min(300, Math.max(0, Math.trunc(Number(e.target.value)))) })} />
                  </FieldRow>}
              </>}
              <FieldRow label={t('autoRetrieveMode')} hint={t('autoRetrieveModeHint')}>
                <select
                  style={style.input}
                  aria-label={t('autoRetrieveMode')}
                  value={values.autoRetrieveMode ?? 'every'}
                  onChange={(e) => patch({ autoRetrieveMode: e.target.value as 'first' | 'every' | 'manual' })}
                >
                  <option value="every">{t('autoRetrieveEvery')}</option>
                  <option value="first">{t('autoRetrieveFirst')}</option>
                  <option value="manual">{t('autoRetrieveManual')}</option>
                </select>
              </FieldRow>
              <FieldRow label={t('acknowledgeFirst')} hint={t('acknowledgeFirstHint')}>
                <input
                  type="checkbox"
                  aria-label={t('acknowledgeFirst')}
                  checked={values.acknowledgeFirst === true}
                  onChange={(e) => patch({ acknowledgeFirst: e.target.checked })}
                />
              </FieldRow>
              {scope === 'global' && (
                <FieldRow label={t('autoRetrieveCitation')} hint={t('autoRetrieveCitationHint')}>
                  <input
                    type="checkbox"
                    aria-label={t('autoRetrieveCitation')}
                    checked={values.autoRetrieveCitation !== false}
                    onChange={(e) => patch({ autoRetrieveCitation: e.target.checked })}
                  />
                </FieldRow>
              )}
              <FieldRow label={t('autoRetrieveWeight')} hint={t('autoRetrieveWeightHint')}>
                <input
                  style={{ ...style.input, width: 100 }}
                  type="number"
                  {...settingLimits.autoRetrieveWeight}
                  {...numberField('autoRetrieveWeight')}
                />
              </FieldRow>
              <FieldRow label={t('injectUsagePrompt')} hint={t('injectUsagePromptHint')}>
                <input
                  type="checkbox"
                  aria-label={t('injectUsagePrompt')}
                  checked={values.injectUsagePrompt !== false}
                  onChange={(e) => patch({ injectUsagePrompt: e.target.checked })}
                />
              </FieldRow>
              {scope === 'global' && (
                <FieldRow label={t('collapseWorking')} hint={t('collapseWorkingHint')}>
                  <input
                    type="checkbox"
                    aria-label={t('collapseWorking')}
                    checked={values.collapseWorking === true}
                    onChange={(e) => patch({ collapseWorking: e.target.checked })}
                  />
                </FieldRow>
              )}
              <FieldRow label={t('chunkSeparator')} hint={t('chunkSeparatorHint')}>
                <input
                  style={{ ...style.input, width: 140 }}
                  value={escapeSeparator(values.chunkSeparator)}
                  onChange={(e) => patch({ chunkSeparator: e.target.value })}
                />
              </FieldRow>
              <FieldRow label={t('chunkSize')}>
                <input
                  style={{ ...style.input, width: 100 }}
                  type="number"
                  {...settingLimits.chunkSize}
                  {...numberField('chunkSize')}
                />
              </FieldRow>
              <FieldRow label={t('chunkOverlap')}>
                <input
                  style={{ ...style.input, width: 100 }}
                  type="number"
                  {...overlapLimits(current.chunkSize)}
                  {...numberField('chunkOverlap')}
                />
              </FieldRow>
              <FieldRow label={t('rrfVectorWeight')} hint={t('rrfVectorWeightHint')}>
                <input
                  style={{ ...style.input, width: 100 }}
                  type="number"
                  step="0.1"
                  {...settingLimits.rrfVectorWeight}
                  {...numberField('rrfVectorWeight')}
                />
              </FieldRow>
              <div style={style.warningHint}>{t('chunkChangeWarning')}</div>
            </div>
          )}
        </div>
      </div>

      {/* footer: 重置 + 保存 */}
      {saveError !== null && (
        <div style={{ ...style.error, marginBottom: 8 }}>{saveError}</div>
      )}
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', borderTop: `1px solid ${C.border}`, paddingTop: 10 }}>
        <button
          style={{ ...style.ghostButton, opacity: dirty ? 1 : 0.45 }}
          disabled={!dirty || busy || saving}
          onClick={() => { setDraft(undefined); setEdits({}); setShared(base.config?.shared === true); setSaveError(null) }}
        >
          <IconRefresh size={13} />{t('reset')}
        </button>
        <button className="kb-primary" style={style.primary} disabled={!dirty || busy || saving} onClick={() => void save()}>
          {probing ? t('dimensionProbing') : t('save')}
        </button>
      </div>

      <datalist id={listId('embedding')}>
        {(values.embeddingProvider === 'ollama'
          ? [...suggestions.ollamaEmbedding, ...suggestions.embedding]
          : suggestions.embedding).map(model => <option key={model} value={model} />)}
      </datalist>
      <datalist id={listId('local')}>
        {suggestions.local.map(model => <option key={model} value={model} />)}
      </datalist>
      <datalist id={listId('rerank')}>
        {/* Downloaded local rerankers first (as local: ids), then remote suggestions. */}
        {[...readyLocalRerankers.map(id => `local:${id}`), ...suggestions.rerank].map(model => <option key={model} value={model} />)}
      </datalist>
    </div>
  )
}

function Section(props: { title: string; hint?: string; children: React.ReactNode }): JSX.Element {
  return (
    <div style={{ marginBottom: 24 }}>
      <p style={{ ...style.sectionTitle, fontSize: 15, margin: '0 0 5px', lineHeight: 1.45 }}>{props.title}</p>
      {props.hint !== undefined && <p style={{ ...style.sectionHint, fontSize: 13, margin: '0 0 14px', lineHeight: 1.65, maxWidth: 680 }}>{props.hint}</p>}
      {props.children}
    </div>
  )
}

function FieldRow(props: { label: string; hint?: string; children: React.ReactNode }): JSX.Element {
  return (
    <div className="kb-rag-config-field">
      <div style={{ minWidth: 0 }}>
        <div style={{ fontSize: 14, fontWeight: 600, lineHeight: 1.45 }}>{props.label}</div>
        {props.hint !== undefined && <div style={{ fontSize: 12, color: C.muted, marginTop: 4, lineHeight: 1.55 }}>{props.hint}</div>}
      </div>
      <div className="kb-rag-config-control">{props.children}</div>
    </div>
  )
}

function Switch(props: { checked: boolean; onChange: (next: boolean) => void }): JSX.Element {
  return (
    <button
      style={{ ...style.switch, ...(props.checked ? style.switchOn : {}) }}
      role="switch"
      aria-checked={props.checked}
      onClick={() => props.onChange(!props.checked)}
    >
      <span style={{ ...style.switchKnob, transform: props.checked ? 'translateX(16px)' : 'none' }} />
    </button>
  )
}

function Slider(props: {
  value: number
  min: number
  max: number
  step: number
  onChange: (value: number) => void
  minLabel: string
  maxLabel: string
  format: (value: number) => string
}): JSX.Element {
  return (
    <div>
      <div style={style.sliderRow}>
        <span />
        <span style={style.sliderValue}>{props.format(props.value)}</span>
      </div>
      <input
        type="range"
        min={props.min}
        max={props.max}
        step={props.step}
        value={props.value}
        onChange={(e) => props.onChange(Number(e.target.value))}
        style={{ width: '100%', accentColor: C.accent }}
      />
      <div style={style.sliderBounds}>
        <span>{props.minLabel}</span>
        <span>{props.maxLabel}</span>
      </div>
    </div>
  )
}

// ── Admin usage dashboard ────────────────────────────────────────────────────
// Hand-rolled SVG/CSS charts: no chart dependency, and the panel keeps the
// same theme tokens/rounded-card vocabulary as the settings sections above.

const USAGE_COLORS = ['#3b6ef6', '#8b5cf6', '#ec4899', '#f59e0b', '#10b981', '#06b6d4', '#ef4444', '#6366f1'] as const
const USAGE_TOKEN_COLOR = '#8b5cf6'
const USAGE_OTHER_COLOR = '#94a3b8'

const usageChartCard: React.CSSProperties = {
  border: `1px solid ${C.border}`, borderRadius: 10, background: C.surface2, padding: 12, minWidth: 0,
}
const usageChartTitle: React.CSSProperties = { fontSize: 12, fontWeight: 600, marginBottom: 10, lineHeight: 1.4 }
const usageTableHead: React.CSSProperties = {
  padding: '6px 8px', borderBottom: `1px solid ${C.border}`, color: C.muted, fontWeight: 600,
  textAlign: 'left', whiteSpace: 'nowrap',
}
const usageTableHeadRight: React.CSSProperties = { ...usageTableHead, textAlign: 'right' }
const usageTableCell: React.CSSProperties = {
  padding: '7px 8px', borderBottom: `1px solid ${C.border}`, verticalAlign: 'middle', maxWidth: 200,
}
const usageTableCellRight: React.CSSProperties = {
  ...usageTableCell, textAlign: 'right', fontVariantNumeric: 'tabular-nums', whiteSpace: 'nowrap',
}
const usageChartEmpty: React.CSSProperties = { fontSize: 12, color: C.muted, padding: '12px 0' }

function formatUsageCount(value: number): string {
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(1)}M`
  if (value >= 1_000) return `${(value / 1_000).toFixed(1)}k`
  return String(value)
}

/** GB with enough precision to distinguish small private libraries. */
function formatStorageGb(bytes: number): string {
  const gb = Math.max(0, bytes) / (1024 ** 3)
  if (gb >= 100) return gb.toFixed(0)
  if (gb >= 1) return gb.toFixed(2)
  if (gb >= 0.001) return gb.toFixed(3)
  return gb === 0 ? '0' : '<0.001'
}

function usagePercent(value: number, total: number): string {
  if (total <= 0) return '0%'
  const percent = (value / total) * 100
  return percent > 0 && percent < 0.1 ? '<0.1%' : `${percent.toFixed(1)}%`
}

/** Pie wedge path from `start` to `end` radians (0 = 3 o'clock). */
function usageWedge(cx: number, cy: number, radius: number, start: number, end: number): string {
  const x1 = cx + radius * Math.cos(start)
  const y1 = cy + radius * Math.sin(start)
  const x2 = cx + radius * Math.cos(end)
  const y2 = cy + radius * Math.sin(end)
  const large = end - start > Math.PI ? 1 : 0
  return `M ${cx} ${cy} L ${x1.toFixed(2)} ${y1.toFixed(2)} A ${radius} ${radius} 0 ${large} 1 ${x2.toFixed(2)} ${y2.toFixed(2)} Z`
}

function usagePie(users: UsageOverviewUser[], t: Translate): JSX.Element {
  const entries = users.filter(user => user.storageBytes > 0).sort((a, b) => b.storageBytes - a.storageBytes)
  if (entries.length === 0) return <div style={usageChartEmpty}>{t('usageNoStorage')}</div>
  const total = entries.reduce((sum, user) => sum + user.storageBytes, 0)
  const top = entries.slice(0, 7)
  const other = entries.slice(7).reduce((sum, user) => sum + user.storageBytes, 0)
  const slices: Array<{ label: string; value: number; color: string }> = top.map((user, index) => ({
    label: user.userId,
    value: user.storageBytes,
    color: USAGE_COLORS[index % USAGE_COLORS.length],
  }))
  if (other > 0) slices.push({ label: t('usageOther'), value: other, color: USAGE_OTHER_COLOR })
  let angle = -Math.PI / 2
  const wedges = slices.map(slice => {
    const start = angle
    angle += (slice.value / total) * Math.PI * 2
    return { ...slice, path: usageWedge(64, 64, 54, start, angle) }
  })
  return (
    <div style={{ display: 'flex', alignItems: 'center', gap: 14, flexWrap: 'wrap' }}>
      <svg width={128} height={128} viewBox="0 0 128 128" role="img" aria-label={t('usageStorageShare')}>
        {wedges.length === 1
          ? <circle cx={64} cy={64} r={54} fill={wedges[0].color} />
          : wedges.map(wedge => <path key={wedge.label} d={wedge.path} fill={wedge.color} stroke={C.surface2} strokeWidth={1} />)}
      </svg>
      <div style={{ display: 'flex', flexDirection: 'column', gap: 5, flex: '1 1 150px', minWidth: 120 }}>
        {slices.map(slice => (
          <div key={slice.label} style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 11, minWidth: 0 }}>
            <span style={{ width: 8, height: 8, borderRadius: 2, background: slice.color, flexShrink: 0 }} />
            <span title={slice.label} style={{ flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{slice.label}</span>
            <span style={{ color: C.muted, fontVariantNumeric: 'tabular-nums' }}>{usagePercent(slice.value, total)}</span>
          </div>
        ))}
      </div>
    </div>
  )
}

function usageBarRow(color: string, value: number, max: number): JSX.Element {
  const width = value <= 0 ? 0 : Math.max(2, Math.min(100, (value / max) * 100))
  return (
    <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
      <div style={{ flex: 1, height: 6, borderRadius: 999, background: C.surface, overflow: 'hidden' }}>
        <div style={{ width: `${width}%`, height: '100%', borderRadius: 999, background: color }} />
      </div>
      <span style={{ minWidth: 40, textAlign: 'right', fontSize: 10.5, color: C.muted, fontVariantNumeric: 'tabular-nums' }}>{formatUsageCount(value)}</span>
    </div>
  )
}

function usageBars(users: UsageOverviewUser[], t: Translate): JSX.Element {
  // Two metrics share the card but are normalised independently: tokens are
  // routinely orders of magnitude larger than search counts, so one shared
  // scale would erase every search bar.
  const top = [...users].sort((a, b) => b.searches - a.searches || b.tokens - a.tokens).slice(0, 8)
  if (top.length === 0) return <div style={usageChartEmpty}>{t('usageEmpty')}</div>
  const maxSearches = Math.max(1, ...top.map(user => user.searches))
  const maxTokens = Math.max(1, ...top.map(user => user.tokens))
  return (
    <div>
      <div style={{ display: 'flex', gap: 14, marginBottom: 8, fontSize: 10.5, color: C.muted }}>
        <span style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}>
          <span style={{ width: 8, height: 8, borderRadius: 2, background: C.accent }} />{t('usageSearches')}
        </span>
        <span style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}>
          <span style={{ width: 8, height: 8, borderRadius: 2, background: USAGE_TOKEN_COLOR }} />{t('usageTokens')}
        </span>
      </div>
      {top.map(user => (
        <div key={user.userId} style={{ display: 'grid', gridTemplateColumns: 'minmax(56px, 96px) minmax(0, 1fr)', gap: 8, alignItems: 'center', marginBottom: 7 }}>
          <span title={user.userId} style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', fontSize: 11 }}>{user.userId}</span>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 3 }}>
            {usageBarRow(C.accent, user.searches, maxSearches)}
            {usageBarRow(USAGE_TOKEN_COLOR, user.tokens, maxTokens)}
          </div>
        </div>
      ))}
    </div>
  )
}

function usageSparkline(series: UsageTimeseriesPoint[], t: Translate): JSX.Element {
  const values = series.map(point => point.searches)
  const peak = values.reduce((max, value) => Math.max(max, value), 0)
  if (values.length === 0 || peak === 0) return <div style={usageChartEmpty}>{t('usageNoSearches')}</div>
  const width = 320
  const height = 64
  const padX = 6
  const padY = 6
  const points = values.map((value, index) => {
    const x = values.length === 1 ? width / 2 : padX + (index / (values.length - 1)) * (width - padX * 2)
    const y = height - padY - (value / Math.max(1, peak)) * (height - padY * 2)
    return `${x.toFixed(2)},${y.toFixed(2)}`
  })
  const baseline = (height - padY).toFixed(2)
  const area = `M ${points[0].split(',')[0]} ${baseline} L ${points.join(' L ')} L ${points[points.length - 1].split(',')[0]} ${baseline} Z`
  return (
    <div>
      <svg
        viewBox={`0 0 ${width} ${height}`}
        preserveAspectRatio="none"
        role="img"
        aria-label={t('usageDailySearches')}
        style={{ display: 'block', width: '100%', height: 64 }}
      >
        <path d={area} fill={accentSoft} />
        <polyline
          points={points.join(' ')}
          fill="none"
          stroke={C.accent}
          strokeWidth={1.5}
          strokeLinejoin="round"
          vectorEffect="non-scaling-stroke"
        />
      </svg>
      <div style={{ display: 'flex', justifyContent: 'space-between', gap: 8, fontSize: 10, color: C.muted, marginTop: 2 }}>
        <span>{series[0].date}</span>
        <span>{`${t('usageSearches')} · max ${peak}`}</span>
        <span>{series[series.length - 1].date}</span>
      </div>
    </div>
  )
}

/** Totals, per-user table and the three charts. A plain function (not a
 *  component) so it stays a pure projection of the two admin responses. */
function usageBody(overview: UsageOverview, series: UsageTimeseriesPoint[], t: Translate, onToggleUser: (userId: string, disabled: boolean) => void, busy: boolean, currentUserId?: string): JSX.Element {
  const research = overview.research
  if (overview.users.length === 0 && !research?.completed && !research?.work?.length) return <div style={style.empty}>{t('usageEmpty')}</div>
  const avgMs = overview.totals.searches === 0 ? 0 : Math.round(overview.totals.totalMs / overview.totals.searches)
  const stats: Array<{ label: string; value: string }> = [
    ...(research ? [
      { label: t('usageResearch'), value: research.completed.toLocaleString() },
      { label: t('usageResearchers'), value: research.uniqueUsers.toLocaleString() },
      { label: t('usageUnknownResearch'), value: research.unattributed.toLocaleString() },
    ] : []),
    { label: t('usageUsers'), value: String(overview.totals.users) },
    { label: t('usageSearches'), value: formatUsageCount(overview.totals.searches) },
    { label: t('usageTokens'), value: formatUsageCount(overview.totals.tokens) },
    { label: t('usageStorageGb'), value: formatStorageGb(overview.totals.storageBytes) },
    { label: t('usageAvgLatency'), value: `${avgMs} ms` },
  ]
  return (
    <>
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(96px, 1fr))', gap: 8, marginBottom: 14 }}>
        {stats.map(stat => (
          <div key={stat.label} style={{ background: C.surface2, borderRadius: 10, padding: '8px 10px', minWidth: 0 }}>
            <div style={{ fontSize: 10.5, color: C.muted, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{stat.label}</div>
            <div style={{ fontSize: 17, fontWeight: 700, marginTop: 2, fontVariantNumeric: 'tabular-nums' }}>{stat.value}</div>
          </div>
        ))}
      </div>

      {research && <div style={{ overflowX: 'auto', marginBottom: 14 }}>
        <p style={{ color: C.muted, fontSize: 12 }}>{t('usageResearchHint')}</p>
        {research.work && research.work.length > 0 && <>
          <p style={{ color: C.muted, fontSize: 12 }}>{t('workHint')}</p>
          <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 12, whiteSpace: 'nowrap', marginBottom: 12 }}>
            <thead><tr>
              <th scope="col" style={usageTableHead}>{t('usageUser')}</th>
              {(['workMinutes', 'workOutcomes', 'workCredit', 'workQueue', 'workBusy', 'workCalls', 'workInput',
                'workOutput', 'workToken', 'workRate'] as const).map(label =>
                <th scope="col" key={label} style={usageTableHeadRight}>{t(label)}</th>)}
            </tr></thead>
            <tbody>{research.work.map(row => <tr key={row.userId}>
              <td style={usageTableCell}>{row.userId}</td>
              <td style={usageTableCellRight}>{(row.elapsedMs / 60000).toFixed(2)}</td>
              <td style={usageTableCellRight}>{[row.completed, row.partial, row.cancelled, row.unavailable].join(' / ')}</td>
              <td style={usageTableCellRight}>{row.minutesPerCredit?.toFixed(2) ?? '—'}</td>
              <td style={usageTableCellRight}>{(row.queueMs / 60000).toFixed(2)}</td>
              <td style={usageTableCellRight}>{row.inferenceMs == null ? '—' : (row.inferenceMs / 60000).toFixed(2)}</td>
              <td style={usageTableCellRight}>{row.meteredCalls} / {row.calls}</td>
              <td style={usageTableCellRight}>{row.inputTokens?.toLocaleString() ?? '—'}</td>
              <td style={usageTableCellRight}>{row.outputTokens?.toLocaleString() ?? '—'}</td>
              <td style={usageTableCellRight}>{row.minutesPerToken?.toPrecision(3) ?? '—'}</td>
              <td style={usageTableCellRight}>{row.tokensPerSecond?.toFixed(2) ?? '—'}</td>
            </tr>)}</tbody>
          </table>
        </>}
        {research.users.length > 0 && <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 12 }}>
          <thead><tr>
            <th scope="col" style={usageTableHead}>{t('usageUser')}</th>
            <th scope="col" style={usageTableHeadRight}>{t('usageResearch')}</th>
            <th scope="col" style={usageTableHeadRight}>{t('usageLastResearch')}</th>
          </tr></thead>
          <tbody>{research.users.map(row => <tr key={row.userId}>
            <td style={usageTableCell}>{row.userId}</td>
            <td style={usageTableCellRight}>{row.runs.toLocaleString()}</td>
            <td style={usageTableCellRight}>{new Date(row.lastAt).toLocaleString()}</td>
          </tr>)}</tbody>
        </table>}
      </div>}
      <div style={{ overflowX: 'auto', marginBottom: 14 }}>
        <table style={{ width: '100%', minWidth: 560, borderCollapse: 'collapse', fontSize: 12 }}>
          <thead>
            <tr>
              <th scope="col" style={usageTableHead}>{t('usageUser')}</th>
              <th scope="col" style={usageTableHeadRight}>{t('usageStorageGb')}</th>
              <th scope="col" style={usageTableHeadRight}>{t('usageSearches')}</th>
              <th scope="col" style={usageTableHeadRight}>{t('usageTokens')}</th>
              <th scope="col" style={usageTableHeadRight}>{t('usageAvgLatency')}</th>
              <th scope="col" style={usageTableHeadRight}>{t('usageLastSeen')}</th>
              <th scope="col" style={usageTableHeadRight}>{t('usageStatus')}</th>
              <th scope="col" style={usageTableHeadRight}>{t('usageLimit')}</th>
              <th scope="col" style={usageTableHeadRight}>{t('usageActions')}</th>
            </tr>
          </thead>
          <tbody>
            {overview.users.map(user => (
              <tr key={user.userId}>
                <td style={usageTableCell}>
                  <span title={user.userId} style={{ display: 'block', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', fontWeight: 600 }}>
                    {user.userId === 'service' ? t('usageService') : user.userId}
                  </span>
                </td>
                <td style={usageTableCellRight}>{formatStorageGb(user.storageBytes)}</td>
                <td style={usageTableCellRight}>{user.searches.toLocaleString()}</td>
                <td style={usageTableCellRight}>{user.tokens.toLocaleString()}</td>
                <td style={usageTableCellRight}>{user.avgMs} ms</td>
                <td style={usageTableCellRight}>{user.lastAt > 0 ? new Date(user.lastAt).toLocaleDateString() : '—'}</td>
                <td style={usageTableCellRight}>{t(user.userId === 'service' ? 'usageReadOnly' : user.disabled === true ? 'usageDisabled' : 'usageActive')}</td>
                <td style={usageTableCellRight}>{user.storageLimitBytes === undefined ? '—' : formatStorageGb(user.storageLimitBytes)}</td>
                <td style={usageTableCellRight}>
                  {user.userId === 'service' ? '—' : <button
                    type="button"
                    className="kb-ghost"
                    disabled={busy || (!user.disabled && ['public', 'local-admin', currentUserId].includes(user.userId))}
                    onClick={() => onToggleUser(user.userId, user.disabled !== true)}
                    style={{ fontSize: 11, padding: '2px 8px' }}
                  >
                    {t(user.disabled === true ? 'usageEnable' : 'usageDisable')}
                  </button>}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <div style={{ fontSize: 10.5, color: C.muted, lineHeight: 1.45, marginBottom: 14 }}>{t('usageQuotaScope')}</div>

      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(240px, 1fr))', gap: 12 }}>
        <div style={usageChartCard}>
          <div style={usageChartTitle}>{t('usageStorageShare')}</div>
          {usagePie(overview.users, t)}
        </div>
        <div style={usageChartCard}>
          <div style={usageChartTitle}>{t('usageActivityByUser')}</div>
          {usageBars(overview.users, t)}
        </div>
      </div>

      <div style={{ ...usageChartCard, marginTop: 12 }}>
        <div style={usageChartTitle}>{t('usageDailySearches')}</div>
        {usageSparkline(series, t)}
      </div>
    </>
  )
}
