import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { fetchHubModelFile, UnsupportedModelRedirect } from '../src/knowledge/model-hub-download.js'
import { setAddressResolver } from '../src/knowledge/net.js'

const hub = 'https://huggingface.co/test/model/resolve/revision/config.json'
const cdn = 'https://us.aws.cdn.hf.co/weights'
const addresses = [{ address: '93.184.216.34', family: 4 as const }]

beforeEach(() => {
  vi.stubEnv('HF_TOKEN', 'fixture')
  setAddressResolver(async () => addresses)
})
afterEach(() => {
  vi.unstubAllEnvs()
  setAddressResolver(undefined)
})

function download(source: string, fetcher: typeof fetch) {
  return fetchHubModelFile(source, { signal: new AbortController().signal, authenticate: true, fetcher })
}

it('keeps Hub credentials on the original origin through relative and signed CDN redirects', async () => {
  const fetcher = vi.fn<typeof fetch>()
    .mockResolvedValueOnce(new Response(null, { status: 307, headers: { location: '/api/resolve-cache/test/model' } }))
    .mockResolvedValueOnce(Response.redirect(cdn))
    .mockResolvedValueOnce(new Response('ok'))
  expect(await (await download(hub, fetcher)).text()).toBe('ok')
  expect(fetcher.mock.calls.map(([, options]) => new Headers(options?.headers).get('authorization')))
    .toEqual(['Bearer fixture', 'Bearer fixture', null])
  expect(fetcher.mock.calls.every(([, options]) => options?.redirect === 'manual')).toBe(true)
})

it('uses a mirror without credentials and refuses its redirect to another origin', async () => {
  const fetcher = vi.fn<typeof fetch>().mockResolvedValueOnce(Response.redirect(hub))
  await expect(download('https://mirror.example/model', fetcher)).rejects.toBeInstanceOf(UnsupportedModelRedirect)
  expect(fetcher).toHaveBeenCalledOnce()
  expect(new Headers(fetcher.mock.calls[0][1]?.headers).has('authorization')).toBe(false)
})

it.each(['http://huggingface.co/file', 'https://127.0.0.1/file', cdn.replace('.co/', '.co.example/'), 'https://other.example/file'])(
  'refuses a Hub redirect to %s before sending a second request', async destination => {
    const fetcher = vi.fn<typeof fetch>().mockResolvedValueOnce(Response.redirect(destination))
    await expect(download(hub, fetcher)).rejects.toBeInstanceOf(UnsupportedModelRedirect)
    expect(fetcher).toHaveBeenCalledOnce()
  },
)

it('checks the address on a second lookup even for a same-origin redirect', async () => {
  const resolve = vi.fn().mockResolvedValueOnce(addresses).mockResolvedValueOnce([{ address: '127.0.0.1', family: 4 }])
  setAddressResolver(resolve)
  const fetcher = vi.fn<typeof fetch>().mockResolvedValueOnce(Response.redirect(hub))
  await expect(download(hub, fetcher)).rejects.toThrow(/private address/)
  expect(resolve).toHaveBeenCalledTimes(2)
  expect(fetcher).toHaveBeenCalledOnce()
})
