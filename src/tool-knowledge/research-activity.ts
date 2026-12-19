import { realpathSync } from 'node:fs'
import { createRequire } from 'node:module'
import type { Context } from '@deepseek-ai/cordis'
import { z } from 'zod'
import type { ResearchReport, ResearchStep } from './research.js'

// Resolve from the host's tool runtime to share its Session implementation.
// The generic session append API would create a required event that prevents
// replay after a reload or when the plugin is absent.
const recordType = 'plugin:knowledge/research'
interface Records {
  Session: new (...args: never[]) => unknown
  appendPluginRecord(session: unknown, type: string, data: Activity): void
}

function recordWriter(session: unknown): Records['appendPluginRecord'] | undefined {
  if (!session) return
  // Linked development profiles may have a second copy of dsh-session.
  // Only the runtime that created this session can append plugin records.
  for (const entry of [import.meta.resolve('@deepseek-ai/dsh-tools'), process.argv[1]]) {
    if (!entry) continue
    // 0.3 moved the concrete class and the optional record API to the
    // store. The definitions package still resolves but exports neither.
    for (const name of ['@deepseek-ai/dsh-session-store', '@deepseek-ai/dsh-session']) {
      try {
        const records = createRequire(entry.startsWith('file:') ? entry : realpathSync(entry))(name) as Partial<Records>
        if (typeof records.Session === 'function' && session instanceof records.Session &&
            typeof records.appendPluginRecord === 'function') return records.appendPluginRecord
      } catch { /* A host may have only one of the two packages. */ }
    }
  }
}

const step = z.object({
  placement: z.enum(['indexer', 'harness']).optional(),
  kind: z.enum(['plan', 'search', 'read', 'verify', 'review', 'retry']),
  request: z.string(), response: z.string(),
  passages: z.array(z.object({ title: z.string(), text: z.string(), href: z.string().optional() })),
})

const snapshot = z.object({
  timeline: z.array(step).optional(), preview: z.string().optional(),
  callId: z.string().optional(), started: z.number(), ended: z.number().optional(),
  status: z.enum(['running', 'complete', 'partial', 'unavailable', 'stopped']),
  plan: z.array(z.string()), steps: z.array(z.string()), sources: z.array(z.string()),
}).nullable()
export type Activity = NonNullable<z.infer<typeof snapshot>>
type State = Activity | null
type Event = { type: string; data: unknown }
interface Projections {
  register(unit: {
    key: string; init(): State; stateVersion: number; stateSchema: typeof snapshot
    apply(state: State, event: Event): State
    wire: { viewSchema: typeof snapshot; view(state: State): State; summary: false }
  }): Promise<unknown>
}

export function registerActivity(ctx: Context) {
  ctx.inject(['sessionProjections'], async child => {
    const projections = child.get('sessionProjections') as Projections
    await projections.register({
      key: 'knowledgeResearch', init: () => null, stateVersion: 3, stateSchema: snapshot,
      apply(state, event) {
        if (event.type === 'turn/start') return null
        if (event.type === recordType) {
          const parsed = snapshot.safeParse(event.data)
          if (!parsed.success || !parsed.data) return state
          const next = parsed.data
          if (!next.timeline || !state?.timeline || state.started !== next.started || state.callId !== next.callId) return next
          return { ...next, timeline: [...state.timeline, ...next.timeline] }
        }
        if (event.type === 'turn/end' && state?.status === 'running') return { ...state, status: 'stopped' }
        return state
      },
      wire: { viewSchema: snapshot, view: state => state, summary: false },
    })
  })
}

// Store one delta per public action. The host folds these for the live
// conversation. Only the final tool card needs a complete replay snapshot.
export function activityFor(session: unknown, callId: string) {
  const append = recordWriter(session)
  let started: number | undefined
  const timeline: ResearchStep[] = []
  const common = { callId, plan: [], steps: [], sources: [] }
  return {
    progress(preview: string, item?: ResearchStep) {
      started ??= Date.now()
      if (item) timeline.push(item)
      append?.(session, recordType, { ...common, started, status: 'running', preview, timeline: item ? [item] : [] })
    },
    result(report: ResearchReport) {
      if (report.status === 'complete' && report.usageRecorded === false) {
        timeline.push({ kind: 'review', request: 'Record research usage', response: 'Research completed. The usage log could not confirm the credit.', passages: [] })
      }
      if (report.gaps.length && !timeline.some(item => item.kind === 'review')) {
        timeline.push({ kind: 'review', request: 'Check for missing evidence', response: report.gaps.join('\n'), passages: [] })
      }
      return { ...report, timeline, elapsedMs: report.elapsedMs ?? (started === undefined ? 0 : Math.max(0, Date.now() - started)) }
    },
    end(report?: ResearchReport) {
      append?.(session, recordType, { ...common, started: started ?? Date.now(), ended: Date.now(), status: report?.status ?? 'stopped', timeline: [] })
    },
  }
}
