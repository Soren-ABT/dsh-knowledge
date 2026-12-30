import type { DatabaseSync } from 'node:sqlite'
import type { ResearchCall, ResearchJournal, ResearchJournalEntry, ResearchOutcome } from './research-journal.js'
import { installResearchWork, recordCall, researchRuns, researchTotals } from './research-work.js'

function checkPayloadSize(payload: string): void {
  if (Buffer.byteLength(payload) > 1_048_576) throw new Error('Research checkpoint exceeds the storage limit.')
}

/** A single transaction saves the result, usage credit and elapsed time.
 * The admission key outlives its payload to prevent replays. */
export class ResearchJournalStore implements ResearchJournal {
  constructor(private readonly db: DatabaseSync) {
    db.exec('CREATE TABLE IF NOT EXISTS research_usage (run_id TEXT PRIMARY KEY NOT NULL, user_id TEXT, at INTEGER NOT NULL)')
    db.exec('CREATE INDEX IF NOT EXISTS research_usage_user ON research_usage(user_id, at)')
    db.exec(`CREATE TABLE IF NOT EXISTS research_job (
      id TEXT PRIMARY KEY NOT NULL, owner TEXT NOT NULL, fingerprint TEXT NOT NULL,
      deadline INTEGER NOT NULL, updated_at INTEGER NOT NULL, finished INTEGER NOT NULL DEFAULT 0,
      payload TEXT NOT NULL
    )`)
    db.exec("CREATE INDEX IF NOT EXISTS research_job_updated ON research_job(updated_at) WHERE payload != ''")
    if (!db.prepare("SELECT 1 FROM pragma_table_info('research_job') WHERE name='stop_digest'").get()) {
      db.exec('ALTER TABLE research_job ADD COLUMN stop_digest TEXT')
    }
    db.exec('CREATE UNIQUE INDEX IF NOT EXISTS research_job_stop ON research_job(stop_digest) WHERE stop_digest IS NOT NULL')
    installResearchWork(db)
  }

  recordResearch(runId: string, userId: string | null, at: number): void {
    this.db.prepare('INSERT INTO research_usage (run_id, user_id, at) VALUES (?, ?, ?) ON CONFLICT(run_id) DO NOTHING')
      .run(runId, userId, at)
  }

  researchJob(id: string): ResearchJournalEntry | undefined {
    const row = this.db.prepare(`SELECT id, owner, fingerprint, deadline, updated_at AS updatedAt, finished, payload,
      stop_digest AS stopDigest, (SELECT started_at FROM research_work WHERE run_id=id) AS startedAt,
      EXISTS(SELECT 1 FROM research_usage WHERE run_id=id) AS credited
      FROM research_job WHERE id = ?`).get(id) as (Omit<ResearchJournalEntry, 'finished'> & { finished: number }) | undefined
    return row && { ...row, finished: row.finished === 1 }
  }

  researchByStop(digest: string): ResearchJournalEntry | undefined {
    const row = this.db.prepare('SELECT id FROM research_job WHERE stop_digest=?').get(digest)
    return typeof row?.id === 'string' ? this.researchJob(row.id) : undefined
  }

  bindResearchStop(id: string, digest: string) {
    this.db.prepare('UPDATE research_job SET stop_digest=? WHERE id=? AND finished=0').run(digest, id)
  }

  admitResearchJob(job: Pick<ResearchJournalEntry, 'id' | 'owner' | 'fingerprint' | 'deadline' | 'stopDigest'>, payload: string, now: number, decision: 'confirm' | 'decline'): boolean {
    checkPayloadSize(payload)
    return this.db.prepare(`INSERT INTO research_job (id, owner, fingerprint, deadline, updated_at, payload, finished, stop_digest)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO NOTHING`)
      .run(job.id, job.owner, job.fingerprint, job.deadline, now, payload, decision === 'confirm' ? 0 : 1, job.stopDigest ?? null).changes === 1
  }

  researchTotals() { return researchTotals(this.db) }

  researchRuns(userId: string, before?: string) { return researchRuns(this.db, userId, before) }

  recordResearchCall(id: string, call: ResearchCall) { recordCall(this.db, id, call) }

  saveResearchJob(id: string, payload: string, now: number, finish?: ResearchOutcome, reservedSteps?: number): boolean {
    checkPayloadSize(payload)
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const result = this.db.prepare(`UPDATE research_job SET payload = ?, updated_at = ?, finished = ?
        WHERE id = ? AND finished = 0 RETURNING owner`).get(payload, now, finish ? 1 : 0, id) as { owner: string } | undefined
      if (result && reservedSteps !== undefined) {
        this.db.prepare('UPDATE research_work SET reserved_steps=? WHERE run_id=?').run(reservedSteps, id)
      }
      if (result && finish) {
        if (finish === 'complete') this.recordResearch(id, result.owner, now)
        this.db.prepare('UPDATE research_work SET ended_at=?, outcome=? WHERE run_id=? AND ended_at IS NULL')
          .run(now, finish, id)
      }
      this.db.exec('COMMIT')
      return result !== undefined
    } catch (error) {
      if (this.db.isTransaction) this.db.exec('ROLLBACK')
      throw error
    }
  }

  pruneResearchJobs(now: number): void {
    // Keep the approval key after removing retained evidence so an old client
    // replay cannot start a second investigation.
    this.db.prepare(`UPDATE research_job SET payload = '', finished = 1
      WHERE updated_at < ? AND payload != ''`).run(now - 86_400_000)
  }

  researchUsage(): Array<{ userId: string | null; runs: number; lastAt: number }> {
    return this.db.prepare(`SELECT user_id AS userId, COUNT(*) AS runs, MAX(at) AS lastAt
      FROM research_usage GROUP BY user_id ORDER BY lastAt DESC, user_id`).all() as Array<{ userId: string | null; runs: number; lastAt: number }>
  }
}
