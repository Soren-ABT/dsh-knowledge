/**
 * Ollama model management — pull models through the Ollama API with live
 * progress (NDJSON stream over POST /api/pull), list installed models
 * (GET /api/tags). Pulled models are selectable as the embedding provider
 * (provider `ollama`) and as local captioning VLMs, fully offline.
 * @module dsh-knowledge/knowledge/ollama
 */

import { nativeState } from './native-scope.js'
import { errorBodyText, httpFetchPinnedNoRedirect } from './net.js'
import { readJsonResponse } from './response-body.js'

export interface OllamaPullStatus {
  status: 'idle' | 'pulling' | 'ready' | 'error'
  /** 0–100 download progress while `pulling`. */
  progress: number
  message: string
}

/** 6h ceiling for a slow full-model pull (no per-attempt timeout in practice). */
const PULL_TIMEOUT_MS = 6 * 60 * 60_000
/** A pull stream that produces no bytes for this long is abandoned. */
const PULL_IDLE_MS = (() => {
  const raw = Number(process.env.DSH_KNOWLEDGE_PULL_IDLE_MS ?? '')
  return Number.isFinite(raw) && raw > 0 ? raw : 120_000
})()

export function getOllamaPullStatus(model: string): OllamaPullStatus {
  const ownerState = nativeState(OllamaPulls)
  return ownerState.ollamaPullStatus.get(model) ?? { status: 'idle', progress: 0, message: '' }
}

function ollamaBase(baseUrl: string): string {
  return (baseUrl.trim() === '' ? 'http://127.0.0.1:11434' : baseUrl.trim()).replace(/\/+$/, '')
}

/** An installed Ollama model (name + on-disk size in bytes when reported). */
export interface OllamaModelInfo {
  name: string
  size?: number
}

/** List models already installed in the Ollama server (with sizes when reported). */
export async function listOllamaModels(baseUrl: string): Promise<OllamaModelInfo[]> {
  const response = await httpFetchPinnedNoRedirect(`${ollamaBase(baseUrl)}/api/tags`, { timeoutMs: 30000 })
  if (!response.ok) throw new Error(`ollama tags failed: HTTP ${response.status}`)
  const json = await readJsonResponse<{ models?: Array<{ name?: string; size?: number }> }>(response, undefined, AbortSignal.timeout(30_000))
  return (json.models ?? [])
    .map(model => ({
      name: model.name ?? '',
      ...(typeof model.size === 'number' && model.size > 0 ? { size: model.size } : {}),
    }))
    .filter(model => model.name !== '')
}

/** Delete an installed model (Ollama refuses models that are currently running). */
export async function deleteOllamaModel(model: string, baseUrl: string): Promise<void> {
  const response = await httpFetchPinnedNoRedirect(`${ollamaBase(baseUrl)}/api/delete`, {
    method: 'DELETE',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model }),
    timeoutMs: 120000,
  })
  if (!response.ok) {
    throw new Error(`ollama delete failed: HTTP ${response.status} ${await errorBodyText(response)}`)
  }
}

/**
 * Pull a model from Ollama's registry with streamed progress. Idempotent per
 * model while a pull is in flight; progress is observed through
 * {@link getOllamaPullStatus}. Failures land in the status map (never
 * swallowed) and rethrow. {@link cancelOllamaPull} aborts the stream; the
 * partial download stays in Ollama's store (it resumes on the next pull).
 */
export async function pullOllamaModel(model: string, baseUrl: string): Promise<void> {
  const ownerState = nativeState(OllamaPulls)
  const existing = ownerState.ollamaPullInFlight.get(model)
  if (existing !== undefined) return existing
  const run = (async (): Promise<void> => {
    ownerState.ollamaPullStatus.set(model, { status: 'pulling', progress: 0, message: '' })
    const controller = new AbortController()
    ownerState.ollamaPullAborts.set(model, controller)
    // Distinguish the watchdog abort from a user cancel: a timeout is a
    // failure, a cancel is a deliberate stop.
    let timedOut = false
    const watchdog = setTimeout(() => {
      timedOut = true
      controller.abort()
    }, PULL_TIMEOUT_MS)
    try {
      const response = await httpFetchPinnedNoRedirect(`${ollamaBase(baseUrl)}/api/pull`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model, stream: true }),
        timeoutMs: PULL_TIMEOUT_MS,
        signal: controller.signal,
      })
      if (!response.ok) {
        throw new Error(`ollama pull failed: HTTP ${response.status} ${await errorBodyText(response)}`)
      }
      // NDJSON stream: { status: 'pulling'|'success'|..., total, completed }.
      // TextDecoder streaming avoids re-encoding each chunk; cancellation
      // surfaces as an AbortError from the stream iterator.
      const decoder = new TextDecoder()
      let buffer = ''
      // Header timeout is not enough: a server can send headers and then stall
      // the body forever. Abort the pull when the stream goes silent.
      let idle = setTimeout(() => { timedOut = true; controller.abort() }, PULL_IDLE_MS)
      try {
      for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
        clearTimeout(idle)
        idle = setTimeout(() => { timedOut = true; controller.abort() }, PULL_IDLE_MS)
        buffer += decoder.decode(chunk, { stream: true })
        // Defensive bound: a misbehaving server streaming an endless line must
        // not grow the buffer without limit.
        if (buffer.length > 1_000_000) buffer = buffer.slice(-65_536)
        let newline = buffer.indexOf('\n')
        while (newline >= 0) {
          const line = buffer.slice(0, newline).trim()
          buffer = buffer.slice(newline + 1)
          if (line === '') {
            newline = buffer.indexOf('\n')
            continue
          }
          try {
            const event = JSON.parse(line) as { status?: string; total?: number; completed?: number }
            if (event.status === 'success' || event.status === 'ready') {
              ownerState.ollamaPullStatus.set(model, { status: 'ready', progress: 100, message: '' })
            } else if (typeof event.total === 'number' && event.total > 0) {
              const progress = Math.min(100, Math.round(((event.completed ?? 0) / event.total) * 100))
              ownerState.ollamaPullStatus.set(model, { status: 'pulling', progress, message: event.status ?? '' })
            } else if (event.status !== undefined) {
              ownerState.ollamaPullStatus.set(model, { status: 'pulling', progress: 0, message: event.status })
            }
          } catch {
            // malformed line — skip
          }
          newline = buffer.indexOf('\n')
        }
      }
      } finally {
        clearTimeout(idle)
      }
      // Stream ended without a success event (some servers omit it on cached pulls).
      const current = ownerState.ollamaPullStatus.get(model)
      if (current?.status !== 'ready') {
        ownerState.ollamaPullStatus.set(model, { status: 'ready', progress: 100, message: '' })
      }
    } catch (error) {
      const aborted = controller.signal.aborted
      ownerState.ollamaPullStatus.set(model, {
        status: timedOut ? 'error' : aborted ? 'idle' : 'error',
        progress: 0,
        message: timedOut ? 'pull timed out' : aborted ? '' : error instanceof Error ? error.message : String(error),
      })
      if (aborted || timedOut) return
      throw error
    } finally {
      clearTimeout(watchdog)
      ownerState.ollamaPullAborts.delete(model)
    }
  })()
  ownerState.ollamaPullInFlight.set(model, run)
  // The finally chain must not leak a rejection: `run.finally(...)` yields a
  // NEW promise that rejects when `run` rejects (e.g. the Ollama server went
  // away mid-pull) — leaving it `void` would trigger Node's
  // unhandledRejection and kill the whole DSH process.
  void run.finally(() => { ownerState.ollamaPullInFlight.delete(model) }).catch(() => {})
  return run
}

/** Abort an in-flight pull: the stream closes, the status resets to idle. */
export function cancelOllamaPull(model: string): void {
  const ownerState = nativeState(OllamaPulls)
  const controller = ownerState.ollamaPullAborts.get(model)
  ownerState.ollamaPullStatus.set(model, { status: 'idle', progress: 0, message: '' })
  controller?.abort()
}

/**
 * Every pull currently in flight, for the settings panel to restore its
 * progress cards after a close/reopen (the UI state is per-component; the
 * pull itself lives here in the service and survives panel close).
 */
export function activeOllamaPulls(): Array<{ model: string; status: OllamaPullStatus['status']; progress: number; message: string }> {
  const ownerState = nativeState(OllamaPulls)
  const pulls: Array<{ model: string; status: OllamaPullStatus['status']; progress: number; message: string }> = []
  for (const [model, status] of ownerState.ollamaPullStatus) {
    if (status.status === 'pulling') pulls.push({ model, ...status })
  }
  return pulls
}

class OllamaPulls {
  /** Live pull state per model name (settings poller drives the UI). */
  readonly ollamaPullStatus = new Map<string, OllamaPullStatus>()
  /** One in-flight pull per model (concurrent callers share it). */
  readonly ollamaPullInFlight = new Map<string, Promise<void>>()
  /** Abort handles for in-flight pulls (cancel support). */
  readonly ollamaPullAborts = new Map<string, AbortController>()
}
