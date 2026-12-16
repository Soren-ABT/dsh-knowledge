import type { Call, Evidence, Revision } from './ports.ts'

// Reference policy for canonical paths. Production must also qualify the actual
// proxy's handling of origin, encoded paths, headers and upgrades end to end.
export function destination(path: string): 'kb' | 'web' | 'reject' {
  if (
    !path.startsWith('/') ||
    path.includes('//') ||
    /[%\\?#\s]/u.test(path) ||
    path.split('/').some((part) => part === '.' || part === '..')
  )
    return 'reject'
  return path === '/knowledge' || path.startsWith('/knowledge/') ? 'kb' : 'web'
}

// Trust roots are supplied by the operator, outside any editable draft.
export function approvedOrigin(value: string, approved: readonly string[]): string {
  const url = new URL(value)
  if (url.protocol !== 'https:' || value !== url.origin || !approved.includes(url.origin))
    throw new Error('Expected a canonical approved HTTPS origin')
  return url.origin
}

type Grant = Revision & { subject: string; untilMs: number; allowed: boolean }
export function visible(call: Call, source: Revision, grant: Grant | undefined, now: number): boolean {
  return (
    !!grant &&
    grant.allowed === true &&
    !call.signal.aborted &&
    [now, call.deadlineMs, call.expiresMs, grant.untilMs].every(Number.isSafeInteger) &&
    now < Math.min(call.deadlineMs, call.expiresMs, grant.untilMs) &&
    call.tenant === source.tenant &&
    !!call.subject &&
    call.subject === grant.subject &&
    (['tenant', 'base', 'document', 'revision'] as const).every(
      (k) => !!source[k] && source[k] === grant[k],
    )
  )
}

// Allowlist fields to avoid copying storage paths, neighbors or private metadata.
export function project(
  call: Call,
  hit: Evidence,
  grant: Grant | undefined,
  now: number,
): Evidence | undefined {
  const { tenant, base, document, revision, chunk, quote, page } = hit.source
  if (!visible(call, hit.source, grant, now) || !quote.trim() || !hit.excerpt.includes(quote)) return
  return {
    title: hit.title,
    excerpt: hit.excerpt,
    source: { tenant, base, document, revision, chunk, quote, ...(page === undefined ? {} : { page }) },
  }
}

export type Entry = {
  id: string
  tenant: string
  base: string
  bytes: number
  inserted: number
  recoverable: boolean
  pins: number
}
// Plan on a single base's cache snapshot. Commit under its lock only if its
// generation and pin counts still match. Undefined means bypass caching.
export function evictionPlan(
  entries: readonly Entry[],
  scope: Pick<Entry, 'tenant' | 'base'>,
  incoming: number,
  cap: number,
): string[] | undefined {
  const natural = (n: number) => Number.isSafeInteger(n) && n >= 0
  if (!natural(cap) || !natural(incoming) || incoming > cap) return
  const local = entries.filter((e) => e.tenant === scope.tenant && e.base === scope.base)
  if (
    new Set(local.map((e) => e.id)).size !== local.length ||
    local.some((e) => !e.id || !natural(e.bytes) || !natural(e.pins) || !natural(e.inserted))
  )
    return
  let total = local.reduce((n, e) => n + e.bytes, incoming)
  if (!natural(total)) return
  const remove: string[] = []
  for (const e of local.sort((a, b) => a.inserted - b.inserted || a.id.localeCompare(b.id))) {
    if (total <= cap) break
    if (!e.recoverable || e.pins) continue
    remove.push(e.id)
    total -= e.bytes
  }
  return total <= cap ? remove : undefined
}
