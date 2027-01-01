import { once } from 'node:events'
import { createServer } from 'node:http'
import { Agent, EnvHttpProxyAgent, getGlobalDispatcher } from 'undici'
import { afterEach, expect, it, vi } from 'vitest'

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
})

it('keeps Hub proxies local to each request and reaches loopback mirrors directly', async () => {
  const original = getGlobalDispatcher()
  for (const name of ['http_proxy', 'https_proxy', 'no_proxy']) {
    const value = name === 'no_proxy' ? '' : 'http://127.0.0.1:1'
    vi.stubEnv(name, value)
    // Windows can expose both spellings as one variable. Stubbing it twice
    // would save the temporary proxy as the value to restore.
    if (process.env[name.toUpperCase()] !== value) vi.stubEnv(name.toUpperCase(), value)
  }
  const { fetchModelFile, httpFetch, requestDispatcher } = await import('../src/knowledge/net.js')
  const remote = 'https://models.example.test/hub'
  const proxy = requestDispatcher(remote).dispatcher
  expect(proxy).toBeInstanceOf(EnvHttpProxyAgent)
  expect(requestDispatcher('http://localhost/hub').dispatcher).toBeInstanceOf(Agent)
  expect(requestDispatcher(new URL('http://[::1]/hub')).dispatcher).toBeInstanceOf(Agent)

  // All remote calls stop at the fetch boundary. Exercise both real fetch
  // paths only against the local file server below.
  const fetch = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => new Response('mock'))
  await fetchModelFile(remote)
  await httpFetch(remote)
  expect(fetch).toHaveBeenCalledTimes(2)
  for (const [url, options] of fetch.mock.calls) {
    expect(url).toBe(remote)
    expect(options).toMatchObject({ dispatcher: proxy })
  }
  fetch.mockRestore()
  const server = createServer((_req, res) => { res.end('local mirror') })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  try {
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('Expected a local HTTP address')
    const local = 'http://127.0.0.1:' + address.port + '/hub'
    expect(await (await fetchModelFile(local)).text()).toBe('local mirror')
    expect(await (await httpFetch(local)).text()).toBe('local mirror')
    expect(getGlobalDispatcher()).toBe(original)
  } finally {
    const closed = once(server, 'close')
    server.close()
    server.closeAllConnections()
    await closed
  }
})
