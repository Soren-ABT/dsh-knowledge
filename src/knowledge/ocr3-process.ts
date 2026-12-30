/**
 * Child-process runner for the managed OvisOCR3 installer.
 *
 * Installation steps (uv, Python, pip, the worker's model installer and
 * doctor) run detached in their own process group so a cancellation kills the
 * whole tree instead of leaving a pip child writing into a staging directory.
 * Output is streamed line-by-line to the installer's progress reporter.
 * @module dsh-knowledge/knowledge/ocr3-process
 */

import { spawn } from 'node:child_process'
import { createInterface } from 'node:readline'

export interface RunOcr3Options {
  cwd?: string
  env?: NodeJS.ProcessEnv
  signal: AbortSignal
  /** Per-command deadline, including pip and model verification. */
  timeoutMs?: number
  /** Called for each stdout/stderr line (already trimmed, bounded). */
  onLine?: (line: string) => void
}

function terminateGroup(child: ReturnType<typeof spawn>): void {
  const pid = child.pid
  if (pid === undefined || pid <= 0 || child.exitCode !== null || child.signalCode !== null) return
  try {
    process.kill(-pid, 'SIGTERM')
  } catch {
    try { child.kill('SIGTERM') } catch { /* already exited */ }
  }
  const timer = setTimeout(() => {
    try { process.kill(-pid, 'SIGKILL') } catch { /* already exited */ }
  }, 5000)
  timer.unref()
  child.once('close', () => clearTimeout(timer))
}

export function runOcr3Command(command: string, args: readonly string[], options: RunOcr3Options): Promise<void> {
  const { onLine } = options
  const signal = AbortSignal.any([options.signal, AbortSignal.timeout(options.timeoutMs ?? 30 * 60_000)])
  signal.throwIfAborted()
  return new Promise((resolve, reject) => {
    const child = spawn(command, [...args], {
      cwd: options.cwd,
      env: options.env ?? process.env,
      detached: process.platform !== 'win32',
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let detail = ''
    let settled = false
    const finish = (error?: Error): void => {
      if (settled) return
      settled = true
      signal.removeEventListener('abort', cancel)
      if (error === undefined) resolve()
      else reject(error)
    }
    const report = (line: string): void => {
      const text = line.trim()
      if (text === '' || onLine === undefined) return
      onLine(text.slice(0, 400))
    }
    const output = createInterface({ input: child.stdout })
    const errors = createInterface({ input: child.stderr })
    output.on('line', report)
    errors.on('line', (line) => {
      const text = line.trim()
      if (text !== '') detail = text.slice(-800)
      report(text)
    })
    const cancel = (): void => terminateGroup(child)
    signal.addEventListener('abort', cancel, { once: true })
    if (signal.aborted) cancel()
    child.once('error', (error) => finish(error))
    child.once('close', (code) => {
      if (signal.aborted) {
        finish(signal.reason instanceof Error ? signal.reason : new Error('Installation cancelled'))
        return
      }
      finish(code === 0 ? undefined : new Error(detail || `${command} exited with code ${code}`))
    })
  })
}
