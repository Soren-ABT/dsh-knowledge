/**
 * Ollama model management — pull models through the Ollama API with live
 * progress (NDJSON stream over POST /api/pull), list installed models
 * (GET /api/tags). Pulled models are selectable as the embedding provider
 * (provider `ollama`) and as local captioning VLMs, fully offline.
 * @module dsh-knowledge/knowledge/ollama
 */

import { createHash, randomUUID } from 'node:crypto'
import { ollamaBase } from '../ollama-endpoint.js'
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

interface PullJob {
  readonly jobId: string
  readonly model: string
  readonly endpoint: string
  status: OllamaPullStatus
  controller?: AbortController
  task?: Promise<void>
}
class OllamaPulls {
  readonly jobs = new Map<string, PullJob>()
  readonly latest = new Map<string, PullJob>()
}
const idleStatus = (): OllamaPullStatus => ({ status: 'idle', progress: 0, message: '' })

function displayServer(endpoint: string): string {
  const { origin, pathname } = new URL(endpoint)
  return pathname === '/' ? origin : origin + ' · ' + createHash('sha256').update(endpoint).digest('hex').slice(0, 12)
}
function modelTag(model: string): string {
  const name = model.trim()
  return name.slice(name.lastIndexOf('/') + 1).includes(':') ? name : name + ':latest'
}
function findJob(model: string, jobId?: string): PullJob | undefined {
  const { jobs, latest } = nativeState(OllamaPulls)
  const matches = (job: PullJob | undefined) => job && modelTag(job.model) === modelTag(model)
  if (jobId !== undefined) { const job = jobs.get(jobId); return matches(job) ? job : undefined }
  const named = [...latest.values()].filter(matches)
  return named.length === 1 ? named[0] : undefined
}
export function getOllamaPullStatus(model: string, jobId?: string): OllamaPullStatus {
  return findJob(model, jobId)?.status ?? idleStatus()
}

/** An installed Ollama model (name + on-disk size in bytes when reported). */
export interface OllamaModelInfo {
  name: string
  size?: number
}

/** List models already installed in the Ollama server (with sizes when reported). */
export async function listOllamaModels(baseUrl: string, caller?: AbortSignal): Promise<OllamaModelInfo[]> {
  const timeout = AbortSignal.timeout(30_000)
  const signal = caller ? AbortSignal.any([caller, timeout]) : timeout
  const response = await httpFetchPinnedNoRedirect(ollamaBase(baseUrl) + '/api/tags', { timeoutMs: 30_000, signal })
  if (!response.ok) { await response.body?.cancel(); throw new Error('Ollama tags failed (HTTP ' + response.status + ')') }
  const json = await readJsonResponse<{ models?: Array<{ name?: string; size?: number }> }>(response, undefined, signal)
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
export function startOllamaPull(model: string, baseUrl: string): { jobId: string; endpoint: string; task: Promise<void> } {
  const { jobs, latest } = nativeState(OllamaPulls)
  const endpoint = ollamaBase(baseUrl)
  const key = JSON.stringify([endpoint, modelTag(model)])
  const prior = latest.get(key)
  if (prior?.task && !prior.controller?.signal.aborted) return { jobId: prior.jobId, endpoint: displayServer(endpoint), task: prior.task }
  const jobId = randomUUID()
  const controller = new AbortController()
  const job: PullJob = { jobId, model, endpoint, controller, status: { status: 'pulling', progress: 0, message: '' } }
  latest.set(key, job)
  jobs.set(jobId, job)
  let timedOut = false
  const expire = () => { timedOut = true; controller.abort() }
  const watchdog = setTimeout(expire, PULL_TIMEOUT_MS)
  const run = async () => {
    controller.signal.throwIfAborted()
    const response = await httpFetchPinnedNoRedirect(job.endpoint + '/api/pull', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ model, stream: true }),
      timeoutMs: PULL_TIMEOUT_MS, signal: controller.signal,
    })
    if (!response.ok) throw new Error('Ollama pull failed (HTTP ' + response.status + ') ' + await errorBodyText(response))
    let complete = false, buffer = ''
    const decoder = new TextDecoder('utf-8', { fatal: true })
    const event = (line: string) => {
      if (line.length > 65_536) throw new Error('Ollama progress record is too long')
      if (!line.trim()) return
      let value
      try { value = JSON.parse(line) } catch { throw new Error('Ollama returned invalid pull progress') }
      if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Ollama returned invalid pull progress')
      if ('error' in value) throw new Error('Ollama reported a pull error')
      if (typeof value.status !== 'string') throw new Error('Ollama progress is missing its status')
      if (value.status === 'success' || value.status === 'ready') { complete = true; return }
      const progress = Number.isFinite(value.total) && value.total > 0 && Number.isFinite(value.completed)
        ? Math.max(0, Math.min(100, Math.round(value.completed / value.total * 100))) : 0
      job.status = { status: 'pulling', progress, message: value.status.slice(0, 300) }
    }
    const idle = setTimeout(expire, PULL_IDLE_MS)
    try {
      if (response.body) for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
        controller.signal.throwIfAborted()
        idle.refresh()
        buffer += decoder.decode(chunk, { stream: true })
        let newline
        while ((newline = buffer.indexOf('\n')) !== -1) {
          event(buffer.slice(0, newline))
          buffer = buffer.slice(newline + 1)
        }
        if (buffer.length > 65_536) throw new Error('Ollama progress record is too long')
      }
      event(buffer + decoder.decode())
    } finally { clearTimeout(idle) }
    controller.signal.throwIfAborted()
    if (!complete && !(await listOllamaModels(job.endpoint, controller.signal)).some(item => modelTag(item.name) === modelTag(model))) {
      throw new Error('Ollama ended the pull before confirming installation')
    }
    controller.signal.throwIfAborted()
    job.status = { status: 'ready', progress: 100, message: '' }
  }
  // A cancelled attempt may still be closing its response stream. A retry
  // gets its own identity immediately and starts when that attempt settles.
  job.task = (prior?.task ? prior.task.then(run, run) : run()).catch(error => {
    if (controller.signal.aborted && !timedOut) { job.status = idleStatus(); return }
    job.status = { status: 'error', progress: 0, message: timedOut ? 'pull timed out' : String(error instanceof Error ? error.message : error).slice(0, 512) }
    if (!timedOut) throw error
  }).finally(() => {
    clearTimeout(watchdog)
    delete job.controller
    delete job.task
    if (jobs.size > 256) for (const [id, entry] of jobs) {
      if (!entry.task) {
        jobs.delete(id)
        const route = JSON.stringify([entry.endpoint, modelTag(entry.model)])
        if (latest.get(route) === entry) latest.delete(route)
      }
      if (jobs.size <= 256) break
    }
  })
  return { jobId, endpoint: displayServer(endpoint), task: job.task }
}

export async function pullOllamaModel(model: string, baseUrl: string): Promise<void> {
  return startOllamaPull(model, baseUrl).task
}

export function cancelOllamaPull(model: string, jobId?: string): void {
  const job = findJob(model, jobId)
  if (job?.controller) { job.status = idleStatus(); job.controller.abort() }
}

export function activeOllamaPulls(): Array<{ jobId: string; model: string; endpoint: string } & OllamaPullStatus> {
  return [...nativeState(OllamaPulls).jobs.values()].filter(job => job.controller && !job.controller.signal.aborted)
    .map(({ jobId, model, endpoint, status }) => ({ jobId, model, endpoint: displayServer(endpoint), ...status }))
}
