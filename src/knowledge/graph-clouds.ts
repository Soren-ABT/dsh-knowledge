/** Microsoft Graph deployments and their matching login authorities.
 *
 * Both the app-only SharePoint client and the delegated OneDrive exchange use
 * this table. A configured Graph origin must never send credentials or a PKCE
 * code to the public cloud merely because no explicit token URL was provided.
 * Known from https://learn.microsoft.com/en-us/graph/deployments.
 */
export interface GraphCloud {
  readonly login: string
  readonly downloads: readonly string[]
}

export const PUBLIC_GRAPH_LOGIN = 'https://login.microsoftonline.com'
export const PUBLIC_GRAPH_ORIGIN = 'https://graph.microsoft.com'

export const GRAPH_CLOUDS: ReadonlyMap<string, GraphCloud> = new Map([
  [PUBLIC_GRAPH_ORIGIN, {
    login: PUBLIC_GRAPH_LOGIN, downloads: ['1drv.com', 'onedrive.live.com', 'sharepoint.com'],
  }],
  ['https://graph.microsoft.us', { login: 'https://login.microsoftonline.us', downloads: ['sharepoint.us'] }],
  ['https://dod-graph.microsoft.us', { login: 'https://login.microsoftonline.us', downloads: ['sharepoint-mil.us'] }],
  ['https://microsoftgraph.chinacloudapi.cn', { login: 'https://login.chinacloudapi.cn', downloads: ['sharepoint.cn'] }],
])

/** Known cloud origin for a Graph base URL, or undefined for a test proxy. */
export function graphCloudOrigin(baseUrl?: string): string | undefined {
  if (!baseUrl?.trim()) return undefined
  try {
    const origin = new URL(baseUrl).origin
    return GRAPH_CLOUDS.has(origin) ? origin : undefined
  } catch {
    return undefined
  }
}

/** Login authority matching the configured Graph base URL. An explicit token
 * endpoint always wins; this is only the default for a known cloud (or loopback
 * test proxy when no explicit token URL was provided). */
export function loginHostForGraphBase(baseUrl?: string): string {
  const origin = graphCloudOrigin(baseUrl)
  return (origin && GRAPH_CLOUDS.get(origin)?.login) || PUBLIC_GRAPH_LOGIN
}
