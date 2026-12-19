import type { DatabaseSync } from 'node:sqlite'
import type { ResearchCall, ResearchOutcome } from './research-journal.js'

interface WorkMeasurements {
  elapsedMs: number
  reservedSteps: number | null
  calls: number
  meteredCalls: number
  queueMs: number
  inferenceMs: number | null
  inputTokens: number | null
  outputTokens: number | null
  totalTokens: number | null
  minutesPerToken: number | null
  tokensPerSecond: number | null
}

export interface ResearchTotals extends WorkMeasurements {
  userId: string
  lastAt: number
  completed: number
  partial: number
  cancelled: number
  unavailable: number
  minutesPerCredit: number | null
}

export interface ResearchRun extends WorkMeasurements {
  id: string
  startedAt: number
  endedAt: number
  outcome: ResearchOutcome
}

export interface ResearchPage {
  items: ResearchRun[]
  next?: string
}

// One row per accepted job. Triggers share the admission and completion
// transactions, including cleanup of abandoned jobs, without parsing evidence.
// Never infer historical durations from the last checkpoint or token lengths.
export function installResearchWork(db: DatabaseSync) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS research_work (
      run_id TEXT PRIMARY KEY NOT NULL, user_id TEXT NOT NULL,
      started_at INTEGER NOT NULL, ended_at INTEGER, outcome TEXT, reserved_steps INTEGER,
      calls INTEGER NOT NULL DEFAULT 0, metered_calls INTEGER NOT NULL DEFAULT 0,
      queue_ms INTEGER NOT NULL DEFAULT 0, inference_ms INTEGER NOT NULL DEFAULT 0,
      input_tokens INTEGER NOT NULL DEFAULT 0, output_tokens INTEGER NOT NULL DEFAULT 0
    );
    CREATE INDEX IF NOT EXISTS research_work_user ON research_work(user_id, ended_at);
    CREATE TRIGGER IF NOT EXISTS research_work_pruned AFTER UPDATE OF payload ON research_job
    WHEN NEW.payload = '' AND OLD.finished = 0 BEGIN
      UPDATE research_work SET ended_at=OLD.updated_at, outcome='unavailable'
      WHERE run_id=OLD.id AND ended_at IS NULL;
    END;
  `)
  // Calls and reserved steps can differ after Stop or a restart. Historical
  // rows may already have lost their checkpoints, so leave unknowns empty.
  if (!db.prepare("SELECT 1 FROM pragma_table_info('research_work') WHERE name='reserved_steps'").get()) {
    db.exec('ALTER TABLE research_work ADD COLUMN reserved_steps INTEGER')
  }
  // A new run can end before its first checkpoint. Record a known zero at
  // admission without rewriting any older rows or deriving steps from calls.
  if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='trigger' AND name='research_work_admitted' AND instr(sql,'reserved_steps')>0").get()) {
    db.exec(`
      DROP TRIGGER IF EXISTS research_work_admitted;
      CREATE TRIGGER research_work_admitted AFTER INSERT ON research_job
      WHEN NEW.finished = 0 BEGIN
        INSERT INTO research_work(run_id,user_id,started_at,reserved_steps) VALUES(NEW.id,NEW.owner,NEW.updated_at,0);
      END;
    `)
  }
}

export function recordCall(db: DatabaseSync, id: string, sample: ResearchCall) {
  const { inputTokens, outputTokens, queueMs, inferenceMs } = sample
  const measured = [inputTokens, outputTokens].every(n => n !== undefined && Number.isSafeInteger(n) && n >= 0)
  if (sample.dispatched === false) {
    db.prepare('UPDATE research_work SET queue_ms=queue_ms+? WHERE run_id=? AND ended_at IS NULL').run(queueMs, id)
    return
  }
  db.prepare(`UPDATE research_work SET calls=calls+1, metered_calls=metered_calls+?,
    queue_ms=queue_ms+?, inference_ms=inference_ms+?, input_tokens=input_tokens+?, output_tokens=output_tokens+?
    WHERE run_id=? AND ended_at IS NULL`).run(measured ? 1 : 0, queueMs, inferenceMs ?? 0,
    measured ? inputTokens! : 0, measured ? outputTokens! : 0, id)
}

// Use identical units and sample selection for a single run and a user's
// aggregate. Only fully metered runs contribute to either side of a ratio.
const runs = `WITH runs AS (
    SELECT *, MAX(0,ended_at-started_at) AS ms,
      (calls > 0 AND metered_calls=calls AND input_tokens+output_tokens>0
        AND (reserved_steps IS NULL OR reserved_steps=calls)) AS measured
    FROM research_work WHERE ended_at IS NOT NULL
  )`

export function researchTotals(db: DatabaseSync): ResearchTotals[] {
  return db.prepare(`${runs} SELECT user_id AS userId, SUM(ms) AS elapsedMs, MAX(ended_at) AS lastAt,
    SUM(outcome='complete') AS completed, SUM(outcome='partial') AS partial,
    SUM(outcome='cancelled') AS cancelled, SUM(outcome='unavailable') AS unavailable,
    SUM(calls) AS calls, SUM(metered_calls) AS meteredCalls, SUM(queue_ms) AS queueMs,
    CASE WHEN COUNT(reserved_steps)=COUNT(*) THEN SUM(reserved_steps) END AS reservedSteps,
    NULLIF(SUM(inference_ms),0) AS inferenceMs,
    CASE WHEN SUM(metered_calls)>0 THEN SUM(input_tokens) END AS inputTokens,
    CASE WHEN SUM(metered_calls)>0 THEN SUM(output_tokens) END AS outputTokens,
    CASE WHEN SUM(metered_calls)>0 THEN SUM(input_tokens+output_tokens) END AS totalTokens,
    AVG(ms) FILTER (WHERE outcome='complete') / 60000.0 AS minutesPerCredit,
    SUM(ms) FILTER (WHERE measured) / 60000.0 /
      SUM(input_tokens+output_tokens) FILTER (WHERE measured) AS minutesPerToken,
    1000.0 * SUM(output_tokens) FILTER (WHERE measured AND inference_ms>0) /
      SUM(inference_ms) FILTER (WHERE measured AND inference_ms>0) AS tokensPerSecond
    FROM runs GROUP BY user_id ORDER BY lastAt DESC, user_id`).all() as unknown as ResearchTotals[]
}

// Terminal rows survive pruning. Page by completion time and stable ID so
// concurrent completions cannot shift records between pages. No payload join.
export function researchRuns(db: DatabaseSync, userId: string, before?: string): ResearchPage {
  const limit = 25
  const cursor = before === undefined ? '' : `AND (ended_at,run_id) < (
    SELECT ended_at,run_id FROM research_work WHERE user_id=? AND run_id=?
  )`
  const rows = db.prepare(`${runs} SELECT run_id AS id, started_at AS startedAt, ended_at AS endedAt,
    outcome, ms AS elapsedMs, reserved_steps AS reservedSteps, calls, metered_calls AS meteredCalls,
    queue_ms AS queueMs, NULLIF(inference_ms,0) AS inferenceMs,
    CASE WHEN metered_calls>0 THEN input_tokens END AS inputTokens,
    CASE WHEN metered_calls>0 THEN output_tokens END AS outputTokens,
    CASE WHEN metered_calls>0 THEN input_tokens+output_tokens END AS totalTokens,
    CASE WHEN measured THEN ms / 60000.0 / (input_tokens+output_tokens) END AS minutesPerToken,
    CASE WHEN measured THEN 1000.0 * output_tokens / inference_ms END AS tokensPerSecond
    FROM runs WHERE user_id=? ${cursor} ORDER BY ended_at DESC, run_id DESC LIMIT ?`)
    .all(userId, ...(before === undefined ? [] : [userId, before]), limit + 1) as unknown as ResearchRun[]
  return rows.length <= limit ? { items: rows } : { items: rows.slice(0, limit), next: rows[limit - 1]!.id }
}
