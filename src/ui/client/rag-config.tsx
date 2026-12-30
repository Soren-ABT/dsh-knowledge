/**
 * Cherry Studio-style per-base retrieval settings panel (the 设置 view): the
 * exact section order of RagConfigPanel — 文档处理, 嵌入模型, 重排模型,
 * Top K + 相似度阈值, and a collapsed 高级设置 accordion — with a
 * 重置 / 保存 footer and dirty tracking.
 * @module dsh-knowledge/client/rag-config
 */

import { type JSX, useEffect, useMemo, useState } from 'react'
import { KnowledgeApi } from './api.js'
import { useLocalModelStatus } from './use-local-model-status.js'
import type { BaseConfig, BaseSummary, EmbeddingProvider, KnowledgeConfig, ModelSuggestions, ResearchTotals, SearchMode } from './api.js'
import { accentSoft, C, progressFill, style } from './theme.js'
import { IconRefresh } from './icons.js'
import { ModelRuntimeStatus } from './ModelRuntimeStatus.js'
import { ResearchUsage } from './ResearchUsage.js'
import { WORKING_CONFIG_EVENT } from './working-collapse-model.js'
import type { KnowledgeKey, Translate } from './locales.js'

const SEARCH_MODE_LABEL: Record<SearchMode, KnowledgeKey> = {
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
  onSaved: () => void
}

type ConfigDraft = KnowledgeConfig & Pick<BaseConfig, 'rerankEnabled'>

export function RagConfigPanel(props: PanelProps): JSX.Element {
  const { base, globalConfig, api, t, busy, onSaved } = props
  // The panel edits one of two rows: this base's overrides or the global
  // defaults. The switch lives inside the panel so an existing base stays
  // selected while filling in defaults for base-less conversation searches.
  const [scope, setScope] = useState<'base' | 'global'>('base')
  const baseInitial = useMemo<ConfigDraft>(() => ({
    ...globalConfig,
    ...(base.config ?? {}),
    rerankEnabled: base.config?.rerankEnabled !== false,
  }), [globalConfig, base.config])
  const [values, setValues] = useState<ConfigDraft>(baseInitial)
  const [advancedOpen, setAdvancedOpen] = useState(false)
  const [suggestions, setSuggestions] = useState<ModelSuggestions>({ embedding: [], local: [], rerank: [], ollamaEmbedding: [], ollamaVision: [] })
  // Models actually downloaded/installed on this machine — the pickers below
  // are dropdowns over these lists, not free-typed names.
  const [readyLocalEmbeddings, setReadyLocalEmbeddings] = useState<string[]>([])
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
  const [probing, setProbing] = useState(false)
  const [processorChecking, setProcessorChecking] = useState(false)
  const [processorCheckResult, setProcessorCheckResult] = useState<string | null>(null)
  const [processorCheckError, setProcessorCheckError] = useState(false)
  const [researchTotals, setResearchTotals] = useState<ResearchTotals[]>([])

  useEffect(() => {
    if (scope !== 'global' || typeof api.researchTotals !== 'function') return
    const controller = new AbortController()
    void api.researchTotals(controller.signal).then(rows => {
      if (!controller.signal.aborted) setResearchTotals(rows)
    }).catch(() => {})
    return () => controller.abort()
  }, [api, scope])

  useEffect(() => {
    const controller = new AbortController()
    const { signal } = controller
    void api.getModelSuggestions(signal).then(result => {
      if (!signal.aborted) setSuggestions(result)
    }).catch(() => {})
    void api.listLocalModels(signal).then(list => {
      if (signal.aborted) return
      const ready = list.filter(m => m.status === 'ready').map(m => ({ id: m.id, kind: m.kind as string }))
      setReadyLocalEmbeddings(ready.filter(m => m.kind === 'embedding').map(m => m.id))
      setReadyLocalRerankers(ready.filter(m => m.kind === 'reranking').map(m => m.id))
    }).catch(() => {})
    return () => controller.abort()
  }, [api])

  // Installed Ollama models, per relevant base URL: the embedding picker
  // uses the embedding base URL, the captioning picker its own.
  const ollamaBaseFor = (base: string): string => (base.trim() === '' ? 'http://127.0.0.1:11434' : base.trim())

  // Auto-fix a stale tag-less Ollama name: `qwen2.5vl` in the config while
  // only `qwen2.5vl:7b` is installed used to stay unmatched (404 at
  // runtime) and to show up in the dropdown as a phantom second entry.
  // Patch only when exactly one tagged sibling matches; otherwise leave the
  // value alone (the stale-option rendering marks it 未安装).
  const autoFixOllamaTag = (kind: 'embedding' | 'caption', current: string, installed: readonly string[]): void => {
    const model = current.trim()
    if (model === '' || installed.includes(model)) return
    const siblings = installed.filter(name => name === `${model}:latest` || name.startsWith(`${model}:`))
    if (siblings.length === 1) {
      const key = kind === 'embedding' ? 'embeddingModel' : 'imageCaptionModel'
      setValues(previous => previous[key] === current ? { ...previous, [key]: siblings[0] } : previous)
    }
  }

  // Never probe the URL of another provider (issue #91). A shared Ollama
  // server should receive just one request for both pickers. Coalesce URL
  // edits and cancel the older generation so it cannot auto-fix a new draft.
  const embeddingHost = values.embeddingProvider === 'ollama' ? ollamaBaseFor(values.embeddingBaseUrl) : null
  const captionHost = values.imageCaptionProvider === 'ollama' ? ollamaBaseFor(values.imageCaptionBaseUrl) : null
  useEffect(() => {
    setOllamaEmbeddingModels([])
    setOllamaCaptionModels([])
    setOllamaEmbeddingUnreachable(false)
    setOllamaCaptionUnreachable(false)
    if (!embeddingHost && !captionHost) return
    const controller = new AbortController()
    const update = (host: string, names: string[] | null): void => {
      if (controller.signal.aborted) return
      if (host === embeddingHost) {
        setOllamaEmbeddingModels(names ?? [])
        setOllamaEmbeddingUnreachable(names === null)
        if (names) autoFixOllamaTag('embedding', values.embeddingModel, names)
      }
      if (host === captionHost) {
        setOllamaCaptionModels(names ?? [])
        setOllamaCaptionUnreachable(names === null)
        if (names) autoFixOllamaTag('caption', values.imageCaptionModel, names)
      }
    }
    const timer = window.setTimeout(() => {
      for (const host of new Set([embeddingHost, captionHost])) {
        if (host) void api.listOllamaModels(host, controller.signal)
          .then(({ models }) => update(host, models.map(item => item.name)))
          .catch(() => update(host, null))
      }
    }, 250)
    return () => {
      window.clearTimeout(timer)
      controller.abort()
    }
  }, [api, embeddingHost, captionHost])

  const listId = (kind: 'embedding' | 'local' | 'rerank'): string => `kb-${kind}-models-${scope === 'base' ? base.id : 'global'}`

  const localStatus = useLocalModelStatus(api, values.embeddingProvider === 'local'
    ? (values.embeddingModel.trim() || 'onnx-community/Qwen3-Embedding-0.6B-ONNX') : null)

  const initial = useMemo<ConfigDraft>(
    () => (scope === 'global' ? { ...globalConfig } : baseInitial),
    [scope, baseInitial, globalConfig],
  )

  // Switching scopes drops unsaved edits on purpose: the two forms describe
  // different rows (base overrides vs. global defaults), so carrying a
  // half-edited value across could apply it to the wrong one.
  const switchScope = (next: 'base' | 'global'): void => {
    if (next === scope) return
    setScope(next)
    setValues(next === 'global' ? { ...globalConfig } : baseInitial)
    setSaveError(null)
  }

  const dirty = JSON.stringify(values) !== JSON.stringify(initial)
  const processorDirty = (['documentProcessorProvider', 'mineruLocalUrl', 'mineruLocalApiKey', 'mineruTier'] as const)
    .some(key => values[key] !== initial[key])
  const checkProcessor = async (): Promise<void> => {
    setProcessorChecking(true)
    setProcessorCheckResult(null)
    try {
      const result = await api.checkProcessor(base.id)
      setProcessorCheckError(false)
      setProcessorCheckResult(`${t('processorCheckSuccess')} · MinerU ${result.version} · ${result.tiers.join(', ')}`)
    } catch (error) {
      setProcessorCheckError(true)
      setProcessorCheckResult(error instanceof Error ? error.message : String(error))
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
  const hadModel = initial.embeddingProvider !== 'none' && (initial.embeddingModel ?? '').trim() !== ''
  const needsRebuild = embeddingChanged && hadModel && (base.documentCount ?? 0) > 0

  const patch = (p: Partial<ConfigDraft>): void => setValues(prev => ({ ...prev, ...p }))

  // Number inputs. Two traps, both of which used to reach the durable schema and
  // come back as an opaque validation error on save:
  //  - an emptied field is `Number('') === 0`, which is FINITE, so the old guard
  //    accepted it — and 0 fails `int().gt(0)` for chunkSize/topK/…;
  //  - a hand-typed value outside the field's range (topK 0, weight 9, a
  //    fractional chunk size) was stored as typed.
  // Blank now means "no change" (the controlled input snaps back) and a value
  // outside the documented range is clamped to it rather than saved.
  const NUMBER_RANGES: Partial<Record<keyof KnowledgeConfig, { min: number; max?: number; int?: boolean }>> = {
    chunkSize: { min: 1, int: true },
    chunkOverlap: { min: 0, int: true },
    topK: { min: 1, int: true },
    embeddingBatchSize: { min: 1, max: 512, int: true },
    siblingChunks: { min: 0, max: 3, int: true },
    chunkTokenLimit: { min: 0, int: true },
    urlRefreshHours: { min: 0, int: true },
    autoRetrieveWeight: { min: 0, max: 5, int: true },
    similarityThreshold: { min: 0, max: 1 },
    mmrDiversity: { min: 0, max: 1 },
    rrfVectorWeight: { min: 0.1, max: 5 },
    semanticChunkThreshold: { min: 0, max: 1 },
    localRerankTimeoutMs: { min: 10_000, max: 300_000, int: true },
    documentProcessingTimeoutMs: { min: 10_000, max: 7_200_000, int: true },
    localWorkerIdleTimeoutMs: { min: 0, int: true },
  }

  const patchNumber = (key: keyof KnowledgeConfig, raw: string): void => {
    if (raw.trim() === '') return
    let n = Number(raw)
    if (!Number.isFinite(n)) return
    const range = NUMBER_RANGES[key]
    if (range !== undefined) {
      if (range.int === true) n = Math.trunc(n)
      if (n < range.min) n = range.min
      if (range.max !== undefined && n > range.max) n = range.max
    }
    patch({ [key]: n } as Partial<KnowledgeConfig>)
  }

  const save = async (): Promise<void> => {
    setSaveError(null)
    // Cherry's dimension probe: before saving a changed embedding config, embed
    // a probe text so a wrong-dimension or unavailable model fails the save up
    // front instead of surfacing later at import time (the host re-checks on
    // every embed and would refuse mid-import).
    const embeddingChangedNow = values.embeddingProvider !== initial.embeddingProvider
      || values.embeddingModel !== initial.embeddingModel
    if (embeddingChangedNow && values.embeddingProvider !== 'none') {
      setProbing(true)
      try {
        const dimensions = await api.probeEmbeddingDimensions({
          provider: values.embeddingProvider,
          baseUrl: values.embeddingBaseUrl,
          model: values.embeddingModel,
          apiKey: values.embeddingApiKey ?? '',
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
    const { rerankEnabled, ...settings } = values
    if (scope === 'global') {
      // Global defaults are a merged override row: send only what changed, so
      // unrelated overrides (and other settings that share the same domain
      // slot) stay exactly as they are.
      const patch: Record<string, unknown> = {}
      for (const key of Object.keys(settings) as Array<keyof KnowledgeConfig>) {
        if (values[key] !== initial[key]) patch[key] = values[key]
      }
      try {
        const next = await api.setConfig(patch as Partial<KnowledgeConfig>)
        if (typeof window !== 'undefined' && typeof CustomEvent === 'function') {
          window.dispatchEvent(new CustomEvent(WORKING_CONFIG_EVENT, {
            detail: { collapseWorking: next?.collapseWorking === true },
          }))
        }
        onSaved()
      } catch (err) {
        setSaveError(err instanceof Error ? err.message : String(err))
      }
      return
    }
    const overrides: BaseConfig = {}
    if (rerankEnabled !== initial.rerankEnabled) overrides.rerankEnabled = rerankEnabled
    const current = (base.config ?? {}) as Record<string, unknown>
    for (const key of Object.keys(settings) as Array<keyof KnowledgeConfig>) {
      if (key === 'vectorIndex' || key === 'collapseWorking' || key === 'researchPlacement' || key === 'researchDisconnectSeconds') continue
      const value = values[key]
      // Toggling reranking alone must leave every stored override intact,
      // even a pinned model whose name happens to match the global default.
      if (value === initial[key]) continue
      const wasOverridden = current[key] !== undefined
      if (value !== globalConfig[key] || wasOverridden) {
        // A string field set back to its global value clears the override.
        ;(overrides as Record<string, unknown>)[key] = value === globalConfig[key] && typeof value === 'string' ? '' : value
      }
    }
    try {
      await api.updateBase(base.id, { config: overrides })
      onSaved()
    } catch (err) {
      // The host refuses switching an already-configured embedding model on a
      // non-empty base (Cherry's restore route) — surface that guidance.
      setSaveError(err instanceof Error ? err.message : String(err))
    }
  }

  // Vector mode filters raw cosine scores even without a reranker, so hiding
  // the control left an active threshold the user could not see or change.
  const allowRerank = scope === 'global' || values.rerankEnabled !== false
  const usesThreshold = (allowRerank && values.rerankModel.trim() !== '') || values.searchMode === 'vector'

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 16, minHeight: 0 }}>
      <div style={{ ...style.card, flex: 1, overflowY: 'auto' }} className="kb-scroll kb-rag-config">
        <div role="group" aria-label={t('settings')} style={{ display: 'flex', gap: 8, marginBottom: 8 }}>
          {(['base', 'global'] as const).map(item => (
            <button
              key={item}
              type="button"
              style={{ ...style.button, ...(scope === item ? { color: C.accent, borderColor: C.accent, background: accentSoft } : {}) }}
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
            {baseInitial.embeddingModel.trim() !== '' ? ` · ${baseInitial.embeddingModel}` : ''}
            {' · '}{t('searchMode')}: {t(SEARCH_MODE_LABEL[baseInitial.searchMode])}
            {' · '}{t('threshold')}: {baseInitial.similarityThreshold.toFixed(2)}
          </div>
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
                  <button type="button" style={style.button} disabled={busy || processorChecking || processorDirty} onClick={() => void checkProcessor()}>{t(processorChecking ? 'processorChecking' : 'processorCheck')}</button>
                  <div style={{ fontSize: 13, color: C.muted }}>{t('processorCheckSaved')}</div>
                  {!processorDirty && processorCheckResult !== null && <div role="status" style={{ fontSize: 12, color: processorCheckError ? C.danger : C.success }}>{processorCheckResult}</div>}
                </>
              )}
            </div>
          )}
          <FieldRow label={t('processingTimeout')}>
            <input type="number" style={style.input} min={10000} max={7200000} step={1000} value={values.documentProcessingTimeoutMs ?? 1_800_000} onChange={e => patchNumber('documentProcessingTimeoutMs', e.target.value)} />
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
                  const next = ollamaCaptionModels.includes(values.imageCaptionModel)
                    ? values.imageCaptionModel
                    : (ollamaCaptionModels[0] ?? '')
                  patch({ imageCaptionProvider: provider, imageCaptionModel: next })
                } else {
                  patch({ imageCaptionProvider: provider })
                }
              }}
            >
              <option value="off">{t('imageCaptionOff')}</option>
              <option value="openai">{t('imageCaptionOpenAI')}</option>
              <option value="ollama">{t('imageCaptionOllama')}</option>
            </select>
            {values.imageCaptionProvider !== 'off' && (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                {values.imageCaptionProvider === 'ollama' ? (
                  <select
                    style={style.input}
                    value={ollamaCaptionModels.includes(values.imageCaptionModel) ? values.imageCaptionModel : ''}
                    onChange={(e) => { if (e.target.value !== '') patch({ imageCaptionModel: e.target.value }) }}
                  >
                    {ollamaCaptionModels.length === 0 && (
                      <option value="">{ollamaCaptionUnreachable ? t('ollamaUnreachable') : t('noOllamaModels')}</option>
                    )}
                    {!ollamaCaptionModels.includes(values.imageCaptionModel) && (
                      <option value="">
                        {values.imageCaptionModel.trim() !== ''
                          ? `${values.imageCaptionModel}${t('staleModelSuffix')}`
                          : t('selectModelPlaceholder')}
                      </option>
                    )}
                    {ollamaCaptionModels.map(name => <option key={name} value={name}>{name}</option>)}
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
                  <input
                    style={style.input}
                    type="password"
                    placeholder="API Key"
                    value={values.imageCaptionApiKey}
                    onChange={(e) => patch({ imageCaptionApiKey: e.target.value })}
                  />
                )}
              </div>
            )}
          </div>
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
                const next = ollamaEmbeddingModels.includes(values.embeddingModel)
                  ? values.embeddingModel
                  : (ollamaEmbeddingModels[0] ?? '')
                // Auto-fill the well-known local Ollama endpoint so a user
                // creating a fresh base does not retype http://127.0.0.1:11434
                // every time (the model name is already auto-picked).
                const nextBase = values.embeddingBaseUrl.trim() === ''
                  ? 'http://127.0.0.1:11434'
                  : values.embeddingBaseUrl
                patch({ embeddingProvider: provider, embeddingModel: next, embeddingBaseUrl: nextBase })
              } else {
                // openai / none: free-text or none — keep whatever was typed.
                patch({ embeddingProvider: provider })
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
              <select
                style={style.input}
                value={readyLocalEmbeddings.includes(values.embeddingModel) ? values.embeddingModel : ''}
                onChange={(e) => { if (e.target.value !== '') patch({ embeddingModel: e.target.value }) }}
              >
                {readyLocalEmbeddings.length === 0 && (
                  <option value="">{t('noLocalModelsReady')}</option>
                )}
                {/* A stale/unset value must show as its own option — without
                    this, an empty value makes the browser display the FIRST
                    list entry as if it were selected while the saved config
                    stays empty (the 'selection' then never applies). A stale
                    name is marked 未安装 so it is not mistaken for a real
                    installed model. */}
                {!readyLocalEmbeddings.includes(values.embeddingModel) && (
                  <option value="">
                    {values.embeddingModel.trim() !== ''
                      ? `${values.embeddingModel}${t('staleModelSuffix')}`
                      : t('selectModelPlaceholder')}
                  </option>
                )}
                {readyLocalEmbeddings.map(id => <option key={id} value={id}>{id}</option>)}
              </select>
              {localStatus !== null && (
                <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginTop: 8, fontSize: 12 }}>
                  {localStatus.status === 'downloading' && (
                    <>
                      <span className="kb-spinner" style={style.spinner} />
                      <span style={{ color: C.accent }}>{t('localModelDownloading')} {Math.floor(localStatus.progress)}%</span>
                      <div style={{ flex: 1, height: 4, borderRadius: 2, background: C.surface2, overflow: 'hidden' }}>
                        <div className="kb-progress-fill" style={progressFill(localStatus.progress)} />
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
                <select
                  style={style.input}
                  value={ollamaEmbeddingModels.includes(values.embeddingModel) ? values.embeddingModel : ''}
                  onChange={(e) => { if (e.target.value !== '') patch({ embeddingModel: e.target.value }) }}
                >
                  {ollamaEmbeddingModels.length === 0 && (
                    <option value="">{ollamaEmbeddingUnreachable ? t('ollamaUnreachable') : t('noOllamaModels')}</option>
                  )}
                  {!ollamaEmbeddingModels.includes(values.embeddingModel) && (
                    <option value="">
                      {values.embeddingModel.trim() !== ''
                        ? `${values.embeddingModel}${t('staleModelSuffix')}`
                        : t('selectModelPlaceholder')}
                    </option>
                  )}
                  {ollamaEmbeddingModels.map(name => <option key={name} value={name}>{name}</option>)}
                </select>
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
                  value={values.embeddingApiKey ?? ''}
                  onChange={(e) => patch({ embeddingApiKey: e.target.value })}
                />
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
                  type="number" min={1} max={512} step={1}
                  value={values.embeddingBatchSize}
                  onChange={e => patchNumber('embeddingBatchSize', e.target.value)}
                />
                {[1, 4, 8].map(size => (
                  <button key={size} type="button" style={style.button} onClick={() => patch({ embeddingBatchSize: size })}>{size}</button>
                ))}
              </div>
              <div style={style.hint}>{t('embeddingBatchHint')}</div>
              {values.embeddingProvider === 'local' && (
                <div style={style.hint}>{t('embeddingEffectiveBatch')}: {Math.min(values.embeddingBatchSize, 8)}</div>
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
          {scope === 'base' && (
            <FieldRow label={t('baseRerankEnabled')} hint={t('baseRerankEnabledHint')}>
              <input type="checkbox" aria-label={t('baseRerankEnabled')} checked={allowRerank}
                onChange={e => patch({ rerankEnabled: e.target.checked })} />
            </FieldRow>
          )}
          <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap' }}>
            <div style={{ flex: '1 1 220px', minWidth: 0 }}>
              <label style={style.label}>{t('modelLabel')}</label>
              <input
                list={listId('rerank')}
                disabled={!allowRerank}
                style={style.input}
                value={values.rerankModel}
                onChange={(e) => patch({ rerankModel: e.target.value })}
              />
            </div>
            <div style={{ flex: '1 1 220px', minWidth: 0 }}>
              <label style={style.label}>{t('rerankBaseUrl')}</label>
              <input style={style.input} disabled={!allowRerank} value={values.rerankBaseUrl} onChange={(e) => patch({ rerankBaseUrl: e.target.value })} />
            </div>
          </div>
          <div style={{ marginTop: 10 }}>
            <label style={style.label}>{t('rerankApiKey')}</label>
            <input
              style={style.input}
              disabled={!allowRerank}
              value={values.rerankApiKey ?? ''}
              onChange={(e) => patch({ rerankApiKey: e.target.value })}
            />
          </div>
          {values.rerankModel.startsWith('local:') && (
            <div style={{ marginTop: 10 }}>
              <label style={style.label}>{t('localRerankTimeoutMs')}</label>
              <input
                style={style.input}
                type="number"
                min={10_000}
                max={300_000}
                step={5_000}
                disabled={!allowRerank}
                value={values.localRerankTimeoutMs}
                onChange={(e) => patchNumber('localRerankTimeoutMs', e.target.value)}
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
          {scope === 'global' && (
            <Section title={t('vectorIndex')} hint={t('vectorIndexHint')}>
              <select aria-label={t('vectorIndex')} style={style.input} value={values.vectorIndex ?? 'exact'}
                onChange={event => patch({ vectorIndex: event.target.value === 'int8' ? 'int8'
                  : event.target.value === 'compact' ? 'compact' : 'exact' })}>
                <option value="exact">{t('vectorExact')}</option>
                <option value="compact">{t('vectorCompact')}</option>
                <option value="int8">{t('vectorInt8')}</option>
              </select>
            </Section>
          )}
          {/* Top K + 阈值 */}
          <Section title={t('topK')} hint={t('topKHint')}>
            <Slider
              value={values.topK}
              min={1}
              max={50}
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
                min={0}
                max={1}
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
              min={0}
              max={3}
              step={1}
              onChange={(v) => patch({ siblingChunks: v })}
              minLabel="0"
              maxLabel="3"
              format={(v) => String(v)}
            />
          </Section>
        </section>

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
                    min={0}
                    max={1}
                    step={0.05}
                    value={values.semanticChunkThreshold}
                    onChange={(e) => patchNumber('semanticChunkThreshold', e.target.value)}
                  />
                </FieldRow>
              )}
              <FieldRow label={t('chunkTokenLimit')} hint={t('chunkTokenLimitHint')}>
                <input
                  style={{ ...style.input, width: 100 }}
                  type="number"
                  min={0}
                  value={values.chunkTokenLimit}
                  onChange={(e) => patchNumber('chunkTokenLimit', e.target.value)}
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
                  min={0}
                  value={values.urlRefreshHours}
                  onChange={(e) => patchNumber('urlRefreshHours', e.target.value)}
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
                  min={0}
                  max={5}
                  value={values.autoRetrieveWeight}
                  onChange={(e) => patchNumber('autoRetrieveWeight', e.target.value)}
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
                <>
                  <FieldRow label={t('researchPlacement')} hint={t('researchPlacementHint')}>
                    <select
                      style={style.input}
                      aria-label={t('researchPlacement')}
                      value={values.researchPlacement ?? 'indexer'}
                      onChange={(e) => patch({ researchPlacement: e.target.value === 'harness' ? 'harness' : 'indexer' })}
                    >
                      <option value="indexer">{t('researchIndexer')}</option>
                      <option value="harness">{t('researchHarness')}</option>
                    </select>
                  </FieldRow>
                  {values.researchPlacement === 'harness' && (
                    <FieldRow label={t('researchDisconnect')} hint={t('researchDisconnectHint')}>
                      <input
                        type="number"
                        style={{ ...style.input, width: 100 }}
                        aria-label={t('researchDisconnect')}
                        min={0}
                        max={300}
                        value={values.researchDisconnectSeconds ?? 15}
                        onChange={(e) => patch({ researchDisconnectSeconds: Math.min(300, Math.max(0, Math.trunc(Number(e.target.value) || 0))) })}
                      />
                    </FieldRow>
                  )}
                  <FieldRow label={t('collapseWorking')} hint={t('collapseWorkingHint')}>
                    <input
                      type="checkbox"
                      aria-label={t('collapseWorking')}
                      checked={values.collapseWorking === true}
                      onChange={(e) => patch({ collapseWorking: e.target.checked })}
                    />
                  </FieldRow>
                </>
              )}
              <FieldRow label={t('chunkSeparator')} hint={t('chunkSeparatorHint')}>
                <input
                  style={{ ...style.input, width: 140 }}
                  value={values.chunkSeparator}
                  onChange={(e) => patch({ chunkSeparator: e.target.value })}
                />
              </FieldRow>
              <FieldRow label={t('chunkSize')}>
                <input
                  style={{ ...style.input, width: 100 }}
                  type="number"
                  value={values.chunkSize}
                  onChange={(e) => patchNumber('chunkSize', e.target.value)}
                />
              </FieldRow>
              <FieldRow label={t('chunkOverlap')}>
                <input
                  style={{ ...style.input, width: 100 }}
                  type="number"
                  value={values.chunkOverlap}
                  onChange={(e) => patchNumber('chunkOverlap', e.target.value)}
                />
              </FieldRow>
              <FieldRow label={t('rrfVectorWeight')} hint={t('rrfVectorWeightHint')}>
                <input
                  style={{ ...style.input, width: 100 }}
                  type="number"
                  step="0.1"
                  min="0.1"
                  max="5"
                  value={values.rrfVectorWeight}
                  onChange={(e) => patchNumber('rrfVectorWeight', e.target.value)}
                />
              </FieldRow>
              <div style={style.warningHint}>{t('chunkChangeWarning')}</div>
            </div>
          )}
        </div>

        {scope === 'global' && researchTotals.length > 0 && (
          <div style={{ borderTop: `1px solid ${C.border}`, marginTop: 12, paddingTop: 16, overflowX: 'auto' }}>
            <Section title={t('researchMode')}>
              <ResearchUsage rows={researchTotals} api={api} t={t} />
            </Section>
          </div>
        )}
      </div>

      {/* footer: 重置 + 保存 */}
      {saveError !== null && (
        <div style={{ ...style.error, marginBottom: 8 }}>{saveError}</div>
      )}
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', borderTop: `1px solid ${C.border}`, paddingTop: 10 }}>
        <button
          style={{ ...style.ghostButton, opacity: dirty ? 1 : 0.45 }}
          disabled={!dirty || busy}
          onClick={() => setValues(initial)}
        >
          <IconRefresh size={13} />{t('reset')}
        </button>
        <button className="kb-primary" style={style.primary} disabled={!dirty || busy || probing} onClick={() => void save()}>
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
