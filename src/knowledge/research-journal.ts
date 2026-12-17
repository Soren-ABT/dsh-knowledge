/** The store owns publication and accounting together. The tool host owns
 * payload validation, reauthorization and the investigation itself. */
export interface ResearchJournalEntry {
  readonly id: string
  readonly owner: string
  readonly fingerprint: string
  readonly deadline: number
  readonly startedAt?: number | null
  readonly credited?: number
  readonly stopDigest?: string | null
  readonly updatedAt: number
  readonly finished: boolean
  readonly payload: string
}

export interface InferenceUsage {
  queued?: boolean
  queueMs?: number
  inputTokens?: number
  outputTokens?: number
}

export interface ResearchCall extends InferenceUsage {
  queueMs: number
  inferenceMs: number | null
  dispatched?: boolean
}

export type ResearchOutcome = 'complete' | 'partial' | 'unavailable' | 'cancelled'

export interface ResearchJournal {
  researchTotals(): import('./research-work.js').ResearchTotals[]
  researchRuns(userId: string, before?: string): import('./research-work.js').ResearchPage
  recordResearchCall(id: string, sample: ResearchCall): void
  researchJob(id: string): ResearchJournalEntry | undefined
  researchByStop(digest: string): ResearchJournalEntry | undefined
  bindResearchStop(id: string, digest: string): void
  admitResearchJob(job: Pick<ResearchJournalEntry, 'id' | 'owner' | 'fingerprint' | 'deadline' | 'stopDigest'>, payload: string, now: number, decision: 'confirm' | 'decline'): boolean
  saveResearchJob(id: string, payload: string, now: number, finish?: ResearchOutcome, reservedSteps?: number): boolean
  pruneResearchJobs(now: number): void
}
