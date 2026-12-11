import { afterEach, describe, expect, it, vi } from 'vitest'
import { getGlobalDispatcher, setGlobalDispatcher } from 'undici'
import { createServer } from 'node:http'
import { httpFetch, httpFetchPinned, httpFetchPinnedNoRedirect, isProxyConfigured, normalizeHostname, withValidatedHost } from '../src/knowledge/net.js'

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

describe('httpFetch execution budget', () => {
  it('does not start or retry a request whose owner already aborted', async () => {
    const fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)
    const controller = new AbortController()
    const reason = new DOMException('owner cancelled', 'AbortError')
    controller.abort(reason)

    await expect(httpFetch('https://example.test', {
      retries: 4,
      signal: controller.signal,
    })).rejects.toBe(reason)
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('does not retry when the owner aborts an in-flight request', async () => {
    const controller = new AbortController()
    const reason = new DOMException('owner cancelled', 'AbortError')
    const fetchMock = vi.fn(async () => {
      controller.abort(reason)
      throw reason
    })
    vi.stubGlobal('fetch', fetchMock)

    await expect(httpFetch('https://example.test', {
      retries: 4,
      signal: controller.signal,
    })).rejects.toBe(reason)
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('requires a current grant after resolution and on every transport attempt', async () => {
    let grant = true
    const beforeSend = () => { if (!grant) throw new Error('grant ended') }
    const send = vi.fn(async () => { grant = false; throw new Error('retry') })
    vi.stubGlobal('fetch', send)
    await expect(httpFetchPinned('https://fixture.test/model', { beforeSend, retries: 2,
      resolve: async () => { grant = false; return [{ address: '127.0.0.1', family: 4 }] },
    })).rejects.toThrow('grant ended')
    expect(send).not.toHaveBeenCalled()
    grant = true
    await expect(httpFetch('https://fixture.test/model', { beforeSend, retries: 2 })).rejects.toThrow('grant ended')
    expect(send).toHaveBeenCalledTimes(1)
  })

  it('shares one absolute deadline across all retry attempts', async () => {
    let fetchCalls = 0
    vi.spyOn(Date, 'now').mockImplementation(() => fetchCalls === 0 ? 1_000 : 2_000)
    const fetchMock = vi.fn(async () => {
      fetchCalls += 1
      throw new Error('temporary network failure')
    })
    vi.stubGlobal('fetch', fetchMock)

    await expect(httpFetch('https://example.test', {
      timeoutMs: 10_000,
      deadlineAt: 1_500,
      retries: 4,
    })).rejects.toThrow('timeout')
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })
})

describe('proxy and hostname handling', () => {
  it('normalizes bracketed IPv6 literals and trailing dots', () => {
    expect(normalizeHostname('[::1]')).toBe('::1')
    expect(normalizeHostname('[FD00::1].')).toBe('fd00::1')
  })

  it('pins addresses when proxy config exists but no dispatcher is installed', async () => {
    const previous = process.env.HTTPS_PROXY
    process.env.HTTPS_PROXY = 'http://127.0.0.1:1'
    try {
      expect(isProxyConfigured()).toBe(true)
      let resolved = 0
      await expect(httpFetchPinned('http://rebind.test/', {
        retries: 0,
        timeoutMs: 2_000,
        resolve: async () => {
          resolved += 1
          return [{ address: '127.0.0.1', family: 4 as const }]
        },
      })).rejects.toThrow()
      expect(resolved).toBe(1)
    } finally {
      if (previous === undefined) delete process.env.HTTPS_PROXY
      else process.env.HTTPS_PROXY = previous
    }
  })
})

describe('pinned model fetches', () => {
  it('refuses a redirect instead of following it', async () => {
    const server = createServer((_request, response) => {
      response.writeHead(302, { location: 'http://127.0.0.1:9/private' })
      response.end()
    })
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    const address = server.address()
    if (address === null || typeof address === 'string') throw new Error('no server address')
    try {
      await expect(httpFetchPinnedNoRedirect(`http://127.0.0.1:${address.port}/v1/embeddings`, { retries: 0 }))
        .rejects.toThrow(/redirects are not followed/)
    } finally {
      await new Promise<void>(resolve => server.close(() => resolve()))
    }
  })
})

describe('validated host pinning', () => {
  it('pins the address a prior check approved', async () => {
    const fetchMock = vi.fn(async () => new Response('ok'))
    vi.stubGlobal('fetch', fetchMock)
    const response = await withValidatedHost('http://approved.test/base', [{ address: '127.0.0.1', family: 4 }],
      () => httpFetchPinned('http://approved.test/v1/embeddings', { retries: 0 }))
    expect(await response.text()).toBe('ok')
    const options = (fetchMock.mock.calls[0] as unknown as [unknown, { dispatcher?: unknown }] | undefined)?.[1]
    expect(options?.dispatcher).toBeDefined()
  })
})

describe('httpFetchPinned', () => {
  it('connects to the address from one resolution and does not resolve again', async () => {
    const server = createServer((_request, response) => {
      response.writeHead(200, { 'content-type': 'text/plain' })
      response.end('pinned')
    })
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    const address = server.address()
    if (address === null || typeof address === 'string') throw new Error('no server address')
    let resolutions = 0
    try {
      const response = await httpFetchPinned(`http://rebind.test:${address.port}/`, {
        resolve: async () => {
          resolutions += 1
          // The second resolution is the rebinding target. It must never run.
          return [{ address: resolutions === 1 ? '127.0.0.1' : '10.0.0.1', family: 4 as const }]
        },
        retries: 0,
      })
      expect(await response.text()).toBe('pinned')
      expect(resolutions).toBe(1)
    } finally {
      await new Promise<void>(resolve => server.close(() => resolve()))
    }
  })
})

describe('direct paths of an installed proxy', () => {
  it.each([
    ['https only', '', ''],
    ['forward proxy', 'http://127.0.0.1:1', ''],
    ['no_proxy subdomain', 'http://127.0.0.1:1', '.example.test'],
  ])('keeps the validated address for %s', async (_, httpProxy, noProxy) => {
    const previous = getGlobalDispatcher()
    const server = createServer((_req, res) => res.end('approved'))
    await new Promise<void>(done => server.listen(0, '127.0.0.1', done))
    try {
      vi.resetModules()
      vi.stubEnv('http_proxy', httpProxy)
      vi.stubEnv('https_proxy', 'http://127.0.0.1:1')
      vi.stubEnv('no_proxy', noProxy)
      const net = await import('../src/knowledge/net.js')
      net.applyGlobalProxy()
      expect(net.isProxyDispatcherInstalled()).toBe(true)
      const url = `http://a.example.test:${(server.address() as { port: number }).port}/`
      const approved = await net.withValidatedHost(url, [{ address: '127.0.0.1', family: 4 }], () => net.httpFetchPinned(url, { retries: 0 }))
      expect(await approved.text()).toBe('approved')
      if (httpProxy && !noProxy) {
        // Outside the caller's scope, ordinary configured destinations still use the designated proxy.
        await expect(net.httpFetchPinned(url, { retries: 0, timeoutMs: 1000, resolve: async () => [{ address: '127.0.0.1', family: 4 }] })).rejects.toThrow()
      }
    } finally {
      vi.unstubAllEnvs()
      const current = getGlobalDispatcher()
      setGlobalDispatcher(previous)
      if (current !== previous) await current.close()
      server.closeAllConnections()
      await new Promise<void>(done => server.close(() => done()))
    }
  })
})
