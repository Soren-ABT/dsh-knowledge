import { createServer } from 'node:http'
import { afterEach, describe, expect, it } from 'vitest'
import { deleteOllamaModel, listOllamaModels, pullOllamaModel } from '../src/knowledge/ollama.js'

const servers: ReturnType<typeof createServer>[] = []

async function redirectingServer(): Promise<string> {
  const server = createServer((request, response) => {
    response.writeHead(302, { location: `http://127.0.0.1:${(server.address() as { port: number }).port}/private` })
    response.end()
    void request
  })
  servers.push(server)
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  return `http://127.0.0.1:${(server.address() as { port: number }).port}`
}

afterEach(async () => {
  await Promise.all(servers.splice(0).map(server => new Promise<void>(resolve => server.close(() => resolve()))))
})

describe('model management redirects', () => {
  it('refuses a redirect from the tags endpoint', async () => {
    const base = await redirectingServer()
    await expect(listOllamaModels(base)).rejects.toThrow(/redirects are not followed/)
  })

  it('refuses a redirect from the pull endpoint', async () => {
    const base = await redirectingServer()
    await expect(pullOllamaModel('probe', base)).rejects.toThrow(/redirects are not followed/)
  })

  it('refuses a redirect from the delete endpoint', async () => {
    const base = await redirectingServer()
    await expect(deleteOllamaModel('probe', base)).rejects.toThrow(/redirects are not followed/)
  })
})
