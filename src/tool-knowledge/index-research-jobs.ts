import { createHash } from 'node:crypto'
import type { ChatReader } from '../knowledge/auth/chat-reader.js'
import type { KnowledgeService } from '../knowledge/index.js'
import type { ResearchJournal, ResearchJournalEntry } from '../knowledge/research-journal.js'
import { Capacity, untilAbort } from '../knowledge/shared-work.js'
import type { Channel } from './index-channel.js'
import { researchJournalPayload, researchProgress, type ResearchJournalPayload, type ResearchProgress } from './research-checkpoint.js'
import { notConfirmed } from './research-credit.js'
import { runResearch, type Decide, type ResearchReport } from './research.js'

const duration = 300_000
const unavailable = (reason: string): ResearchReport =>
  ({ status: 'unavailable', plan: [], steps: [], findings: [], gaps: [reason] })

function hash(value: unknown) {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex')
}

interface Input {
  readonly session: string
  readonly turnId: string
  readonly question: string
  readonly baseIds?: string[]
  readonly maxSteps?: number
  readonly after?: number
  readonly allowedBases: string[]
  readonly reader: ChatReader
  readonly markRunning: () => void
}

interface Active {
  readonly cancel: AbortController
  changed: AbortController
  failed?: boolean
}

export class IndexResearchJobs {
  private readonly pending = new Set<string>()
  private readonly active = new Map<string, Active>()
  private readonly slots = new Capacity(2, 0, () => new Error('Research at capacity.'))

  constructor(private readonly service: KnowledgeService) {}

  async handle(connection: Channel, input: Input, signal: AbortSignal, check: () => void, decide: Decide) {
    const journal = this.service.researchJournal
    if (!journal) return connection.send({ kind: 'storage-required' })
    const { user } = input.reader
    const id = hash(['index-research-v1', input.turnId, user.kind, user.directory?.userSid ?? user.id])
    const fingerprint = hash([input.question, input.maxSteps ?? 16, input.baseIds ? [...new Set(input.baseIds)].sort() : null])
    journal.pruneResearchJobs(Date.now())
    let entry = journal.researchJob(id)
    if (!entry) {
      if (!input.allowedBases.length) return connection.send({ kind: 'disabled' })
      if (this.pending.has(id)) return connection.send({ kind: 'duplicate' })
      this.pending.add(id)
      try {
        connection.send({ kind: 'approve', harness: false, durable: true })
        const approval = await untilAbort(connection.read(), AbortSignal.any([signal, AbortSignal.timeout(185000)]))
        check()
        if (approval.kind !== 'confirm' && approval.kind !== 'decline') return
        const now = Date.now()
        const payload: ResearchJournalPayload = { version: 1, bases: input.allowedBases, events: [] }
        // Persist a declined turn as terminal in the initial insert. It must
        // never appear runnable after a process interruption.
        if (approval.kind === 'decline') payload.report = unavailable(notConfirmed)
        if (!journal.admitResearchJob({ id, owner: user.id, fingerprint, deadline: now + duration }, JSON.stringify(payload), now, approval.kind)) {
          throw new Error('Research approval was already accepted.')
        }
        if (approval.kind === 'decline') {
          return connection.send({ kind: 'result', value: payload.report })
        }
        entry = journal.researchJob(id)!
      } finally { this.pending.delete(id) }
    } else {
      if (entry.owner !== user.id || entry.fingerprint !== fingerprint) return connection.send({ kind: 'conflict' })
      connection.send({ kind: 'attached', durable: true })
    }
    check()
    const saved = this.read(entry)
    if (!saved) return connection.send({ kind: 'result', value: unavailable('The saved research timeline is unavailable. Start a new question.') })
    if (!entry.finished) {
      input.markRunning()
      if (!this.active.has(id)) this.start(journal, entry, input, saved, decide)
    }
    return this.subscribe(journal, entry, connection, input, check, signal)
  }

  private read(entry: ResearchJournalEntry): ResearchJournalPayload | undefined {
    try {
      const data = researchJournalPayload.safeParse(JSON.parse(entry.payload))
      return data.success ? data.data : undefined
    } catch { return undefined }
  }

  private start(journal: ResearchJournal, entry: ResearchJournalEntry, input: Input, payload: ResearchJournalPayload, decide: Decide) {
    const active: Active = { cancel: new AbortController(), changed: new AbortController() }
    this.active.set(entry.id, active)
    const changed = () => {
      active.changed.abort()
      active.changed = new AbortController()
    }
    const save = (finish?: 'complete' | 'closed') => {
      const validated = researchJournalPayload.parse(payload)
      if (!journal.saveResearchJob(entry.id, JSON.stringify(validated), Date.now(), finish)) {
        throw new Error('Research checkpoint is no longer active.')
      }
      changed()
    }
    const run = async () => {
      const signal = AbortSignal.any([this.service.serviceSignal, input.reader.signal, active.cancel.signal])
      const release = await this.slots.acquire(1, signal)
      try {
        if (Date.now() >= entry.deadline) {
          payload.report = unavailable('The approved research deadline expired.')
          payload.events = []
          payload.checkpoint = undefined
          save('closed')
          return
        }
        // Do not silently narrow a previously approved selection. Otherwise
        // delivery can reject a report that has already consumed a credit.
        await this.requireSelection(input, payload.bases, signal)
        const pending: ResearchProgress[] = []
        if (!payload.events.length) pending.push({ preview: 'Planning on the indexing server…' })
        let recheck: (() => Promise<void>) | undefined
        const report = await runResearch(this.service, {
          question: input.question, baseIds: payload.bases, maxSteps: input.maxSteps,
          agentId: input.session, placement: 'indexer', reader: input.reader.user, signal,
          retainDeliveryCheck: verify => { recheck = verify },
          progress: (preview, step) => pending.push(researchProgress.parse({ preview, step })),
          checkpoint: {
            deadline: entry.deadline, state: payload.checkpoint,
            save: checkpoint => {
              payload.checkpoint = checkpoint
              payload.events.push(...pending.splice(0))
              save()
            },
          },
        }, decide)
        if (report.status === 'complete') await this.requireSelection(input, payload.bases, signal)
        await recheck?.()
        if (Date.now() >= entry.deadline) throw new Error('Research deadline expired.')
        signal.throwIfAborted()
        payload.events.push(...pending)
        payload.report = report.status === 'complete' ? { ...report, usageRecorded: true } : report
        save(report.status === 'complete' ? 'complete' : 'closed')
      } finally { release() }
    }
    void run().catch(() => {
      // Process shutdown leaves the last committed step available to the
      // same freshly authenticated reader. Logout, denial and Stop close it.
      if (this.service.serviceSignal.aborted) return
      payload.events = []
      payload.checkpoint = undefined
      payload.report = unavailable(active.cancel.signal.aborted
        ? 'Research was cancelled. No credit was used.'
        : Date.now() >= entry.deadline
          ? 'The approved research deadline expired.'
          : 'Research stopped before it could finish. Continue with ordinary knowledge search.')
      try { save('closed') } catch { active.failed = true }
    }).finally(() => {
      this.active.delete(entry.id)
      changed()
    })
  }

  private async subscribe(journal: ResearchJournal, entry: ResearchJournalEntry, connection: Channel,
    input: Input, check: () => void, signal: AbortSignal) {
    let cursor = input.after ?? 0
    // Closing the channel only removes this subscriber. Stop is explicit.
    const commands = new AbortController()
    void untilAbort(connection.read(), AbortSignal.any([signal, commands.signal])).then(frame => {
      if (frame.kind === 'cancel') {
        check()
        this.active.get(entry.id)?.cancel.abort()
      }
    }).catch(() => undefined)
    try {
      for (;;) {
        check()
        const active = this.active.get(entry.id)
        const updated = active?.changed.signal
        if (active?.failed) throw new Error('Research checkpoint could not be saved.')
        const row = journal.researchJob(entry.id)
        const payload = row && this.read(row)
        if (!payload) return connection.send({ kind: 'result', value: unavailable('The saved research timeline is unavailable.') })
        if (cursor > payload.events.length && !row.finished) throw new Error('Research event cursor is invalid.')
        if (payload.events.length > cursor || payload.report) {
          if (!await this.canReplay(input, payload, signal)) {
            return connection.send({ kind: 'result', value: unavailable('Saved research source access changed.') })
          }
          check()
          for (const event of payload.events.slice(cursor)) {
            connection.send({ kind: 'progress', seq: ++cursor, ...event })
          }
          if (payload.report) return connection.send({ kind: 'result', value: payload.report })
        }
        if (!updated) throw new Error('Research execution is unavailable.')
        if (!updated.aborted) {
          await untilAbort(new Promise<void>(resolve => updated.addEventListener('abort', () => resolve(), { once: true })), signal)
        }
      }
    } finally { commands.abort() }
  }

  private async requireSelection(input: Input, bases: string[], signal: AbortSignal) {
    for (const id of bases) {
      if (!await this.service.canAccessBase(input.reader.user, id, signal, true)) {
        throw new Error('Approved library is unavailable.')
      }
    }
    signal.throwIfAborted()
    if (!this.service.isEnabled() || this.service.resolveInvocationScope(bases).enabled.length !== bases.length
      || bases.some(id => !this.service.baseEligibleForReaderTools(id))) {
      throw new Error('Approved library selection changed.')
    }
  }

  private async canReplay(input: Input, payload: ResearchJournalPayload, signal: AbortSignal) {
    const sources = payload.checkpoint?.sources ?? []
    if (!sources.length) return true
    const enabled = this.service.resolveInvocationScope(payload.bases).enabled
    if (!this.service.isEnabled() || enabled.length !== payload.bases.length) return false
    const omitted = this.service.omittedFor(input.session)
    const ids = [...new Set(sources.map(source => source.documentId))]
    const allowed = await this.service.filterDocumentIds(input.reader.user, ids, signal, true)
    return sources.every(source => allowed.has(source.documentId) && !omitted.has(source.chunkId)
      && this.service.researchEvidenceStamp(source.documentId) === source.stamp
      && this.service.chunkAtIndex(source.documentId, source.index)?.id === source.chunkId)
  }
}
