// The evaluators use a trusted-local profile and never collect credentials.
const base = (process.env.DSH_URL ?? 'http://127.0.0.1:3080').replace(/\/+$/, '')

export async function request(path, input) {
  const res = await fetch(`${base}/knowledge${path}`, {
    redirect: 'error',
    signal: AbortSignal.timeout(120_000),
    ...(input === undefined ? {} : {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-dsh-knowledge-management': '1' },
      body: JSON.stringify(input),
    }),
  })
  if (res.status === 401 || res.status === 403) throw new Error('Evaluation requires an isolated trusted-local profile with authentication disabled.')
  const body = await res.json()
  if (!res.ok || body.ok !== true) throw new Error(`${path}: ${body.error?.message ?? res.status}`)
  return body.value
}

export function search(query, baseId, topK, mode) {
  return request('/search', { query, ...(baseId ? { baseId } : {}), topK, ...(mode ? { mode } : {}) })
}
