import type { ToolSchema } from '@deepseek-ai/dsh-llm'
import { snapSliceEnd } from '../knowledge/text-safety.js'
import { queryFocusRange } from './auto-retrieve-query.js'
import { cropAroundRange } from './render.js'
import type { ResearchTurn } from './research.js'

export const PLANNER_OUTPUT_TOKENS = 8192
export class ResearchContextLimit extends Error {}

// The private pool reserves one token per serialized UTF-8 byte plus a
// message allowance. Use the reference worker profile, including output.
// The planner test cross-checks this calculation with the router itself.
const PRIVATE_CONTEXT = 65_536
const PER_MESSAGE = 32

export function privatePlannerInput(turn: ResearchTurn, system: string, tools: ToolSchema[]) {
  const functions = tools.map(({ name, description, parameters }) =>
    ({ type: 'function', function: { name, description, parameters } }))
  const fits = (content: string) => {
    const messages = [{ role: 'system', content: system }, { role: 'user', content }]
    return Buffer.byteLength(JSON.stringify([messages, functions])) + PER_MESSAGE * messages.length +
      PLANNER_OUTPUT_TOKENS <= PRIVATE_CONTEXT
  }
  const full = JSON.stringify(turn)
  if (fits(full)) return full

  // The checkpoint keeps the full ranges. Preserve every handle, the user's
  // question, plan, correction hints and matched quotations on every turn.
  // Keep the latest read intact if possible so read_source can expand an
  // earlier preview. A preview is always a contiguous span, never a join.
  const contextNotice = 'Some passages, titles or history entries were shortened to fit. Use read_source with a focus to check missing text. Report any unresolved gaps.'
  const lastSource = turn.evidence.at(-1)?.source
  const focus = turn.evidence.map(row => queryFocusRange(row.text, turn.question))
  const longest = Math.max(0, ...turn.history.map(s => s.length),
    ...turn.evidence.map(e => Math.max(e.title.length, e.text.length)))
  for (const keepLast of [true, false]) {
    let low = 1
    let high = longest
    let best: string | undefined
    while (low <= high) {
      const limit = Math.floor((low + high) / 2)
      const preview = (s: string) => s.length <= limit ? s : s.slice(0, snapSliceEnd(s, limit)) + '…'
      const content = JSON.stringify({
        ...turn, contextNotice, history: turn.history.map(preview),
        // The newest handle can have multiple disjoint ranges, sorted by
        // page offset. A focused read may have expanded its first range.
        evidence: turn.evidence.map((row, i) => keepLast && row.source === lastSource
          ? row : { ...row, title: preview(row.title), text: cropAroundRange(row.text, focus[i], limit).text }),
      })
      if (fits(content)) {
        best = content
        low = limit + 1
      } else high = limit - 1
    }
    if (best) return best
  }
  throw new ResearchContextLimit('The question and research references exceed the planner context. Narrow the question to continue.')
}
