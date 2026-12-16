/** The store owns publication and accounting together. The tool host owns
 * payload validation, reauthorization and the investigation itself. */
export interface ResearchJournalEntry {
  readonly id: string
  readonly owner: string
  readonly fingerprint: string
  readonly deadline: number
  readonly updatedAt: number
  readonly finished: boolean
  readonly payload: string
}

export interface ResearchJournal {
  researchJob(id: string): ResearchJournalEntry | undefined
  admitResearchJob(job: Pick<ResearchJournalEntry, 'id' | 'owner' | 'fingerprint' | 'deadline'>, payload: string, now: number, decision: 'confirm' | 'decline'): boolean
  saveResearchJob(id: string, payload: string, now: number, finish?: 'complete' | 'closed'): boolean
  pruneResearchJobs(now: number): void
}
