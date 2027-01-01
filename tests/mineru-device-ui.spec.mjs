import { createRequire } from 'node:module'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'
import { afterEach, beforeAll, expect, it, vi } from 'vitest'
import { KnowledgeApi } from '../src/ui/client/api.js'
import { en, zh } from '../src/ui/client/locales.js'

const sdk = process.env.DSH_SDK_DIR || fileURLToPath(new URL('../../dsh/', import.meta.url))
const { JSDOM } = createRequire(join(sdk, 'package.json'))('jsdom')
const draftKey = 'dsh-knowledge:mineru-deployment-draft:v1'
let fixture, page

beforeAll(async () => {
  const result = await build({
    stdin: {
      loader: 'tsx', resolveDir: fileURLToPath(new URL('../', import.meta.url)),
      contents: `
        import { createRoot } from 'react-dom/client'
        import { flushSync } from 'react-dom'
        import { MineruDeploymentSection } from './src/ui/client/MineruDeploymentSection'
        const root = createRoot(document.getElementById('root'))
        window.mount = (api, locale) => flushSync(() => root.render(<MineruDeploymentSection api={api} t={key => locale[key]} />))
        window.unmount = () => root.unmount()
      `,
    },
    nodePaths: [join(sdk, 'packages/client/ui-react/node_modules'), join(sdk, 'apps/web/node_modules')],
    bundle: true, write: false, jsx: 'automatic', platform: 'browser',
    define: { 'process.env.NODE_ENV': '"production"' },
  })
  fixture = result.outputFiles[0].text
})

afterEach(() => {
  page?.window.unmount()
  page?.window.close()
  page = undefined
  vi.unstubAllGlobals()
})

const idle = { phase: 'absent', active: false, service: 'stopped' }
const plan = { id: 'plan-1', root: '/models', capacity: { totalBytes: 100, verifiedReusableBytes: 50, downloadBytes: 50 },
  modelRevision: 'abc', runtimeVersion: '4.0.6', docvortexVersion: '0.12.1', blockers: [] }

function render(locale, draft = {}) {
  page = new JSDOM('<div id="root"></div>', { runScripts: 'outside-only', url: 'http://localhost/', pretendToBeVisual: true })
  const { window } = page
  const doc = window.document
  window.HTMLDialogElement.prototype.showModal = function () { this.open = true }
  window.HTMLDialogElement.prototype.close = function () { this.open = false }
  window.localStorage.setItem(draftKey, JSON.stringify({ root: '/models', python: '/python', ...draft }))
  const api = Object.assign(new KnowledgeApi(), {
    getConfig: async () => ({}),
    detectMineruPython: async () => ({ environments: [{ executable: '/python', eligible: true }] }),
    mineruDeploymentStatus: vi.fn().mockResolvedValue(idle),
    prepareMineruDeployment: vi.fn().mockResolvedValue({ ...idle, active: true, phase: 'preparing_environment' }),
  })
  window.eval(fixture)
  window.mount(api, locale)
  const button = key => [...doc.querySelectorAll('button')].find(el => el.textContent === locale[key])
  const device = doc.querySelector('select[id$="-device"]')
  const choose = value => { device.value = value; device.dispatchEvent(new window.Event('change', { bubbles: true })) }
  const publish = status => {
    api.mineruDeploymentStatus.mockResolvedValue({ ...idle, phase: 'ready', ...status })
    doc.dispatchEvent(new window.Event('visibilitychange'))
  }
  return { api, button, device, choose, publish, doc, window }
}

it('discloses the GPU download before confirmation, invalidates a stale plan and sends only the approved plan ID', async () => {
  const fetch = vi.fn()
  const reply = value => new Response(JSON.stringify({ ok: true, value }))
  fetch.mockResolvedValueOnce(reply({ ...plan, device: 'auto', gpuRuntimeVersion: '1.23.2' }))
    .mockResolvedValueOnce(reply({ ...plan, id: 'plan-2', device: 'cpu' }))
  vi.stubGlobal('fetch', fetch)
  const { api, button, device, choose, doc, window } = render(en, { device: 'unsupported' })
  expect(device.value).toBe('auto')
  expect(device.labels[0].textContent).toBe(en.mineruDevice)
  expect(doc.getElementById(device.getAttribute('aria-describedby')).textContent).toContain(en.mineruAutoHint)
  button('pythonDetect').click()
  await vi.waitFor(() => expect(button('mineruDeployCheck').disabled).toBe(false))
  button('mineruDeployCheck').click()
  await vi.waitFor(() => expect(button('mineruPrepare')).toBeTruthy())
  expect(JSON.parse(fetch.mock.calls[0][1].body)).toEqual({ root: '/models', pythonExecutable: '/python', device: 'auto' })
  expect(button('mineruPrepare').parentElement.textContent).toContain('onnxruntime-gpu 1.23.2')
  button('mineruPrepare').click()
  await vi.waitFor(() => expect(doc.querySelector('dialog[open]')?.textContent).toContain('onnxruntime-gpu 1.23.2'))
  button('mineruNotNow').click()
  choose('cpu')
  await vi.waitFor(() => expect(button('mineruPrepare')).toBeUndefined())
  expect(JSON.parse(window.localStorage.getItem(draftKey)).device).toBe('cpu')
  expect(doc.body.textContent).not.toContain('onnxruntime-gpu')
  expect(api.prepareMineruDeployment).not.toHaveBeenCalled()
  button('mineruDeployCheck').click()
  await vi.waitFor(() => expect(button('mineruPrepare')).toBeTruthy())
  expect(JSON.parse(fetch.mock.calls[1][1].body).device).toBe('cpu')
  button('mineruPrepare').click()
  await vi.waitFor(() => expect(doc.querySelector('dialog[open]')?.textContent).toContain(en.mineruDeviceCpu))
  button('mineruConfirm').click()
  await vi.waitFor(() => expect(device.disabled).toBe(true))
  expect(api.prepareMineruDeployment).toHaveBeenCalledExactlyOnceWith('plan-2')
})

it('restores the CPU setting and rejects an older plan that did not acknowledge it', async () => {
  const { api, button, device, choose, doc } = render(zh, { device: 'cpu' })
  api.planMineruDeployment = vi.fn().mockResolvedValue(plan)
  expect(device.value).toBe('cpu')
  button('pythonDetect').click()
  await vi.waitFor(() => expect(button('mineruDeployCheck').disabled).toBe(false))
  button('mineruDeployCheck').click()
  await vi.waitFor(() => expect(doc.querySelector('[role="alert"]')?.textContent).toBe(zh.mineruDeviceMismatch))
  expect(button('mineruPrepare')).toBeUndefined()
  choose('auto')
  button('mineruDeployCheck').click()
  await vi.waitFor(() => expect(doc.body.textContent).toContain(zh.mineruLegacyDevice))
  expect(button('mineruPrepare').disabled).toBe(false)
})

it('shows the automatic CPU plan when the server skips the optional GPU package', async () => {
  const { api, button, doc } = render(en)
  api.planMineruDeployment = vi.fn().mockResolvedValue({ ...plan, device: 'auto' })
  button('pythonDetect').click()
  await vi.waitFor(() => expect(button('mineruDeployCheck').disabled).toBe(false))
  button('mineruDeployCheck').click()
  await vi.waitFor(() => expect(button('mineruPrepare')?.parentElement.textContent).toContain(en.mineruCpuPlan))
  button('mineruPrepare').click()
  await vi.waitFor(() => expect(doc.querySelector('dialog[open]')?.textContent).toContain(en.mineruCpuPlan))
  expect(doc.body.textContent).not.toContain('onnxruntime-gpu')
})

it.each([['zh', zh], ['en', en]])('shows active vs previous devices and CPU fallback details in %s', async (_, locale) => {
  const { device, doc, publish } = render(locale)
  const active = { service: 'running', device: 'auto', effectiveDevice: 'cuda' }
  publish(active)
  await vi.waitFor(() => expect(doc.body.textContent).toContain(locale.mineruRunningDevice + ' · ' + locale.mineruCuda))
  expect(device.disabled).toBe(true)
  for (const [fallbackReason, key] of Object.entries({ no_gpu: 'mineruNoGpu', low_memory: 'mineruLowMemory',
    runtime_unavailable: 'mineruRuntimeUnavailable', cuda_failed: 'mineruCudaFailed' })) {
    publish({ ...active, effectiveDevice: 'cpu', fallbackReason })
    await vi.waitFor(() => expect(doc.body.textContent).toContain(locale[key]))
    expect(doc.body.textContent).toContain(locale.mineruRunningDevice + ' · CPU')
  }
  publish({ ...active, service: 'stopped' })
  await vi.waitFor(() => expect(doc.body.textContent).toContain(locale.mineruLastDevice + ' · ' + locale.mineruCuda))
  expect(device.disabled).toBe(false)
  publish({ device: 'cpu', effectiveDevice: 'cpu' })
  await vi.waitFor(() => expect(doc.body.textContent).toContain(locale.mineruLastDevice + ' · CPU'))
  expect(doc.body.textContent).not.toContain(locale.mineruCudaFailed)
})
