import { createServer } from 'node:http'
import { afterEach, describe, expect, it } from 'vitest'
import { WebhookNotificationSink, webhookSinks } from '../src/knowledge/notify.js'

const servers: Array<{ close: () => Promise<void> }> = []

afterEach(async () => {
  while (servers.length > 0) await servers.pop()?.close()
})

describe('webhook notification sink', () => {
  it('posts the notification as JSON', async () => {
    let received = ''
    const server = createServer((request, response) => {
      request.setEncoding('utf8')
      request.on('data', (chunk: string) => { received += chunk })
      request.on('end', () => {
        response.writeHead(200).end('ok')
      })
    })
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    servers.push({ close: () => new Promise(resolve => server.close(() => resolve())) })
    const address = server.address()
    if (address === null || typeof address === 'string') throw new Error('no port')
    const sink = new WebhookNotificationSink(`http://127.0.0.1:${address.port}/hook`)
    await sink.deliver({ id: 'n1', userId: 'public', kind: 'import', title: 'Done', body: '1 imported', at: 123 })
    expect(JSON.parse(received)).toEqual({ id: 'n1', userId: 'public', kind: 'import', title: 'Done', body: '1 imported', at: 123 })
  })

  it('rejects when the endpoint fails', async () => {
    const server = createServer((_request, response) => {
      response.writeHead(500).end('no')
    })
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    servers.push({ close: () => new Promise(resolve => server.close(() => resolve())) })
    const address = server.address()
    if (address === null || typeof address === 'string') throw new Error('no port')
    const sink = new WebhookNotificationSink(`http://127.0.0.1:${address.port}/hook`)
    await expect(sink.deliver({ id: 'n1', userId: 'public', kind: 'import', title: 'Done', body: '', at: 1 })).rejects.toThrow('500')
  })

  it('ignores empty and non-http URLs', () => {
    expect(webhookSinks('')).toEqual([])
    expect(webhookSinks(undefined)).toEqual([])
    expect(webhookSinks('file:///tmp/hook')).toEqual([])
    expect(webhookSinks('not a url')).toEqual([])
    expect(webhookSinks('https://example.test/hook')).toHaveLength(1)
  })
})
