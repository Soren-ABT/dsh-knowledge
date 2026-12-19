import type { KnowledgeConfig } from './api.js'

type Edits = Partial<KnowledgeConfig>

/** A successful save acknowledges its snapshot only. An edit to a different
 * field must not keep an old override alive or resubmit a masked key. */
export function remainingEdits(current: Edits, submitted: Edits): Edits {
  const next = { ...current }
  for (const key of Object.keys(submitted) as (keyof KnowledgeConfig)[]) {
    if (Object.is(current[key], submitted[key])) delete next[key]
  }
  return next
}
