import { AsyncLocalStorage } from 'node:async_hooks'
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { Context } from '@deepseek-ai/cordis'
import { CHAT_PROMPT_PATH, promptReaderCookie } from '../knowledge/auth/chat-reader.js'

declare module '@deepseek-ai/cordis' {
  interface Events {
    'connection/request'(request: IncomingMessage, response: ServerResponse, next: () => Promise<void>): Promise<void>
  }
}

/** Bind a cookie to the message created by the admitted Harness prompt RPC. */
export function observeChatReader(ctx: Context, origin: string, renew?: (id: string, ticket: string) => void) {
  const credential = new AsyncLocalStorage<string>()
  const readers = new WeakMap<object, { session: string; token: string }>()
  ctx.on('connection/request', (request, _response, next) => {
    if (renew && request.method === 'POST' && request.url === CHAT_PROMPT_PATH + '/research-reader') {
      const session = request.headers['x-knowledge-session']
      const ticket = promptReaderCookie(request.headers.cookie)
      if (ticket && request.headers.origin === origin && typeof session === 'string' && /^[\w-]{1,160}$/.test(session)) {
        renew(session, ticket)
        _response.writeHead(204, { 'cache-control': 'no-store' }).end()
      } else _response.writeHead(403).end()
      return Promise.resolve()
    }
    if (request.method !== 'POST' || request.url?.split('?')[0] !== CHAT_PROMPT_PATH || request.headers.origin !== origin) return next()
    const token = promptReaderCookie(request.headers.cookie)
    return token ? credential.run(token, next) : next()
  })
  ctx.on('agent/inbox/inserted', ({ agent, message }) => {
    const token = credential.getStore()
    if (token && message.source.kind === 'user' && 'rpcId' in message.source) readers.set(message, { session: agent.id, token })
  })
  return (session: string, messages: readonly { source?: { kind: string } }[]) => {
    const prompts = messages.filter(message => message.source?.kind === 'user')
    if (!prompts.length) return
    const first = readers.get(prompts[0])
    if (!first || first.session !== session || !prompts.every(message => {
      const grant = readers.get(message)
      return grant?.session === session && grant.token === first.token
    })) return
    for (const message of prompts) readers.delete(message)
    return first.token
  }
}
