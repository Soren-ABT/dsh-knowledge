import { setTimeout as delay } from 'node:timers/promises'
import { spawn, spawnSync } from 'node:child_process'

const DEFAULT_TERMINATION_GRACE_MS = 5_000

function waitForExit(child, timeoutMs) {
  if (child.exitCode !== null || child.signalCode != null) return Promise.resolve(true)
  return new Promise(resolve => {
    let timer
    const finish = (exited) => {
      if (timer !== undefined) clearTimeout(timer)
      child.removeListener('exit', onExit)
      resolve(exited)
    }
    const onExit = () => finish(true)
    child.once('exit', onExit)
    timer = setTimeout(() => finish(false), timeoutMs)
    timer.unref?.()
  })
}

// Detached POSIX children own a new process group. A launcher can exit
// first, so observe the group until it disappears before releasing its profile.
function signalGroup(pid, signal) {
  try { process.kill(-pid, signal); return true }
  catch (error) {
    if (error.code === 'ESRCH') return false
    throw error
  }
}

function verifyExitedGroup(pid) {
  // Probe only. The original PID may already have been recycled.
  if (signalGroup(pid, 0)) throw new Error('Cannot confirm descendant shutdown after launcher exit')
}

async function waitForGroup(child, pid, graceMs) {
  const deadline = performance.now() + graceMs
  while (signalGroup(pid, 0)) {
    const remaining = deadline - performance.now()
    if (remaining <= 0) return false
    await delay(Math.min(50, remaining))
  }
  if (!await waitForExit(child, Math.max(100, deadline - performance.now()))) {
    throw new Error('Could not verify launcher exit after its process group stopped')
  }
  return true
}

/** Terminate only the process tree rooted at a child this runner spawned. */
export async function terminateProcessTree(child, graceMs = DEFAULT_TERMINATION_GRACE_MS) {
  if (child.pid === undefined) return // Failed spawn, no process was created.
  if (child.exitCode !== null || child.signalCode != null) {
    if (process.platform === 'win32') throw new Error('Cannot confirm descendant shutdown after launcher exit')
    return verifyExitedGroup(child.pid)
  }
  if (process.platform === 'win32') {
    const result = spawnSync('taskkill.exe', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore', timeout: graceMs })
    if (result.status !== 0) throw new Error('Could not confirm process tree cleanup with taskkill')
    if (!await waitForExit(child, graceMs)) throw new Error('Child did not stop after taskkill')
    return
  }
  const pid = child.pid
  signalGroup(pid, 'SIGTERM')
  if (await waitForGroup(child, pid, graceMs)) return
  signalGroup(pid, 'SIGKILL')
  if (!await waitForGroup(child, pid, Math.min(graceMs, 1_000))) {
    throw new Error('Could not confirm process group shutdown after SIGKILL')
  }
}

/**
 * Run a command with a total deadline and deterministic process-tree cleanup.
 * Dependency injection keeps the lifecycle races independently testable.
 */
export function runSupervised(executable, args, options) {
  const {
    timeoutMs,
    terminationGraceMs = DEFAULT_TERMINATION_GRACE_MS,
    spawnImpl = spawn,
    terminateTree = terminateProcessTree,
    ...spawnOptions
  } = options
  return new Promise(resolve => {
    let settled = false
    let timedOut = false
    let timeout
    const child = spawnImpl(executable, args, {
      ...spawnOptions,
      detached: process.platform !== 'win32',
      shell: process.platform === 'win32' && executable.endsWith('.cmd'),
    })
    const finish = outcome => {
      if (settled) return
      settled = true
      if (timeout !== undefined) clearTimeout(timeout)
      resolve(outcome)
    }
    child.once('error', error => { if (!timedOut) finish({ kind: 'spawn_error', error }) })
    child.once('exit', (code, signal) => {
      if (timedOut) return
      try {
        if (process.platform !== 'win32' && child.pid !== undefined) verifyExitedGroup(child.pid)
        finish({ kind: 'exited', code, signal })
      } catch (error) {
        finish({ kind: 'spawn_error', error, cleanupFailed: true })
      }
    })
    timeout = setTimeout(() => {
      if (settled) return
      timedOut = true
      void Promise.resolve().then(() => terminateTree(child, terminationGraceMs))
        .then(() => finish({ kind: 'timed_out' }))
        .catch(error => finish({ kind: 'spawn_error', error, cleanupFailed: true }))
    }, timeoutMs)
    timeout.unref?.()
  })
}

/** Apply the authoritative manifest-based verdict after uninstall cleanup. */
export function verifyUninstallOutcome(outcome, profilePackage, options = {}) {
  const { strictBundleCleanup = false } = options
  if (outcome.kind === 'spawn_error') throw outcome.error
  const dependencyPresent = profilePackage.dependencies?.['dsh-knowledge'] !== undefined
  const bundlePresent = profilePackage.dsh?.profile?.bundles?.includes('dsh-knowledge') === true
  if (dependencyPresent) throw new Error('official DSH remove left dsh-knowledge in the profile package')
  if (outcome.kind === 'exited' && outcome.code !== 0) {
    throw new Error(`official DSH remove exited unsuccessfully (${outcome.code ?? outcome.signal ?? 'unknown'})`)
  }
  if (bundlePresent) {
    if (outcome.kind !== 'timed_out' || strictBundleCleanup) {
      throw new Error('official DSH remove left dsh-knowledge in the profile bundle stack')
    }
    return 'official DSH remove timed out after removing the package dependency but before reconciling the profile bundle stack; this is a known upstream DSH CLI cleanup issue and the temporary profile will be discarded'
  }
  if (outcome.kind === 'timed_out') {
    return 'official DSH remove timed out after updating the profile; the process tree was reclaimed and the on-disk uninstall state was verified'
  }
  return undefined
}

/** Format one-line local output or a native GitHub Actions warning annotation. */
export function formatUninstallWarning(message, options = {}) {
  const { githubActions = false } = options
  const oneLine = String(message).replace(/[\r\n]+/g, ' ').trim()
  if (!githubActions) return oneLine
  const escaped = oneLine.replace(/%/g, '%25')
  return `::warning title=DSH uninstall reconciliation::${escaped}`
}
