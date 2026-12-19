/**
 * Issue #59 config-scope UI. The panel must let a user see/edit the global
 * retrieval defaults next to a base's overrides, expose the search mode, and
 * keep the vector similarity threshold visible even when reranking is off.
 */
import * as usageTable from '../src/ui/client/usage-table.js'
import { ResearchUsage } from '../src/ui/client/ResearchUsage.js'
import { readFile } from 'node:fs/promises'
import { runInNewContext } from 'node:vm'
import { transform } from 'esbuild'
import { beforeAll, describe, expect, it, vi } from 'vitest'
import { watchLocalModel, type LocalModelStatus } from '../src/ui/client/api.js'
import * as endpoint from '../src/encoder-endpoint.js'
import * as settingsDraft from '../src/ui/client/settings-draft.js'
import * as limits from '../src/setting-limits.js'
import { Config } from '../src/knowledge/config.js'
import { accentSoft, avatarInitial, C, style } from '../src/ui/client/theme.js'

type Element = { type: unknown; props: Record<string, unknown> & { children?: unknown } }
const compiled = new Map<string, string>()

beforeAll(async () => {
  const source = await readFile(new URL('../src/ui/client/rag-config.tsx', import.meta.url), 'utf8')
  compiled.set('rag-config', (await transform(source, { loader: 'tsx', jsx: 'automatic', format: 'cjs', target: 'es2022' })).code)
})

/** Same lightweight React stand-in the issue #57 UI spec uses: callbacks and
 *  rendered elements are inspected without pulling the DSH shell into tests. */
function renderer(exportName: string, props: Record<string, unknown>, watch: typeof watchLocalModel = () => () => {}) {
  const states: unknown[] = []
  const effects: Array<() => unknown> = []
  let cursor = 0
  let mounted = false
  const react = {
    useState: (initial: unknown) => {
      const index = cursor++
      if (!(index in states)) states[index] = typeof initial === 'function' ? initial() : initial
      return [states[index], (next: unknown) => { states[index] = typeof next === 'function' ? next(states[index]) : next }]
    },
    useEffect: (effect: () => unknown) => { if (!mounted) effects.push(effect) },
    useMemo: (factory: () => unknown) => factory(),
  }
  const jsx = (type: unknown, elementProps: Record<string, unknown>): Element => ({ type, props: elementProps })
  const module = { exports: {} as Record<string, (props: Record<string, unknown>) => Element> }
  const modules: Record<string, unknown> = {
    react,
    'react/jsx-runtime': { jsx, jsxs: jsx, Fragment: 'fragment' },
    '../../encoder-endpoint.js': endpoint,
    '../../setting-limits.js': limits,
    './settings-draft.js': settingsDraft,
    './api.js': { watchLocalModel: watch, KnowledgeApi: class {} },
    './theme.js': { accentSoft, C, style },
    './icons.js': { IconRefresh: () => null },
    './usage-table.js': usageTable,
    './ResearchUsage.js': { ResearchUsage },
    './ModelRuntimeStatus.js': { ModelRuntimeStatus: () => null },
    './OcrInstallCard.js': { OcrInstallCard: () => null },
    './working-collapse-model.js': { WORKING_CONFIG_EVENT: 'dsh-knowledge:config-changed' },
  }
  runInNewContext(compiled.get('rag-config')!, {
    module,
    exports: module.exports,
    Date,
    require: (id: string) => {
      if (!(id in modules)) throw new Error(`Unexpected UI dependency ${id}`)
      return modules[id]
    },
    window: { setInterval: () => 1, clearInterval: () => {} },
  })
  return {
    render: (): Element => {
      cursor = 0
      const result = module.exports[exportName](props)
      if (!mounted) {
        mounted = true
        for (const effect of effects) effect()
      }
      return result
    },
  }
}

function elements(value: unknown): Element[] {
  if (Array.isArray(value)) return value.flatMap(elements)
  if (value === null || typeof value !== 'object' || !('props' in value)) return []
  const element = value as Element
  return [element, ...elements(element.props.children)]
}

function text(value: unknown): string {
  if (typeof value === 'string' || typeof value === 'number') return String(value)
  if (Array.isArray(value)) return value.map(text).join('')
  return value !== null && typeof value === 'object' && 'props' in value ? text((value as Element).props.children) : ''
}

const t = (key: string) => key

function makeApi() {
  return {
    getModelSuggestions: vi.fn(async () => ({ embedding: [], local: [], rerank: [], ollamaEmbedding: [], ollamaVision: [] })),
    listLocalModels: vi.fn(async () => []),
    listOllamaModels: vi.fn(async () => ({ models: [] })),
    getLocalModelStatus: vi.fn(async () => ({ model: '', status: 'ready', progress: 100, message: '', runtimeState: 'unloaded' })),
    updateBase: vi.fn(async () => ({})),
    setConfig: vi.fn(async () => config()),
    probeEmbeddingDimensions: vi.fn(async () => 3),
    checkProcessor: vi.fn(async () => ({ version: 'test', tiers: [] })),
  }
}

function config(overrides: Record<string, unknown> = {}) {
  return { ...Config({} as Config), ...overrides }
}

function baseProps(baseConfig: Record<string, unknown> = {}, api = makeApi(), globalOverrides: Record<string, unknown> = {}) {
  return {
    base: { id: 'wiki', name: 'Wiki', documentCount: 2, config: baseConfig },
    globalConfig: config(globalOverrides),
    api,
    t,
    busy: false,
    onSaved: vi.fn(),
  }
}

const sectionTitles = (tree: Element): string[] => elements(tree)
  .map(element => element.props.title)
  .filter((title): title is string => typeof title === 'string')

describe('issue #59 config scope UI', () => {
  it('acknowledges a cleared override while retaining a later edit during save', async () => {
    const api = makeApi()
    let release!: () => void
    api.updateBase.mockImplementationOnce(() => new Promise(resolve => { release = () => resolve({}) }))
    const props = baseProps({ rerankModel: 'base-choice', topK: 3 }, api, { rerankModel: 'global-choice' })
    const ui = renderer('RagConfigPanel', props)
    const save = () => elements(ui.render()).find(el => el.type === 'button' && text(el) === 'save')!
    const field = elements(ui.render()).find(el => el.type === 'input' && el.props.value === 'base-choice')!
    ;(field.props.onChange as Function)({ target: { value: '' } })
    ;(save().props.onClick as Function)()
    await vi.waitFor(() => expect(release).toBeDefined())
    const top = elements(ui.render()).find(el => el.props.max === 50 && el.props.min === 1)!
    ;(top.props.onChange as Function)(9)
    props.base.config = { topK: 3 }
    release()
    await vi.waitFor(() => expect(save().props.disabled).toBe(false))
    expect(elements(ui.render()).some(el => el.props.value === 'global-choice')).toBe(true)
    ;(save().props.onClick as Function)()
    expect(api.updateBase).toHaveBeenLastCalledWith('wiki', { config: { topK: 9 } })
  })

  it('saves a rerank limit override without changing the global default', async () => {
    const api = makeApi()
    const props = baseProps({}, api, { rerankCandidates: 0 })
    const ui = renderer('RagConfigPanel', props)
    const control = elements(ui.render()).find(el => el.props['aria-label'] === 'rerankCandidates')!
    expect(control.props.value).toBe(0)
    ;(control.props.onChange as Function)({ target: { value: '24' } })
    const save = elements(ui.render()).find(el => el.type === 'button' && text(el) === 'save')!
    await (save.props.onClick as Function)()
    expect(api.updateBase).toHaveBeenCalledWith('wiki', { config: { rerankCandidates: 24 } })
    expect(props.globalConfig.rerankCandidates).toBe(0)
  })

  it('preserves a new value for the same field during a save', () => {
    expect(settingsDraft.remainingEdits({ rerankModel: 'new', topK: 9 }, { rerankModel: '', topK: 9 })).toEqual({ rerankModel: 'new' })
  })

  it('keeps sharing locked until the library refresh finishes', async () => {
    let release!: () => void
    const ui = renderer('RagConfigPanel', { ...baseProps(), canManageShared: true,
      onSaved: () => new Promise<void>(done => { release = done }) })
    const sharing = () => elements(elements(ui.render()).find(el => el.type === 'label' && text(el).includes('availableToEveryone'))).find(el => el.type === 'input')!
    ;(sharing().props.onChange as Function)({ target: { checked: true } })
    const save = elements(ui.render()).find(el => el.type === 'button' && text(el) === 'save')!
    ;(save.props.onClick as Function)()
    await vi.waitFor(() => expect(release).toBeDefined())
    expect(sharing().props.disabled).toBe(true)
    release()
    await vi.waitFor(() => expect(sharing().props.disabled).toBe(false))
  })

  it('shows the default encoder for a saved blank local model without changing the stored ID', async () => {
    const api = makeApi()
    const model = 'onnx-community/Qwen3-Embedding-0.6B-ONNX'
    api.getLocalModelStatus.mockResolvedValue({ model, status: 'ready', progress: 100, message: '', runtimeState: 'unloaded' })
    const ui = renderer('RagConfigPanel', baseProps({ embeddingProvider: 'local', embeddingModel: '' }, api))
    ui.render()
    await Promise.resolve()
    const tree = ui.render()
    expect(elements(tree).some(el => el.type === 'select' && el.props.value === model)).toBe(true)
    expect(text(tree)).toContain(' · ' + model)
    expect(api.updateBase).not.toHaveBeenCalled()
  })

  it('includes a watched ready encoder even when the inventory is still empty', async () => {
    const api = makeApi()
    const model = 'test/encoder'
    let publish!: (status: LocalModelStatus) => void
    const ui = renderer('RagConfigPanel', baseProps({ embeddingProvider: 'local', embeddingModel: model }, api),
      (_api, _model, _base, update) => { publish = update; return () => {} })
    ui.render()
    await Promise.resolve()
    const selected = () => elements(ui.render()).some(el => el.type === 'select' && el.props.value === model)
    expect(selected()).toBe(false)
    publish({ model, status: 'ready', progress: 100, message: '', runtimeState: 'unloaded' })
    expect(selected()).toBe(true)
    publish({ model, status: 'idle', progress: 0, message: '', runtimeState: 'unloaded' })
    expect(selected()).toBe(false)
  })

  it('keeps a pending dimension check and its errors in their original scope', async () => {
    const api = makeApi()
    let fail!: (err: Error) => void
    api.probeEmbeddingDimensions.mockImplementationOnce(() => new Promise((_, reject) => { fail = reject }))
    const url = 'https://example.invalid/v1'
    const ui = renderer('RagConfigPanel', baseProps({ embeddingProvider: 'openai', embeddingModel: 'embed', embeddingBaseUrl: url }, api))
    const field = elements(ui.render()).find(e => e.type === 'input' && e.props.value === url)!
    ;(field.props.onChange as Function)({ target: { value: url + '/different' } })
    const button = (key: string) => elements(ui.render()).find(e => e.type === 'button' && text(e) === key)!
    const pending = (button('save').props.onClick as Function)()
    expect(button('scopeGlobal').props.disabled).toBe(true)
    fail(new Error('Failed base probe'))
    await pending
    await vi.waitFor(() => expect(button('scopeGlobal').props.disabled).toBe(false))
    expect(text(ui.render())).toContain('Failed base probe')
    ;(button('scopeGlobal').props.onClick as Function)()
    expect(text(ui.render())).not.toContain('Failed base probe')
  })

  it('warns for a changed remote encoder endpoint and localizes its conflict', async () => {
    const api = makeApi()
    const url = 'https://example.invalid/v1'
    const ui = renderer('RagConfigPanel', baseProps({ embeddingProvider: 'openai', embeddingModel: 'embed', embeddingBaseUrl: url }, api))
    const field = elements(ui.render()).find(e => e.type === 'input' && e.props.value === url)!
    ;(field.props.onChange as Function)({ target: { value: url + '/' } })
    expect(text(ui.render())).not.toContain('embeddingSwitchWarning')
    ;(field.props.onChange as Function)({ target: { value: url + '/different' } })
    expect(text(ui.render())).toContain('embeddingSwitchWarning')
    api.updateBase.mockRejectedValueOnce(Object.assign(new Error('busy'), { code: 'embedding_busy' }))
    const save = elements(ui.render()).find(el => el.type === 'button' && text(el) === 'save')!
    await (save.props.onClick as Function)()
    await vi.waitFor(() => expect(text(ui.render())).toContain('embeddingBusy'))
  })

  it('labels service activity read only while keeping the account action available', async () => {
    const users = ['service', 'alice'].map(userId => ({ userId, searches: 1, tokens: 2, avgMs: 1, lastAt: 0, storageBytes: 0 }))
    const api = { ...makeApi(), usage: async () => ({ users, totals: { searches: 2, tokens: 4, users: 1, storageBytes: 0, totalMs: 2 } }),
      usageTimeseries: async () => [] }
    const ui = renderer('RagConfigPanel', { ...baseProps({}, api), canManageShared: true })
    ui.render()
    await new Promise(resolve => setTimeout(resolve, 0))
    const rows = elements(ui.render()).filter(el => el.type === 'tr')
    const service = rows.find(row => elements(row).some(el => el.props.children === 'usageService'))
    expect(elements(service).some(el => el.props.children === 'usageReadOnly')).toBe(true)
    expect(elements(service).some(el => el.type === 'button')).toBe(false)
    expect(elements(rows).filter(el => el.props.children === 'usageDisable')).toHaveLength(1)
  })

  it.each([true, false])('uses the verified accelerator without CPU files and blocks a blank local choice (ready %s)', async ready => {
    const api = makeApi()
    const model = 'onnx-community/Qwen3-Embedding-0.6B-ONNX'
    api.getLocalModelStatus.mockResolvedValue({ model, status: ready ? 'ready' : 'idle', progress: ready ? 100 : 0, message: '', runtimeState: 'unloaded' })
    const ui = renderer('RagConfigPanel', baseProps({}, api, { embeddingProvider: 'openai', embeddingModel: 'text-embedding-3-small' }))
    ui.render()
    await Promise.resolve()
    const provider = elements(ui.render()).find(e => e.type === 'select' && e.props.value === 'openai')!
    ;(provider.props.onChange as Function)({ target: { value: 'local' } })
    const tree = ui.render()
    const save = elements(tree).find(el => el.type === 'button' && text(el) === 'save')!
    await (save.props.onClick as Function)()
    if (ready) {
      expect(text(tree)).toContain(model)
      expect(api.probeEmbeddingDimensions).toHaveBeenCalledWith({ provider: 'local', baseId: 'wiki', model })
      await vi.waitFor(() => expect(api.updateBase).toHaveBeenCalledWith('wiki', { config: { embeddingProvider: 'local', embeddingModel: model } }))
    } else {
      expect(api.probeEmbeddingDimensions).not.toHaveBeenCalled()
      expect(api.updateBase).not.toHaveBeenCalled()
      expect(text(ui.render())).toContain('selectModelPlaceholder')
    }
  })

  it.each(['imageCaptionOpenAI', 'providerOpenAI'])('requires a model for %s after switching providers', async label => {
    const api = makeApi()
    const props = baseProps({}, api, { embeddingProvider: 'local', embeddingModel: 'old-encoder', embeddingBaseUrl: 'https://models.invalid',
      imageCaptionProvider: 'ollama', imageCaptionModel: 'old-vision' })
    const ui = renderer('RagConfigPanel', { ...props, canModels: false })
    const provider = elements(ui.render()).find(e => e.type === 'select' && text(e).includes(label))!
    ;(provider.props.onChange as Function)({ target: { value: 'openai' } })
    const save = elements(ui.render()).find(el => el.type === 'button' && text(el) === 'save')!
    await (save.props.onClick as Function)()
    expect(api.updateBase).not.toHaveBeenCalled()
    expect(text(ui.render())).toContain('selectModelPlaceholder')
  })

  it('lets settings-only operators supply both Ollama model IDs without model discovery', async () => {
    const api = makeApi()
    const props = baseProps({}, api, { embeddingProvider: 'none', imageCaptionProvider: 'off' })
    const ui = renderer('RagConfigPanel', { ...props, canModels: false })
    for (const label of ['imageCaptionOllama', 'providerOllama']) {
      const provider = elements(ui.render()).find(e => e.type === 'select' && text(e).includes(label))!
      ;(provider.props.onChange as Function)({ target: { value: 'ollama' } })
    }
    const inputs = elements(ui.render()).filter(e => e.type === 'input')
    const vision = inputs.find(e => e.props.placeholder === 'visionModelPlaceholder')!
    const encoder = inputs.find(e => e.props['aria-label'] === 'embeddingModel')!
    ;(vision.props.onChange as Function)({ target: { value: 'vision:model' } })
    ;(encoder.props.onChange as Function)({ target: { value: 'embed:model' } })
    const save = elements(ui.render()).find(el => el.type === 'button' && text(el) === 'save')!
    await (save.props.onClick as Function)()
    expect(api.updateBase).toHaveBeenCalledWith('wiki', { config: expect.objectContaining({
      embeddingModel: 'embed:model', imageCaptionModel: 'vision:model', embeddingProvider: 'ollama', imageCaptionProvider: 'ollama',
    }) })
    expect(api.listOllamaModels).not.toHaveBeenCalled()
    expect(api.getLocalModelStatus).not.toHaveBeenCalled()
    expect(api.probeEmbeddingDimensions).not.toHaveBeenCalled()
  })

  it('keeps the similarity threshold visible for vector search with reranking off', () => {
    for (const searchMode of ['vector', 'auto', 'hybrid']) {
      const vector = renderer('RagConfigPanel', baseProps({ searchMode, rerankModel: '', similarityThreshold: 0.5 })).render()
      expect(sectionTitles(vector)).toContain('threshold')
    }

    const lexical = renderer('RagConfigPanel', baseProps({ searchMode: 'lexical', rerankModel: '' })).render()
    expect(sectionTitles(lexical)).not.toContain('threshold')
  })

  it.each([
    { smb: { server: 'dc1', share: 'Data' }, notificationWebhookUrl: '', ovModelDir: '', embeddingApiKey: '' },
    { ownerId: 'alice', shared: false, imageCaptionApiKey: '' },
  ])('only saves the edited top-K field from a redacted base summary %j', async summary => {
    const api = makeApi()
    const props = { ...baseProps({ ...summary, topK: 4 }, api), canManageShared: true }
    const ui = renderer('RagConfigPanel', props)
    const slider = elements(ui.render()).find(element => element.props.max === 50 && element.props.min === 1)!
    ;(slider.props.onChange as (v: number) => void)(9)
    // A refresh in another tab must not turn untouched fields into edits.
    props.base.config = { ...props.base.config, searchMode: 'lexical' }
    const save = elements(ui.render()).find(element => element.type === 'button' && text(element) === 'save')!
    await (save.props.onClick as () => Promise<void>)()
    expect(api.updateBase).toHaveBeenCalledExactlyOnceWith('wiki', { config: { topK: 9 } })
  })

  it('switches to global defaults and saves only the changed field through setConfig', async () => {
    const api = makeApi()
    const ui = renderer('RagConfigPanel', baseProps({ searchMode: 'vector', similarityThreshold: 0.5 }, api))
    ui.render()

    const globalTab = elements(ui.render()).find(element => element.type === 'button' && text(element) === 'scopeGlobal')!
    expect(globalTab).toBeDefined()
    ;(globalTab.props.onClick as () => void)()

    const scoped = ui.render()
    expect(text(scoped)).toContain('scopeGlobalHint')
    expect(text(scoped)).not.toContain('scopeBaseHint')

    const modeSelect = elements(scoped).find(element => element.type === 'select'
      && elements(element).some(child => child.type === 'option' && child.props.value === 'vector'))!
    expect(modeSelect).toBeDefined()
    ;(modeSelect.props.onChange as (event: unknown) => void)({ target: { value: 'vector' } })

    const changed = ui.render()
    const save = elements(changed).find(element => element.type === 'button' && text(element) === 'save')!
    await (save.props.onClick as () => Promise<void>)()

    expect(api.setConfig).toHaveBeenCalledExactlyOnceWith({ searchMode: 'vector' })
    expect(api.updateBase).not.toHaveBeenCalled()
  })

  it.each([[undefined, 4, 0], [0, 0, 64], [12, 12, 3]])('edits the global local CPU reserve without changing thread overrides (saved %s)', async (stored, displayed, next) => {
    const api = makeApi()
    const props = baseProps({ localEmbeddingCpuReserve: 2 }, api, {
      embeddingProvider: 'local', localEmbeddingCpuReserve: stored, localEmbeddingCpuThreads: 8,
    })
    const ui = renderer('RagConfigPanel', props)
    const field = () => elements(ui.render()).find(el => el.props.id === 'embedding-cpu-reserve-wiki')
    const button = (label: string) => elements(ui.render()).find(el => el.type === 'button' && text(el) === label)!
    expect(field()).toBeUndefined()
    ;(button('scopeGlobal').props.onClick as Function)()
    expect(field()?.props).toMatchObject({ type: 'number', min: 0, max: 64, step: 1, value: displayed })
    expect(text(ui.render())).toContain('localEmbeddingCpuReserveHint')
    ;(field()!.props.onChange as Function)({ target: { value: String(displayed) } })
    expect(button('save').props.disabled).toBe(true)
    ;(field()!.props.onChange as Function)({ target: { value: String(next) } })
    expect(button('save').props.disabled).toBe(false)
    ;(button('save').props.onClick as Function)()
    await vi.waitFor(() => expect(api.setConfig).toHaveBeenCalledExactlyOnceWith({ localEmbeddingCpuReserve: next }))
    expect(api.updateBase).not.toHaveBeenCalled()
    expect(api.probeEmbeddingDimensions).not.toHaveBeenCalled()
  })

  it('rejects invalid CPU reserves, resets the draft and drops local edits when switching to a remote provider', async () => {
    const api = makeApi()
    const props = baseProps({}, api, { embeddingProvider: 'local', localEmbeddingCpuReserve: 7 })
    const ui = renderer('RagConfigPanel', props)
    const field = () => elements(ui.render()).find(el => el.props.id === 'embedding-cpu-reserve-wiki')
    const button = (label: string) => elements(ui.render()).find(el => el.type === 'button' && text(el) === label)!
    ;(button('scopeGlobal').props.onClick as Function)()
    for (const value of ['', '-1', '1.5', '65']) {
      ;(field()!.props.onChange as Function)({ target: { value } })
      expect(field()!.props['aria-invalid']).toBe(true)
      expect(text(ui.render())).toContain('localEmbeddingCpuReserveInvalid')
      expect(button('reset').props.disabled).toBe(false)
      expect(button('save').props.disabled).toBe(true)
    }
    ;(button('8').props.onClick as Function)()
    expect(button('save').props.disabled).toBe(true)
    ;(button('save').props.onClick as Function)()
    expect(api.setConfig).not.toHaveBeenCalled()
    ;(button('reset').props.onClick as Function)()
    expect(field()?.props.value).toBe(7)
    expect(field()?.props['aria-invalid']).toBe(false)
    ;(field()!.props.onChange as Function)({ target: { value: '0' } })
    ;(button('scopeBase').props.onClick as Function)()
    expect(field()).toBeUndefined()
    expect(button('save').props.disabled).toBe(true)
    ;(button('scopeGlobal').props.onClick as Function)()
    expect(field()?.props.value).toBe(7)
    ;(field()!.props.onChange as Function)({ target: { value: '5' } })
    const provider = elements(ui.render()).find(el => el.type === 'select' && el.props.value === 'local')!
    ;(provider.props.onChange as Function)({ target: { value: 'none' } })
    expect(field()).toBeUndefined()
    ;(button('save').props.onClick as Function)()
    await vi.waitFor(() => expect(api.setConfig).toHaveBeenCalledExactlyOnceWith({ embeddingProvider: 'none' }))
  })

  it('hides the local CPU reserve for remote providers and hosts without an editable global configuration', () => {
    for (const provider of ['none', 'openai', 'ollama', 'local']) {
      const props = baseProps({}, makeApi(), { embeddingProvider: provider })
      if (provider === 'local') Reflect.deleteProperty(props.api, 'setConfig')
      const ui = renderer('RagConfigPanel', props)
      const global = elements(ui.render()).find(el => el.type === 'button' && text(el) === 'scopeGlobal')!
      ;(global.props.onClick as Function)()
      expect(text(ui.render())).not.toContain('localEmbeddingCpuReserve')
    }
  })

  it('keeps the base scope save path intact and shows the effective values', async () => {
    const api = makeApi()
    const ui = renderer('RagConfigPanel', baseProps({}, api, { embeddingProvider: 'local', embeddingModel: 'test/model' }))
    const tree = ui.render()
    expect(text(tree)).toContain('effectiveConfig')
    expect(text(tree)).toContain('scopeBaseHint')

    const token = elements(tree).find(element => element.type === 'button' && text(element) === '4')!
    expect(token).toBeDefined()
    ;(token.props.onClick as () => void)()
    const changed = ui.render()
    const save = elements(changed).find(element => element.type === 'button' && text(element) === 'save')!
    await (save.props.onClick as () => Promise<void>)()

    expect(api.updateBase).toHaveBeenCalledExactlyOnceWith('wiki', { config: { embeddingBatchSize: 4 } })
    expect(api.setConfig).not.toHaveBeenCalled()
  })

  it('keeps the effective summary on saved values until the parent refreshes', async () => {
    const api = makeApi()
    const props = baseProps({ searchMode: 'vector', similarityThreshold: 0.5 }, api)
    const ui = renderer('RagConfigPanel', props)
    const tree = ui.render()
    const modeSelect = elements(tree).find(element => element.type === 'select'
      && elements(element).some(child => child.type === 'option' && child.props.value === 'vector'))!
    ;(modeSelect.props.onChange as (event: unknown) => void)({ target: { value: 'lexical' } })

    const effectiveText = () => text(elements(ui.render()).find(element => element.type === 'div'
      && text(element).startsWith('effectiveConfig:')))
    expect(effectiveText()).toContain('modeVector')
    expect(api.updateBase).not.toHaveBeenCalled()
    const save = elements(ui.render()).find(element => element.type === 'button' && text(element) === 'save')!
    await (save.props.onClick as () => Promise<void>)()
    expect(effectiveText()).toContain('modeVector')
    props.base.config = { searchMode: 'lexical', similarityThreshold: 0.5 }
    expect(effectiveText()).toContain('modeLexical')
  })

  it('invalidates a processor result when editing the saved endpoint', async () => {
    const props = baseProps({ documentProcessorProvider: 'mineru-local', mineruLocalUrl: 'http://old.invalid' })
    const ui = renderer('RagConfigPanel', props)
    const check = elements(ui.render()).find(el => el.type === 'button' && text(el) === 'processorCheck')!
    ;(check.props.onClick as () => void)()
    await vi.waitFor(() => expect(text(ui.render())).toContain('processorCheckSuccess'))
    const endpoint = elements(ui.render()).find(el => el.type === 'input' && el.props.value === 'http://old.invalid')!
    ;(endpoint.props.onChange as Function)({ target: { value: 'http://new.invalid' } })
    const save = elements(ui.render()).find(el => el.type === 'button' && text(el) === 'save')!
    await (save.props.onClick as Function)()
    await vi.waitFor(() => expect(props.onSaved).toHaveBeenCalled())
    props.base.config.mineruLocalUrl = 'http://new.invalid'
    expect(text(ui.render())).not.toContain('processorCheckSuccess')
  })

  it.each(['mineru', 'mineru-local'])('clears masked overrides only after deliberate edits for %s', async provider => {
    const api = makeApi()
    const ui = renderer('RagConfigPanel', baseProps({ documentProcessorProvider: provider, imageCaptionProvider: 'openai',
      embeddingProvider: 'openai', embeddingModel: 'configured', embeddingBaseUrl: 'https://models.invalid' }, api))
    const reset = elements(ui.render()).filter(el => el.type === 'button' && text(el) === 'inheritApiKey')
    expect(reset).toHaveLength(4)
    for (const button of reset) (button.props.onClick as Function)()
    const save = elements(ui.render()).find(el => el.type === 'button' && text(el) === 'save')!
    await (save.props.onClick as Function)()
    expect(api.updateBase).toHaveBeenCalledWith('wiki', { config: {
      embeddingApiKey: '', imageCaptionApiKey: '', rerankApiKey: '', [provider === 'mineru' ? 'mineruApiKey' : 'mineruLocalApiKey']: '',
    } })
  })

  it('probes an updated base model without resending a redacted connection', async () => {
    const api = makeApi()
    const props = baseProps({ embeddingProvider: 'openai', embeddingModel: 'first-model',
      embeddingBaseUrl: 'https://models.invalid/v1', embeddingApiKey: '' }, api)
    props.base.documentCount = 0
    const ui = renderer('RagConfigPanel', props)
    const model = elements(ui.render()).find(el => el.type === 'input' && el.props.value === 'first-model')!
    ;(model.props.onChange as (event: unknown) => void)({ target: { value: 'second-model' } })
    const save = elements(ui.render()).find(el => el.type === 'button' && text(el) === 'save')!
    await (save.props.onClick as () => Promise<void>)()
    expect(api.probeEmbeddingDimensions).toHaveBeenCalledExactlyOnceWith({ baseId: 'wiki', provider: 'openai', model: 'second-model' })
    expect(api.listOllamaModels).not.toHaveBeenCalled()
  })

  it.each([[' 📚 Manuals', '📚'], ['𠮷野', '𠮷'], ['👨‍👩‍👦 Team', '👨‍👩‍👦'], ['école', 'É'], ['', '?']])(
    'keeps the first grapheme of %s in the avatar', (name, initial) => expect(avatarInitial(name)).toBe(initial))

  it('shows effective legacy limits without rewriting unrelated overrides', async () => {
    const api = makeApi()
    const config = { topK: 99, embeddingBatchSize: 1024 }
    const ui = renderer('RagConfigPanel', baseProps(config, api, { embeddingProvider: 'local', embeddingModel: 'test/model' }))
    const tree = elements(ui.render())
    const top = tree.find(el => el.props.max === 50 && el.props.min === 1)!
    const batch = tree.find(el => el.props.id === 'embedding-batch-wiki')!
    expect.soft(top.props.value).toBe(50)
    expect.soft(batch.props.value).toBe(512)
    expect(config).toEqual({ topK: 99, embeddingBatchSize: 1024 })
    ;(top.props.onChange as (value: number) => void)(12)
    const save = elements(ui.render()).find(el => el.type === 'button' && text(el) === 'save')!
    await (save.props.onClick as () => Promise<void>)()
    expect(api.updateBase).toHaveBeenCalledExactlyOnceWith('wiki', { config: { topK: 12 } })
  })

  it('displays and saves the same chunk and interval limits as the indexer', async () => {
    const api = makeApi()
    const ui = renderer('RagConfigPanel', baseProps({ chunkSize: 1024, chunkOverlap: 200, importConcurrency: 64 }, api))
    const advanced = elements(ui.render()).find(el => el.type === 'button' && text(el).includes('advancedSettings'))!
    ;(advanced.props.onClick as () => void)()
    const number = (max: number) => elements(ui.render()).find(el => el.type === 'input' && el.props.max === max)!
    expect(number(8).props.value).toBe(8)
    const type = (max: number, value: string) => (number(max).props.onChange as (event: unknown) => void)({ target: { value } })
    const edit = (max: number, value: string) => {
      type(max, value)
      ;(number(max).props.onBlur as () => void)()
    }
    for (const raw of ['', '8', '80', '800']) {
      type(100_000, raw)
      expect(number(100_000).props.value).toBe(raw)
      expect(number(1023).props.value).toBe(200)
    }
    ;(number(100_000).props.onBlur as () => void)()
    expect(number(799).props.value).toBe(200)
    edit(100_000, '10')
    expect(number(100_000).props.value).toBe(64)
    expect(number(63).props.value).toBe(63)
    edit(63, '100')
    edit(1_000_000, '2000000')
    edit(8760, '9999')
    const save = elements(ui.render()).find(el => el.type === 'button' && text(el) === 'save')!
    await (save.props.onClick as () => Promise<void>)()
    expect(api.updateBase).toHaveBeenCalledWith('wiki', { config: {
      chunkSize: 64, chunkOverlap: 63, chunkTokenLimit: 1_000_000, urlRefreshHours: 8760,
    } })
  })

  it.each([
    ['ollama', false, 'noOllamaModels'],
    ['ollama', true, 'ollamaUnreachable'],
    ['local', false, 'noLocalModelsReady'],
    ['local', true, 'pipelineUnavailable'],
  ] as const)('keeps the saved %s model visible when inventory fails (%s)', async (provider, failed, status) => {
    const api = makeApi()
    if (failed) {
      api.listLocalModels.mockRejectedValue(new Error('offline'))
      api.listOllamaModels.mockRejectedValue(new Error('offline'))
    }
    const ui = renderer('RagConfigPanel', baseProps({ embeddingProvider: provider, embeddingModel: 'saved-id' }, api))
    ui.render()
    await new Promise(resolve => setTimeout(resolve, 0))
    const select = elements(ui.render()).find(el => el.type === 'select' && text(el).includes('saved-id'))!
    const placeholders = elements(select).filter(el => el.type === 'option' && el.props.value === '')
    expect(placeholders.map(text)).toEqual(['saved-id — ' + status])
  })

  it('displays escaped separators without silently changing a populated Ollama encoder', async () => {
    const api = makeApi()
    api.listOllamaModels.mockResolvedValue({ models: [{ name: 'small:latest' }] as never[] })
    const ui = renderer('RagConfigPanel', baseProps({ embeddingProvider: 'ollama', embeddingModel: 'small' }, api))
    const advanced = elements(ui.render()).find(el => el.type === 'button' && text(el).includes('advancedSettings'))!
    ;(advanced.props.onClick as Function)()
    await Promise.resolve()
    const tree = ui.render()
    const separator = elements(tree).find(el => el.type === 'input' && el.props.value === '\\n\\n')!
    ;(separator.props.onChange as Function)({ target: { value: '\\t' } })
    const save = elements(ui.render()).find(el => el.type === 'button' && text(el) === 'save')!
    await (save.props.onClick as Function)()
    expect(api.updateBase).toHaveBeenCalledWith('wiki', { config: { chunkSeparator: '\t' } })
    expect(api.probeEmbeddingDimensions).not.toHaveBeenCalled()
  })

  it('ignores a late Ollama suggestion after switching scopes', async () => {
    const api = makeApi()
    let release!: () => void
    const waiting = new Promise<void>(resolve => { release = resolve })
    api.listOllamaModels.mockImplementationOnce(async () => {
      await waiting
      return { models: [{ name: 'small:latest' }] as never[] }
    })
    const props = baseProps({ embeddingProvider: 'ollama', embeddingModel: 'small' }, api,
      { embeddingProvider: 'openai', embeddingModel: 'different' })
    const ui = renderer('RagConfigPanel', props)
    const globalTab = elements(ui.render()).find(el => el.type === 'button' && text(el) === 'scopeGlobal')!
    ;(globalTab.props.onClick as () => void)()
    release()
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(elements(ui.render()).some(el => el.type === 'input' && el.props.value === 'different')).toBe(true)
  })

  it.each([undefined, 'embedding_rebuild'])('shows the affected base after a rejected global save (%s)', async code => {
    const api = makeApi()
    api.setConfig.mockRejectedValueOnce(Object.assign(new Error('Archive still uses the old model'), { code }))
    const props = baseProps({}, api, { embeddingProvider: 'openai', embeddingModel: 'old-model', embeddingBaseUrl: 'https://models.invalid/v1' })
    const ui = renderer('RagConfigPanel', props)
    const globalTab = elements(ui.render()).find(element => element.type === 'button' && text(element) === 'scopeGlobal')!
    ;(globalTab.props.onClick as () => void)()
    const modelInput = elements(ui.render()).find(element => element.type === 'input' && element.props.value === 'old-model')!
    ;(modelInput.props.onChange as (event: unknown) => void)({ target: { value: 'new-model' } })
    const save = elements(ui.render()).find(element => element.type === 'button' && text(element) === 'save')!
    await (save.props.onClick as () => Promise<void>)()
    expect(api.probeEmbeddingDimensions).toHaveBeenCalledOnce()
    await vi.waitFor(() => expect(text(ui.render())).toContain('Archive still uses the old model'))
    if (code) expect(text(ui.render())).toContain('embeddingInheritedWarning')
    expect(api.setConfig).toHaveBeenCalledExactlyOnceWith({ embeddingModel: 'new-model' })
    expect(props.onSaved).not.toHaveBeenCalled()
  })
})

it('serializes slow model polls and ignores late replies from the previous base', async () => {
  vi.useFakeTimers()
  const replies: Array<(status: LocalModelStatus) => void> = []
  const api = { getLocalModelStatus: vi.fn((_model?: string, _base?: string, _signal?: AbortSignal) =>
    new Promise<LocalModelStatus>(resolve => replies.push(resolve))) }
  const update = vi.fn()
  const stop = watchLocalModel(api, 'model', 'a', update)
  try {
    await vi.advanceTimersByTimeAsync(5000)
    expect(api.getLocalModelStatus).toHaveBeenCalledTimes(1)
    stop()
    expect(api.getLocalModelStatus.mock.calls[0]?.[2]?.aborted).toBe(true)
    const done = watchLocalModel(api, 'model', 'b', update)
    const ready = { model: 'model', status: 'ready', progress: 100, message: '' } as const
    replies[1]!(ready)
    replies[0]!({ ...ready, status: 'downloading' })
    await vi.advanceTimersByTimeAsync(799)
    expect(update).toHaveBeenCalledExactlyOnceWith(ready)
    expect(api.getLocalModelStatus).toHaveBeenCalledTimes(2)
    await vi.advanceTimersByTimeAsync(1)
    expect(api.getLocalModelStatus).toHaveBeenCalledTimes(3)
    done()
    replies[2]!(ready)
    await vi.advanceTimersByTimeAsync(1000)
    expect(update).toHaveBeenCalledTimes(1)
    expect(vi.getTimerCount()).toBe(0)
  } finally { stop(); vi.useRealTimers() }
})
