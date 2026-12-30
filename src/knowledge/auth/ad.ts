/**
 * Active Directory backend.
 *
 * `SambaAdBackend` is the production implementation: `kinit` obtains a
 * Kerberos ticket for the signing-in user, and a Python worker using Samba's
 * bindings resolves nested group membership (LDAP) and verifies SMB3 file
 * access (signing and encryption required) with the user's own ticket.
 *
 * `MockAdBackend` is a JSON-backed stand-in for development and tests; it
 * implements the same interface so authentication, policy and retrieval run end
 * to end without a domain controller.
 * @module dsh-knowledge/knowledge/auth/ad
 */

import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { lstat, mkdtemp, readdir, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

/** One file/directory access question for the SMB worker. */
export interface Probe {
  readonly server: string
  readonly share: string
  /** Path components relative to the share root. */
  readonly parts: readonly string[]
  readonly directory: boolean
  /** SHA-256 of the exact bytes the index holds (file probes only). */
  readonly digest?: string
}

export interface DirectoryIdentity {
  readonly userSid: string
  readonly groupSids: readonly string[]
  readonly groups: string[]
}

export interface AdBackend {
  identity?(ticket: string, principal?: string): Promise<DirectoryIdentity>
  login(username: string, password: string): Promise<{ principal: string; ticket: string }>
  groups(ticket: string): Promise<string[]>
  /** Every domain group the signed-in user belongs to, not only policy groups. */
  memberGroups?(ticket: string): Promise<string[]>
  checkAccess(ticket: string, probes: readonly Probe[], signal?: AbortSignal): Promise<boolean[]>
  dispose(ticket: string): Promise<void>
}

export interface SambaAdOptions {
  realm: string
  domainController: string
  /** Group names the policy cares about (resolved to transitive membership). */
  policyGroups: string[]
  kinitPath?: string
  pythonPath?: string
  workerPath?: string
  timeoutMs?: number
  /** Kerberos ticket lifetime, matching the session TTL (minutes). */
  ticketLifetimeMinutes?: number
}

const ACCOUNT = /^[a-z0-9_][a-z0-9_. '\-]{0,63}$/i
const TICKET_DIR_PREFIX = 'kb-ad-'

/** Remove orphaned `/tmp/kb-ad-*` Kerberos ticket directories left by an earlier
 *  unclean exit, strictly skipping symlinks and directories owned by other UIDs. */
export async function cleanupOrphanedAdTickets(baseDir = tmpdir()): Promise<number> {
  const uid = process.getuid?.()
  let entries
  try {
    entries = await readdir(baseDir, { withFileTypes: true })
  } catch {
    return 0
  }
  let removed = 0
  for (const entry of entries) {
    if (!entry.name.startsWith(TICKET_DIR_PREFIX)) continue
    const full = join(baseDir, entry.name)
    try {
      const info = await lstat(full)
      if (!info.isDirectory() || info.isSymbolicLink()) continue
      if (uid !== undefined && info.uid !== uid) continue
      await rm(full, { recursive: true, force: true })
      removed += 1
    } catch {
      // Best-effort startup hygiene: skip unreadable or concurrently removed entries.
    }
  }
  return removed
}

/** Nearest directory containing package.json (works from src/ and lib/). */
function packageRoot(): string {
  let directory = dirname(fileURLToPath(import.meta.url))
  for (let depth = 0; depth < 8; depth++) {
    if (existsSync(join(directory, 'package.json'))) return directory
    directory = dirname(directory)
  }
  return process.cwd()
}

/**
 * Locate the bundled SMB/LDAP worker. The build copies `src/runtime/ad/` into
 * `lib/runtime/ad/` so a packed install has the script next to the bundles;
 * source checkouts and tests resolve the `src/` copy.
 */
export function defaultAdWorkerPath(): string {
  const root = packageRoot()
  for (const relativePath of [join('lib', 'runtime', 'ad', 'check_access.py'), join('src', 'runtime', 'ad', 'check_access.py')]) {
    const candidate = join(root, relativePath)
    if (existsSync(candidate)) return candidate
  }
  return join(root, 'lib', 'runtime', 'ad', 'check_access.py')
}

export class SambaAdBackend implements AdBackend {
  constructor(private readonly options: SambaAdOptions) {}

  async login(username: string, password: string): Promise<{ principal: string; ticket: string }> {
    const parts = username.trim().split('@')
    if (parts.length > 2) throw new Error('Enter your domain username')
    const account = parts[0] ?? ''
    const realm = parts[1]
    if (!ACCOUNT.test(account)) throw new Error('Enter your domain username')
    if (!password || password.length > 1024 || /[\r\n\0]/.test(password)) throw new Error('Enter your domain password')
    if (realm !== undefined && realm.toUpperCase() !== this.options.realm.toUpperCase()) {
      throw new Error('The domain does not match this reader')
    }
    const principal = `${account}@${this.options.realm.toUpperCase()}`
    const directory = await mkdtemp(join(tmpdir(), TICKET_DIR_PREFIX))
    const ticket = join(directory, 'ticket')
    const lifetime = Math.max(1, Math.floor(this.options.ticketLifetimeMinutes ?? 10))
    try {
      await run(
        this.options.kinitPath ?? '/usr/bin/kinit',
        ['-F', '-P', '-l', `${lifetime}m`, principal],
        password + '\n',
        ticket,
        this.options.timeoutMs ?? 15_000,
      )
      return { principal, ticket }
    } catch {
      await rm(directory, { recursive: true, force: true })
      throw new Error('Domain sign-in failed')
    }
  }

  async groups(ticket: string): Promise<string[]> {
    return (await this.identity(ticket)).groups
  }

  async identity(ticket: string, principal?: string): Promise<DirectoryIdentity> {
    const output = await run(this.python(), [this.worker()], JSON.stringify({
      action: 'groups',
      dc: this.options.domainController,
      groups: this.options.policyGroups,
      ...(principal !== undefined && principal !== '' ? { principal } : {}),
    }), ticket, this.options.timeoutMs ?? 20_000)
    const parsed = JSON.parse(output) as Partial<DirectoryIdentity>
    const isSid = (id: unknown): id is string => typeof id === 'string' && /^S-1-\d+(?:-\d+)+$/i.test(id)
    if (!Array.isArray(parsed.groups) || !isSid(parsed.userSid) || !Array.isArray(parsed.groupSids)
      || !parsed.groupSids.every(isSid)) throw new Error('Directory lookup returned an invalid security identifier')
    return { userSid: parsed.userSid, groupSids: parsed.groupSids, groups: parsed.groups.filter(group => typeof group === 'string') }
  }

  async checkAccess(ticket: string, probes: readonly Probe[], signal?: AbortSignal): Promise<boolean[]> {
    signal?.throwIfAborted()
    if (!probes.length) return []
    const results: boolean[] = []
    // The worker opens one SMB connection per (server, share) and batches
    // directory handles; 64 items keeps each invocation comfortably bounded.
    for (let offset = 0; offset < probes.length; offset += 64) {
      signal?.throwIfAborted()
      const batch = probes.slice(offset, offset + 64)
      const output = await run(this.python(), [this.worker()], JSON.stringify({
        action: 'access',
        items: batch.map(probe => ({
          server: probe.server,
          share: probe.share,
          parts: [...probe.parts],
          directory: probe.directory,
          ...(probe.digest !== undefined ? { digest: probe.digest } : {}),
        })),
      }), ticket, this.options.timeoutMs ?? 90_000, signal)
      const parsed = JSON.parse(output) as { allowed?: unknown }
      if (!Array.isArray(parsed.allowed) || parsed.allowed.length !== batch.length || parsed.allowed.some(value => typeof value !== 'boolean')) {
        throw new Error('SMB access check returned an incomplete result')
      }
      results.push(...parsed.allowed.map(value => value === true))
    }
    return results
  }

  async dispose(ticket: string): Promise<void> {
    const directory = dirname(ticket)
    if (basename(directory).startsWith(TICKET_DIR_PREFIX)) await rm(directory, { recursive: true, force: true })
  }

  private python(): string {
    return this.options.pythonPath ?? '/usr/bin/python3'
  }

  private worker(): string {
    return this.options.workerPath ?? defaultAdWorkerPath()
  }
}

/** One mock principal. `paths` are share-relative globs (`Engineering/**`). */
export interface MockUser {
  password: string
  groups: string[]
  paths: string[]
}

export class MockAdBackend implements AdBackend {
  private readonly users = new Map<string, MockUser>()

  static async load(file: string): Promise<MockAdBackend> {
    const raw = JSON.parse(await readFile(file, 'utf8')) as { users?: Record<string, MockUser> }
    const backend = new MockAdBackend()
    for (const [account, user] of Object.entries(raw.users ?? {})) {
      if (!user || typeof user.password !== 'string') continue
      backend.users.set(account.toLowerCase(), {
        password: user.password,
        groups: Array.isArray(user.groups) ? user.groups.filter(group => typeof group === 'string') : [],
        paths: Array.isArray(user.paths) ? user.paths.filter(path => typeof path === 'string') : [],
      })
    }
    if (backend.users.size === 0) throw new Error('The mock AD file has no users')
    return backend
  }

  async login(username: string, password: string): Promise<{ principal: string; ticket: string }> {
    const account = username.trim().toLowerCase().split('@')[0] ?? ''
    const user = this.users.get(account)
    if (!user || user.password !== password) throw new Error('Domain sign-in failed')
    return { principal: account, ticket: `mock:${account}` }
  }

  async groups(ticket: string): Promise<string[]> {
    const user = this.userFor(ticket)
    return user ? [...user.groups] : []
  }

  async memberGroups(ticket: string): Promise<string[]> {
    return this.groups(ticket)
  }

  async checkAccess(ticket: string, probes: readonly Probe[], signal?: AbortSignal): Promise<boolean[]> {
    signal?.throwIfAborted()
    const user = this.userFor(ticket)
    if (!user) return probes.map(() => false)
    return probes.map(probe => {
      const path = probe.parts.join('/')
      return user.paths.some(pattern => globMatch(pattern, path))
    })
  }

  async dispose(): Promise<void> {
    // Nothing to release: the mock ticket is just a string.
  }

  private userFor(ticket: string): MockUser | undefined {
    return ticket.startsWith('mock:') ? this.users.get(ticket.slice('mock:'.length)) : undefined
  }
}

/** Case-insensitive glob where `**` crosses separators and `*` does not. */
export function globMatch(pattern: string, path: string): boolean {
  const escaped = pattern
    .replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replace(/\*\*/g, '\u0000')
    .replace(/\*/g, '[^/]*')
    .replace(/\?/g, '.')
    .replace(/\u0000/g, '.*')
  return new RegExp(`^${escaped}$`, 'i').test(path)
}

function run(command: string, args: string[], input: string, ticket: string, timeout: number, signal?: AbortSignal): Promise<string> {
  signal?.throwIfAborted()
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      env: { ...process.env, KRB5CCNAME: `FILE:${ticket}` },
      stdio: ['pipe', 'pipe', 'ignore'],
    })
    let output = ''
    let settled = false
    let timer: NodeJS.Timeout | undefined
    const abort = () => { child.kill('SIGKILL'); finish(signal?.reason ?? new DOMException('Cancelled', 'AbortError')) }
    const finish = (error: Error | undefined, value?: string): void => {
      if (settled) return
      settled = true
      signal?.removeEventListener('abort', abort)
      if (timer !== undefined) clearTimeout(timer)
      if (error !== undefined) reject(error)
      else resolve(value ?? '')
    }
    signal?.addEventListener('abort', abort, { once: true })
    timer = setTimeout(() => {
      child.kill('SIGKILL')
      finish(new Error(`AD worker timed out after ${timeout}ms`))
    }, timeout)
    timer.unref()
    child.on('error', error => finish(error))
    child.stdout.setEncoding('utf8').on('data', (part: string) => {
      output += part
      if (output.length > 1_000_000) {
        child.kill('SIGKILL')
        finish(new Error('AD worker produced too much output'))
      }
    })
    child.stdin.on('error', () => undefined)
    child.on('close', code => {
      if (code === 0) finish(undefined, output)
      else finish(new Error(`${basename(command)} exited with code ${String(code)}`))
    })
    child.stdin.end(input)
  })
}
