/**
 * Behavioural checks for the managed OCR card: install/cancel/remove actions,
 * 2 s active polling, progress bytes and the legacy "detected" posture. The
 * shell supplies React; this harness runs the shipped component and callbacks
 * without a DOM.
 */
import { readFile } from 'node:fs/promises'
import { transform } from 'esbuild'
import { beforeAll, describe, expect, it, vi } from 'vitest'
import { accentSoft, C, style } from '../src/ui/client/theme.js'

type Element = { type: unknown; props: Record<string, unknown> & { children?: unknown } }
type Component = (props: Record<string, unknown>) => Element
const t = (key: string) => key
let code = ''

beforeAll(async () => {
  const source = await readFile(new URL('../src/ui/client/OcrInstallCard.tsx', import.meta.url), 'utf8')
  code = (await transform(source, { loader: 'tsx', jsx: 'automatic', format: 'cjs', target: 'es2022' })).code
})

function renderer(api: Record<string, unknown>, props: Record<string, unknown> = {}): { render: () => Element } {
  const states: unknown[] = []
  const effects: Array<() => unknown> = []
  let cursor = 0
  let mounted = false
  const react = {
    useRef<T>(current: T) { return react.useState({ current })[0] },
    useState<T>(initial: T | (() => T)): [T, (value: T | ((previous: T) => T)) => void] {
      const index = cursor++
      if (!(index in states)) states[index] = typeof initial === 'function' ? (initial as () => T)() : initial
      return [states[index] as T, value => {
        states[index] = typeof value === 'function' ? (value as (previous: T) => T)(states[index] as T) : value
      }]
    },
    useEffect(effect: () => unknown) { if (!mounted) effects.push(effect) },
  }
  const jsx = (type: unknown, elementProps: Element['props']): Element => ({ type, props: elementProps })
  const module = { exports: {} as Record<string, Component> }
  const requireModule = (id: string): unknown => {
    if (id === 'react') return react
    if (id === 'react/jsx-runtime') return { jsx, jsxs: jsx, Fragment: 'fragment' }
    if (id === './theme.js') return { accentSoft, C, style }
    if (id === './icons.js') return new Proxy({}, { get: () => () => null })
    throw new Error(`Unexpected UI dependency ${id}`)
  }
  // `new Function` keeps the component in this realm so the mount effect's
  // promise continuations run on the normal microtask queue (a vm context
  // defers them, which would make this harness assert a stale first render).
  const factory = new Function('module', 'exports', 'require', 'window', code) as (
    module: { exports: Record<string, Component> },
    exports: Record<string, Component>,
    require: (id: string) => unknown,
    window: { setInterval: () => number; clearInterval: () => void },
  ) => void
  factory(module, module.exports, requireModule, { setInterval: () => 1, clearInterval: () => {} })
  return {
    render: () => {
      cursor = 0
      const tree = module.exports.OcrInstallCard!({ api, t, ...props })
      if (!mounted) {
        mounted = true
        for (const effect of effects) effect()
      }
      return tree
    },
  }
}

function elements(value: unknown): Element[] {
  if (Array.isArray(value)) return value.flatMap(elements)
  if (typeof value !== 'object' || value === null || !('props' in value)) return []
  const element = value as Element
  return [element, ...elements(element.props.children)]
}

function text(value: unknown): string {
  if (typeof value === 'string' || typeof value === 'number') return String(value)
  if (Array.isArray(value)) return value.map(text).join('')
  if (typeof value === 'object' && value !== null && 'props' in value) return text((value as Element).props.children)
  return ''
}

function button(tree: Element, label: string): Element | undefined {
  return elements(tree).find(element => element.type === 'button' && text(element).includes(label))
}

async function settle(): Promise<void> {
  for (let count = 0; count < 10; count += 1) await Promise.resolve()
}

function status(patch: Record<string, unknown> = {}) {
  return {
    state: 'idle', progress: 0, receivedBytes: 0, totalBytes: 0, message: '',
    root: '/tmp/ocr3', managed: false, legacyDetected: false, ...patch,
  }
}

function apiFixture(initial: Record<string, unknown>, overrides: Record<string, unknown> = {}) {
  return {
    getOcrInstallStatus: vi.fn(async () => initial),
    getConfig: vi.fn(async () => ({ ocrInstallDir: '' })),
    installOcr: vi.fn(async () => status({ state: 'downloading', message: 'Starting' })),
    cancelOcrInstall: vi.fn(async () => status({ state: 'downloading', message: 'Cancelling' })),
    removeOcrInstall: vi.fn(async () => ({ removed: true, root: '/tmp/ocr3' })),
    setConfig: vi.fn(async (value: { ocrInstallDir: string }) => ({ ocrInstallDir: value.ocrInstallDir })),
    ...overrides,
  }
}

describe('managed OCR settings card', () => {
  it('renders dedicated OvisOCR3 copy keys instead of PaddleOCR copy keys', () => {
    const panel = renderer(apiFixture(status()))
    const rendered = text(panel.render())
    expect(rendered).toContain('ocr3Title')
    expect(rendered).toContain('ocr3Desc')
    expect(rendered).not.toContain('ocrTitle')
    expect(rendered).not.toContain('ocrDesc')
  })

  it('keeps a directory edit if initial config arrives late', async () => {
    let complete!: (value: unknown) => void
    const panel = renderer(apiFixture(status(), { getConfig: () => new Promise(resolve => { complete = resolve }) }))
    const input = () => elements(panel.render()).find(element => element.type === 'input' && element.props.placeholder)!
    ;(input().props.onChange as (event: { target: { value: string } }) => void)({ target: { value: '/new' } })
    complete({ ocrInstallDir: '/old' })
    await settle()
    expect(input().props.value).toBe('/new')
  })

  it('cannot reset a custom directory before configuration loads and allows retry', async () => {
    const api = apiFixture(status(), { getConfig: vi.fn().mockRejectedValueOnce(new Error('config offline')).mockResolvedValue({ ocrInstallDir: '/my-ocr' }) })
    const panel = renderer(api)
    const save = () => button(panel.render(), t('save'))!
    expect(save().props.disabled).toBe(true)
    await settle()
    expect(text(panel.render())).toContain('config offline')
    expect(save().props.disabled).toBe(true)
    ;(save().props.onClick as () => void)()
    expect(api.setConfig).not.toHaveBeenCalled()
    await (button(panel.render(), t('localModelRetry'))!.props.onClick as () => Promise<void>)()
    expect(elements(panel.render()).find(el => el.type === 'input' && el.props.placeholder)!.props.value).toBe('/my-ocr')
    expect(save().props.disabled).toBe(true)
  })

  it('drops a removed installation when its status refresh fails and retries', async () => {
    const ready = status({ state: 'ready', managed: true, removable: true, revision: 'v1' })
    const getOcrInstallStatus = vi.fn().mockResolvedValueOnce(ready).mockRejectedValueOnce(new Error('refresh offline')).mockResolvedValue(status())
    const panel = renderer(apiFixture(ready, { getOcrInstallStatus }))
    panel.render()
    await settle()
    for (const key of ['ocrRemovePipeline', 'ocrConfirmRemove']) {
      ;(button(panel.render(), t(key))!.props.onClick as () => void)()
      await settle()
    }
    expect(button(panel.render(), t('ocrRemovePipeline'))).toBeUndefined()
    expect(text(panel.render())).toContain('refresh offline')
    await (button(panel.render(), t('localModelRetry'))!.props.onClick as () => Promise<void>)()
    expect(button(panel.render(), t('ocrInstall'))).toBeDefined()
  })

  it('offers cleanup but no managed installation on unsupported platforms', async () => {
    const panel = renderer(apiFixture(status({ supported: false, removable: true, revision: 'v1' })))
    panel.render()
    await settle()
    expect(button(panel.render(), t('ocrInstall'))).toBeUndefined()
    expect(button(panel.render(), t('ocrRemovePartial'))).toBeDefined()
    expect(text(panel.render())).toContain(t('ocrInstallUnsupported'))
  })

  it('lets the operator retry a failed initial OCR status read', async () => {
    const api = apiFixture(status(), { getOcrInstallStatus: vi.fn().mockRejectedValueOnce(new Error('offline')).mockResolvedValue(status()) })
    const panel = renderer(api)
    panel.render()
    await settle()
    expect(text(panel.render())).toContain('offline')
    await (button(panel.render(), t('localModelRetry'))!.props.onClick as () => Promise<void>)()
    expect(button(panel.render(), t('ocrInstall'))).toBeDefined()
    expect(text(panel.render())).not.toContain('offline')
  })

  it('shows an install button when idle and starts the managed install', async () => {
    const api = apiFixture(status())
    const panel = renderer(api)
    panel.render()
    await settle()
    const idle = panel.render()
    const install = button(idle, t('ocrInstall'))
    expect(install).toBeDefined()
    ;(install!.props.onClick as () => void)()
    await settle()
    expect(api.installOcr).toHaveBeenCalledTimes(1)
    expect(button(panel.render(), t('cancel'))).toBeDefined()
  })

  it('reports legacy installs as detected and offers neither install nor remove', async () => {
    const api = apiFixture(status({ state: 'ready', progress: 100, legacyDetected: true }))
    const panel = renderer(api)
    panel.render()
    await settle()
    const tree = panel.render()
    expect(text(tree)).toContain(t('ocrStateDetected'))
    expect(text(tree)).toContain(t('ocrLegacyDetectedHint'))
    expect(button(tree, t('ocrInstall'))).toBeUndefined()
    expect(button(tree, t('ocrRemovePipeline'))).toBeUndefined()
  })

  it('shows progress bytes while active and cancels from the card', async () => {
    const api = apiFixture(status({ state: 'downloading', progress: 42, receivedBytes: 100, totalBytes: 200 }))
    const panel = renderer(api)
    panel.render()
    await settle()
    const tree = panel.render()
    expect(text(tree)).toContain('42%')
    expect(text(tree)).toContain('100 B / 200 B')
    const cancel = button(tree, t('cancel'))
    expect(cancel).toBeDefined()
    ;(cancel!.props.onClick as () => void)()
    await settle()
    expect(api.cancelOcrInstall).toHaveBeenCalledTimes(1)
  })

  it('honors an explicit refusal to remove even when a ready revision is present', async () => {
    const panel = renderer(apiFixture(status({ state: 'ready', managed: true, revision: 'first', removable: false })))
    panel.render()
    await settle()
    expect(button(panel.render(), t('ocrRemovePipeline'))).toBeUndefined()
  })

  it('requires a second click before removing the managed install', async () => {
    const api = apiFixture(status({ state: 'ready', progress: 100, managed: true, revision: 'first' }))
    const panel = renderer(api)
    panel.render()
    await settle()
    const first = button(panel.render(), t('ocrRemovePipeline'))
    expect(first).toBeDefined()
    ;(first!.props.onClick as () => void)()
    await settle()
    expect(api.removeOcrInstall).not.toHaveBeenCalled()
    const confirm = button(panel.render(), t('ocrConfirmRemove'))
    expect(confirm).toBeDefined()
    ;(confirm!.props.onClick as () => void)()
    await settle()
    expect(api.removeOcrInstall).toHaveBeenCalledExactlyOnceWith({ root: '/tmp/ocr3', revision: 'first' })
  })

  it('keeps a rejected installation visible after the automatic status refresh', async () => {
    const api = apiFixture(status(), { installOcr: vi.fn().mockRejectedValue(new Error('Processing paused')) })
    const panel = renderer(api)
    panel.render()
    await settle()
    ;(button(panel.render(), t('ocrInstall'))!.props.onClick as () => void)()
    await settle()
    expect(api.getOcrInstallStatus).toHaveBeenCalledTimes(2)
    expect(text(panel.render())).toContain('Processing paused')
  })

  it('drops a pending confirmation when the operator edits the install directory', async () => {
    const api = apiFixture(status({ state: 'ready', managed: true, revision: 'first' }))
    const panel = renderer(api)
    panel.render()
    await settle()
    ;(button(panel.render(), t('ocrRemovePipeline'))!.props.onClick as () => void)()
    const input = elements(panel.render()).find(element => element.type === 'input' && element.props.placeholder)!
    ;(input.props.onChange as (event: { target: { value: string } }) => void)({ target: { value: 'other' } })
    expect(button(panel.render(), t('ocrConfirmRemove'))).toBeUndefined()
    expect(api.removeOcrInstall).not.toHaveBeenCalled()
  })

  it('saves the managed install directory through the config API', async () => {
    const api = apiFixture(status())
    const panel = renderer(api)
    panel.render()
    await settle()
    const input = elements(panel.render()).find(element => element.type === 'input' && element.props.placeholder)!
    ;(input.props.onChange as (event: { target: { value: string } }) => void)({ target: { value: '  /data/ocr3  ' } })
    const save = button(panel.render(), t('save'))
    expect(save).toBeDefined()
    ;(save!.props.onClick as () => void)()
    await settle()
    expect(api.setConfig).toHaveBeenCalledWith({ ocrInstallDir: '/data/ocr3' })
  })

  it('exposes and saves CPU OCR fallback and VRAM reserve in standalone compact mode', async () => {
    const api = apiFixture(status(), {
      getConfig: vi.fn(async () => ({ ocrInstallDir: '', ocrCpuFallback: false, ocrMinFreeGpuMiB: 4096 })),
      setConfig: vi.fn(async (patch: Record<string, unknown>) => ({ ocrInstallDir: '', ocrCpuFallback: false, ocrMinFreeGpuMiB: 4096, ...patch })),
    })
    const panel = renderer(api, { compact: true })
    panel.render()
    await settle()
    expect(api.getConfig).toHaveBeenCalledTimes(1)
    const tree = panel.render()
    const checkbox = elements(tree).find(el => el.type === 'input' && el.props.type === 'checkbox')
    const reserveInput = elements(tree).find(el => el.type === 'input' && el.props.type === 'number')
    expect(checkbox).toBeDefined()
    expect(reserveInput).toBeDefined()
    ;(checkbox!.props.onChange as (e: { currentTarget: { checked: boolean } }) => void)({ currentTarget: { checked: true } })
    ;(reserveInput!.props.onChange as (e: { currentTarget: { value: string } }) => void)({ currentTarget: { value: '2048' } })
    const save = button(panel.render(), t('save'))
    expect(save).toBeDefined()
    expect(save!.props.disabled).toBe(false)
    ;(save!.props.onClick as () => void)()
    await settle()
    expect(api.setConfig).toHaveBeenCalledWith({ ocrCpuFallback: true, ocrMinFreeGpuMiB: 2048 })
  })
})
