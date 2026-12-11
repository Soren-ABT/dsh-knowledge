import { afterEach, describe, expect, it } from 'vitest'
import { createServer, type Server } from 'node:http'
import { knowledgeRoute } from '../src/knowledge/http.js'
import type { KnowledgeService } from '../src/knowledge/index.js'
import { originalSourceUrl } from '../src/knowledge/citations.js'

const servers: Server[] = []
const storageCalls: string[] = []
const PDF = Buffer.from('%PDF-1.4\n1 0 obj\n<< /Type /Catalog >>\nendobj\ntrailer\n<< /Root 1 0 R >>\n%%EOF\n')

afterEach(async () => {
  storageCalls.splice(0)
  await Promise.all(servers.splice(0).map(server => new Promise<void>((resolve, reject) => {
    server.close(error => error ? reject(error) : resolve())
    server.closeAllConnections()
  })))
})

/** A service that stores one PDF (`doc-1`) and knows nothing else. */
async function mountRawRoute(): Promise<{ origin: string; service: KnowledgeService }> {
  const service = {
    whenReady: async () => {},
    managementBindHost: '127.0.0.1',
    openRawDownload: async (id: string) => {
      storageCalls.push(id)
      if (id !== 'doc-1') return undefined
      return { bytes: PDF, fileName: 'scan.pdf', mimeType: 'application/pdf' }
    },
  } as unknown as KnowledgeService
  const route = knowledgeRoute(service)
  if (route.kind !== 'prefix') throw new Error('expected a prefix route')
  const server = createServer((req, res) => { void route.handler(req, res) })
  servers.push(server)
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  if (address === null || typeof address === 'string') throw new Error('missing server address')
  return { origin: `http://127.0.0.1:${address.port}`, service }
}

describe('raw original-file route for chat citations', () => {
  it('streams the original PDF inline, byte-for-byte, for a citation URL', async () => {
    const { origin } = await mountRawRoute()
    // The exact shape the search renderer emits: same origin, inline, page.
    const href = originalSourceUrl(origin, 'doc-1', 2)!
    expect(href).toBe(`${origin}/knowledge/documents/doc-1/raw?inline=1#page=3`)
    const response = await fetch(href, { headers: { accept: 'text/html,application/xhtml+xml,application/pdf' } })
    expect(response.status).toBe(200)
    expect(response.headers.get('content-type')).toBe('application/pdf')
    expect(response.headers.get('content-disposition')).toContain('inline')
    expect(response.headers.get('content-disposition')).toContain('scan.pdf')
    expect(response.headers.get('x-content-type-options')).toBe('nosniff')
    expect(Buffer.from(await response.arrayBuffer())).toEqual(PDF)
    expect(storageCalls).toEqual(['doc-1'])
  })

  it('serves a clear source-unavailable page when the original was deleted', async () => {
    const { origin } = await mountRawRoute()
    const response = await fetch(`${origin}/knowledge/documents/deleted-doc/raw?inline=1`, {
      headers: { accept: 'text/html,application/xhtml+xml' },
    })
    expect(response.status).toBe(404)
    expect(response.headers.get('content-type')).toContain('text/html')
    expect(response.headers.get('x-content-type-options')).toBe('nosniff')
    const body = await response.text()
    expect(body).toContain('Source unavailable')
    expect(body).toContain('no longer stored in this knowledge base')
    expect(body).not.toContain('deleted-doc')
  })

  it('keeps the JSON envelope for API clients asking for data', async () => {
    const { origin } = await mountRawRoute()
    const response = await fetch(`${origin}/knowledge/documents/deleted-doc/raw?inline=1`, {
      headers: { accept: 'application/json' },
    })
    expect(response.status).toBe(404)
    expect(await response.json()).toEqual({
      ok: false,
      error: { code: 'not_found', message: 'source unavailable' },
    })
    expect(storageCalls).toEqual(['deleted-doc'])
  })

  it('never passes traversal-shaped ids to the raw store', async () => {
    const { origin } = await mountRawRoute()
    for (const id of ['..%2Fsecret', 'a%2Fb', '..%5Cwindows', '%2e%2e']) {
      const response = await fetch(`${origin}/knowledge/documents/${id}/raw?inline=1`, {
        headers: { accept: 'text/html' },
      })
      expect(response.status, id).toBe(404)
    }
    expect(storageCalls).toEqual([])
  })
})
