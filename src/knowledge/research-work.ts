import type { DatabaseSync } from 'node:sqlite'
import type { ResearchCall } from './research-journal.js'

export interface ResearchTotals {
  userId: string
  elapsedMs: number
  lastAt: number
  completed: number
  partial: number
  cancelled: number
  unavailable: number
  calls: number
  meteredCalls: number
  queueMs: number
  inferenceMs: number | null
  inputTokens: number | null
  outputTokens: number | null
  minutesPerCredit: number | null
  minutesPerToken: number | null
  tokensPerSecond: number | null
}

// One row per accepted job. Triggers share the admission and completion
// transactions, including cleanup of abandoned jobs, without parsing evidence.
// Never infer historical durations from the last checkpoint or token lengths.
export function installResearchWork(db: DatabaseSync) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS research_work (
      run_id TEXT PRIMARY KEY NOT NULL, user_id TEXT NOT NULL,
      started_at INTEGER NOT NULL, ended_at INTEGER, outcome TEXT,
      calls INTEGER NOT NULL DEFAULT 0, metered_calls INTEGER NOT NULL DEFAULT 0,
      queue_ms INTEGER NOT NULL DEFAULT 0, inference_ms INTEGER NOT NULL DEFAULT 0,
      input_tokens INTEGER NOT NULL DEFAULT 0, output_tokens INTEGER NOT NULL DEFAULT 0
    );
    CREATE INDEX IF NOT EXISTS research_work_user ON research_work(user_id, ended_at);
    CREATE TRIGGER IF NOT EXISTS research_work_admitted AFTER INSERT ON research_job
    WHEN NEW.finished = 0 BEGIN
      INSERT INTO research_work(run_id,user_id,started_at) VALUES(NEW.id,NEW.owner,NEW.updated_at);
    END;
    CREATE TRIGGER IF NOT EXISTS research_work_pruned AFTER UPDATE OF payload ON research_job
    WHEN NEW.payload = '' AND OLD.finished = 0 BEGIN
      UPDATE research_work SET ended_at=OLD.updated_at, outcome='unavailable'
      WHERE run_id=OLD.id AND ended_at IS NULL;
    END;
  `)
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

export function researchTotals(db: DatabaseSync): ResearchTotals[] {
  // Ratios use paired samples. Untimed legacy credits and jobs with incomplete
  // token metering contribute to neither side of their respective averages.
  return db.prepare(`WITH runs AS (
    SELECT *, MAX(0,ended_at-started_at) AS ms,
      (calls > 0 AND metered_calls=calls AND input_tokens+output_tokens>0) AS measured
    FROM research_work WHERE ended_at IS NOT NULL
  ) SELECT user_id AS userId, SUM(ms) AS elapsedMs, MAX(ended_at) AS lastAt,
    SUM(outcome='complete') AS completed, SUM(outcome='partial') AS partial,
    SUM(outcome='cancelled') AS cancelled, SUM(outcome='unavailable') AS unavailable,
    SUM(calls) AS calls, SUM(metered_calls) AS meteredCalls, SUM(queue_ms) AS queueMs,
    NULLIF(SUM(inference_ms),0) AS inferenceMs,
    CASE WHEN SUM(metered_calls)>0 THEN SUM(input_tokens) END AS inputTokens,
    CASE WHEN SUM(metered_calls)>0 THEN SUM(output_tokens) END AS outputTokens,
    AVG(ms) FILTER (WHERE outcome='complete') / 60000.0 AS minutesPerCredit,
    SUM(ms) FILTER (WHERE measured) / 60000.0 /
      SUM(input_tokens+output_tokens) FILTER (WHERE measured) AS minutesPerToken,
    1000.0 * SUM(output_tokens) FILTER (WHERE measured) /
      SUM(inference_ms) FILTER (WHERE measured) AS tokensPerSecond
    FROM runs GROUP BY user_id ORDER BY lastAt DESC, user_id`).all() as unknown as ResearchTotals[]
}
