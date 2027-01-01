import { readFile } from 'node:fs/promises'
import { runInNewContext } from 'node:vm'
import { transform } from 'esbuild'
import { expect, it, vi } from 'vitest'
import { setImmediate } from 'node:timers/promises'

type Element = { type: unknown; props: Record<string, any> }
type Slot = { state: unknown[]; cleanup?: () => void; live: boolean }
const jsx = (type: unknown, props: Element['props']) => ({ type, props })

async function harness(loadKnowledgeModels: () => Promise<unknown>) {
  const source = await readFile(new URL('../src/ui/client/deferred-models.tsx', import.meta.url), 'utf8')
  const { code } = await transform(source, { loader: 'tsx', jsx: 'automatic', format: 'cjs', target: 'es2022' })
  let active: Slot
  let hook = 0, stale = 0
  const react = {
    useState(value: unknown) {
      const slot = active, index = hook++
      if (!(index in slot.state)) slot.state[index] = value
      return [slot.state[index], (next: unknown) => {
        if (!slot.live) stale++
        slot.state[index] = typeof next === 'function' ? next(slot.state[index]) : next
      }]
    },
    useEffect(fn: () => undefined | (() => void), deps: unknown[]) {
      const slot = active, index = hook++
      const prev = slot.state[index] as unknown[] | undefined
      if (prev && deps.every((item, i) => item === prev[i])) return
      slot.cleanup?.()
      slot.state[index] = deps
      slot.cleanup = fn()
    },
  }
  const module = { exports: {} as { LocalModelsSection: (props: unknown) => Element } }
  runInNewContext(code, { module, loadKnowledgeModels, require(name: string) {
    if (name === 'react') return react
    if (name === 'react/jsx-runtime') return { jsx, jsxs: jsx, Fragment: 'fragment' }
    if (name === './theme.js') return { style: { button: {} } }
    throw new Error(name)
  } })
  return { stale: () => stale, mount() {
    const slot: Slot = { state: [], live: true }
    return {
      show(api: unknown = {}) {
        hook = 0
        active = slot
        return module.exports.LocalModelsSection({ t: (k: string) => k, api })
      },
      close() { slot.live = false; slot.cleanup?.() },
    }
  } }
}

it('loads once on demand, discards updates after close and passes the current props', async () => {
  const Models = () => null
  let done!: (value: unknown) => void
  const load = vi.fn(() => new Promise(resolve => { done = resolve }))
  const app = await harness(load)
  expect(load).not.toHaveBeenCalled()
  const a = app.mount(), b = app.mount()
  expect(a.show().props.children.props.role).toBe('status')
  b.show()
  await setImmediate()
  a.close()
  done({ LocalModelsSection: Models })
  await setImmediate()
  const api = {}
  const rendered = b.show(api)
  expect(rendered.type).toBe(Models)
  expect(rendered.props.api).toBe(api)
  expect(app.mount().show().type).toBe(Models)
  expect(load).toHaveBeenCalledTimes(1)
  expect(app.stale()).toBe(0)
})

it('handles a rejected script and a malformed module without a retry loop', async () => {
  const Models = () => null
  const load = vi.fn().mockRejectedValueOnce(new Error('network')).mockResolvedValueOnce({}).mockResolvedValue({ LocalModelsSection: Models })
  const app = await harness(load)
  const view = app.mount()
  view.show()
  for (let i = 1; i <= 2; i++) {
    await setImmediate()
    const [alert, button] = view.show().props.children.props.children
    expect(alert.props.role).toBe('alert')
    expect(button.props.type).toBe('button')
    expect(load).toHaveBeenCalledTimes(i)
    button.props.onClick()
    expect(view.show().props.children.props.role).toBe('status')
  }
  await setImmediate()
  expect(view.show().type).toBe(Models)
  expect(load).toHaveBeenCalledTimes(3)
})
