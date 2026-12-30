import { DatabaseSync } from 'node:sqlite'
import { describe, expect, it } from 'vitest'
import { ResearchJournalStore } from '../src/knowledge/research-journal-store.js'

describe('research journal atomicity', () => {
  it.each(['ABORT', 'ROLLBACK'])('keeps a retryable checkpoint and no credit after a SQLite %s', action => {
    const db = new DatabaseSync(':memory:')
    try {
      const journal = new ResearchJournalStore(db)
      const job = { id: 'run', owner: 'user', deadline: 1234, fingerprint: 'fp', stopDigest: 'stop' }
      expect(journal.admitResearchJob(job, 'before', 10, 'confirm')).toBe(true)
      // The last write fails after the credit insertion and payload update.
      db.exec(`CREATE TRIGGER busy BEFORE UPDATE OF ended_at ON research_work
        BEGIN SELECT RAISE(${action}, 'interrupted completion'); END`)
      expect(() => journal.saveResearchJob(job.id, 'after', 100, 'complete', 3)).toThrow('interrupted completion')
      expect(journal.researchByStop('stop')).toMatchObject({ payload: 'before', credited: 0, finished: false })
      expect(journal.researchUsage()).toEqual([])
      expect(journal.researchRuns(job.owner).items).toEqual([])
      db.exec('DROP TRIGGER busy')
      expect(journal.saveResearchJob(job.id, 'retry', 130, 'complete', 4)).toBe(true)
      expect(journal.saveResearchJob(job.id, 'replay', 150, 'complete', 5)).toBe(false)
      expect(journal.researchUsage()).toEqual([{ userId: 'user', runs: 1, lastAt: 130 }])
      expect(journal.researchRuns(job.owner).items).toMatchObject([{ outcome: 'complete', elapsedMs: 120, reservedSteps: 4 }])
      expect(journal.researchJob(job.id)).toMatchObject({ payload: 'retry', credited: 1, finished: true })
    } finally { db.close() }
  })
})
