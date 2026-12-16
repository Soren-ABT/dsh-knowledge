import { approvedOrigin } from './boundaries.ts'
import type { Call, Engine, Installer } from './ports.ts'

export type Settings = Readonly<{ kb: string; router: string; allowFallback: boolean }>
export interface SettingsStore {
  authorizeAdmin(call: Call): Promise<void>
  compatible(origin: string, service: 'kb' | 'router', signal: AbortSignal): Promise<boolean>
  compareAndSet(call: Call, version: string, draft: Settings): Promise<boolean>
}

export async function updateSettings(
  store: SettingsStore,
  call: Call,
  prior: string,
  draft: Settings,
  trust: { kb: readonly string[]; router: readonly string[] },
) {
  call.signal.throwIfAborted()
  await store.authorizeAdmin(call)
  const next = Object.freeze({
    kb: approvedOrigin(draft.kb, trust.kb),
    router: approvedOrigin(draft.router, trust.router),
    allowFallback: draft.allowFallback,
  })
  if (typeof next.allowFallback !== 'boolean') throw new Error('Expected fallback policy')
  for (const role of ['kb', 'router'] as const) {
    call.signal.throwIfAborted()
    if (!(await store.compatible(next[role], role, call.signal))) throw new Error('Incompatible ' + role)
  }
  // The backend must also enforce the caller's current grant at the commit.
  await store.authorizeAdmin(call)
  call.signal.throwIfAborted()
  if (!(await store.compareAndSet(call, prior, next))) throw new Error('Settings changed, reload')
}

export async function prepareUpgrade(
  installer: Installer,
  verified: { digest: string; manifest: unknown },
  available: bigint,
  signal: AbortSignal,
) {
  signal.throwIfAborted()
  const plan = await installer.inspect(verified.manifest)
  if (plan.blockers.length || plan.bytesNeeded < 0n || plan.bytesNeeded > available)
    throw new Error('Install prerequisites unmet')
  signal.throwIfAborted()
  return installer.stage(verified.digest, signal)
}

// Entry is removed from routing before stopping local admissions. A timeout
// leaves the worker draining for an operator decision, never a forced kill.
export async function retire(
  engine: Engine,
  registry: {
    drain(): Promise<void>
    waitForIdle(signal: AbortSignal): Promise<void>
    remove(): Promise<void>
  },
  signal: AbortSignal,
) {
  signal.throwIfAborted()
  await registry.drain()
  await engine.stopAccepting()
  await registry.waitForIdle(signal)
  signal.throwIfAborted()
  await engine.stop(signal)
  await registry.remove()
}
