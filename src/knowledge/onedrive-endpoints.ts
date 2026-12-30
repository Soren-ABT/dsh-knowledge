import { GRAPH_CLOUDS, PUBLIC_GRAPH_LOGIN } from './graph-clouds.js'
import { DEFAULT_GRAPH_BASE_URL } from './sharepoint.js'
import type { KnowledgeConfig } from './types.js'

export interface AuthorizationServer {
  readonly issuer: string
  readonly authorization_endpoint: string
  readonly token_endpoint: string
}

/** Both endpoints are optional: an omitted value means the public-cloud
 * default. Callers may supply a partial snapshot and still get a valid
 * endpoint set. */
export type OneDriveSettings = Partial<Pick<KnowledgeConfig, 'sharepointBaseUrl' | 'sharepointTokenUrl' | 'sharepointTenantId'>>

function endpoint(value: string) {
  const url = URL.parse(value.replace(/\/+$/, ''))
  if (!url || url.protocol !== 'https:' || url.username || url.password || /[?#]/.test(value)) return
  return url
}

/** Pin both sides of the PKCE exchange and the delegated scope to the same
 * configuration snapshot. A malformed override or a custom Graph host without
 * an explicit token URL must never fall back silently to the public cloud. */
export function oneDriveEndpoints(settings?: OneDriveSettings) {
  const base = endpoint(settings?.sharepointBaseUrl?.trim() || DEFAULT_GRAPH_BASE_URL)
  if (!base) return
  const cloud = GRAPH_CLOUDS.get(base.origin)
  const explicitToken = settings?.sharepointTokenUrl?.trim()
  if (!cloud && !explicitToken) return
  const login = cloud?.login ?? PUBLIC_GRAPH_LOGIN
  const tenant = settings?.sharepointTenantId?.trim() || 'common'
  const token = endpoint(explicitToken || `${login}/${encodeURIComponent(tenant)}/oauth2/v2.0/token`)
  if (!token || !token.pathname.endsWith('/token')) return
  if (cloud && [...GRAPH_CLOUDS.values()].some(other => other.login === token.origin && other.login !== login)) return
  const server: AuthorizationServer = {
    issuer: token.href.replace(/\/oauth2\/v2\.0\/token$/, '/v2.0').replace(/\/token$/, ''),
    authorization_endpoint: new URL('authorize', token).href,
    token_endpoint: token.href,
  }
  return {
    server,
    graph: base.href.replace(/\/+$/, ''),
    origin: base.origin,
    scope: base.origin + '/Files.Read',
    acceptsDownload(url: URL) {
      if (url.protocol !== 'https:' || url.username || url.password || url.hash) return false
      if (!cloud) return url.origin === base.origin
      return !url.port && cloud.downloads.some(domain => url.hostname === domain || url.hostname.endsWith('.' + domain))
    },
  }
}

export type OneDriveEndpoints = NonNullable<ReturnType<typeof oneDriveEndpoints>>
