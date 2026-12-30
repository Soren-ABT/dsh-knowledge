import { BlockList, isIP } from 'node:net'

/** The URL policy checks names and literal addresses at every redirect.
 * Resolution of allowed names uses the host's resolver. */
const BLOCKED_URL_HOSTS = new Set([
  'localhost',
  '0.0.0.0',
  'metadata.google.internal',
])

// Use binary subnet checks for literals and DNS answers alike. Node also
// checks IPv4 rules against IPv4-mapped IPv6, including expanded notation.
const blockedAddresses = new BlockList()
for (const [network, bits] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8],
  ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.168.0.0', 16],
  ['192.0.0.0', 16], // Preserve existing policy, including TEST-NET-1.
  ['192.88.99.0', 24], ['198.18.0.0', 15], ['198.51.100.0', 24], ['203.0.113.0', 24],
  ['224.0.0.0', 3], // Multicast and reserved.
] as const) blockedAddresses.addSubnet(network, bits, 'ipv4')

for (const [network, bits] of [
  ['::', 96], // Unspecified, loopback and deprecated IPv4-compatible addresses.
  ['64:ff9b::', 96], ['64:ff9b:1::', 48], ['2002::', 16], // NAT64 and 6to4.
  ['100::', 64], ['2001:db8::', 32], ['2001::', 32], // Discard, documentation and Teredo.
  ['fc00::', 7], ['fe80::', 10], ['fec0::', 10], ['ff00::', 8],
] as const) blockedAddresses.addSubnet(network, bits, 'ipv6')

export function isBlockedUrlHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/\.$/, '').replace(/^\[|\]$/g, '')
  if (BLOCKED_URL_HOSTS.has(host) || host.endsWith('.localhost')) return true
  const family = isIP(host)
  if (family === 4) return blockedAddresses.check(host, 'ipv4')
  if (family === 6) return host.includes('%') || blockedAddresses.check(host, 'ipv6')
  // Named hosts keep the documented posture: the resolver is trusted, so only
  // the explicit deny-list above applies.
  return false
}
