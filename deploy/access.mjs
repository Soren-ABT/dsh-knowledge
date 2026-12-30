import { randomBytes } from 'node:crypto'

function send(res, code, value) {
  res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' })
  res.end(JSON.stringify(value))
}

function cookieValues(req, name) {
  const values = []
  for (const pair of (req.headers.cookie ?? '').split(';')) {
    const eq = pair.indexOf('=')
    if (eq <= 0) continue
    if (pair.slice(0, eq).trim() === name) values.push(pair.slice(eq + 1).trim())
  }
  return values
}

// A short separate web session lets the gateway ask the KB for the current
// principal without giving the chat application the KB session cookie.
export function gatewayAccess(service, origin) {
  const sessions = new Map()
  const cookie = '__Host-kb-workspace'
  const access = (req, res) => {
    const ids = cookieValues(req, cookie)
    if (service.authMode === 'none') return send(res, 403, {})
    if (req.method === 'POST') {
      if (req.headers.origin !== origin || req.headers['x-dsh-knowledge-management'] !== '1')
        return send(res, 403, {})
      if (ids.length > 1) return send(res, 403, {})
      let user
      try {
        user = service.requirePermission(req, 'read')
      } catch {
        return send(res, 401, {})
      }
      const lifetime = service.auth.requestSignal(req)
      const until = service.auth.requestExpiry(req)
      if (!until || !lifetime || lifetime.aborted) return send(res, 401, {})
      for (const id of ids) sessions.delete(id)
      for (const [key, record] of sessions)
        if (record.until <= Date.now() || record.lifetime.aborted) sessions.delete(key)
      if (sessions.size >= 4096) return send(res, 503, {})
      const key = randomBytes(32).toString('hex')
      sessions.set(key, { user, lifetime, until })
      res.setHeader(
        'Set-Cookie',
        cookie +
          '=' +
          key +
          '; HttpOnly; Path=/; Secure; SameSite=Strict; Max-Age=' +
          Math.max(1, Math.ceil((until - Date.now()) / 1000)),
      )
      return send(res, 200, { id: user.id, name: user.name })
    }
    if (ids.length !== 1) return send(res, 401, {})
    const id = ids[0]
    const record = sessions.get(id)
    if (
      req.method !== 'GET' ||
      !record ||
      record.lifetime.aborted ||
      record.until <= Date.now() ||
      !service.auth.sessionActive(record.user)
    ) {
      sessions.delete(id)
      return send(res, 401, {})
    }
    if (req.headers['x-kb-check-reader'] === '1') {
      const tokens = cookieValues(req, 'dsh_kb_chat_reader')
      if (tokens.length !== 1 || !tokens[0] || service.auth.chatReaders.get(tokens[0])?.signal !== record.lifetime)
        return send(res, 401, {})
    }
    return send(res, 200, { id: record.user.id, name: record.user.name })
  }

  access.forget = (req) => {
    for (const id of cookieValues(req, cookie)) sessions.delete(id)
  }
  return access
}
