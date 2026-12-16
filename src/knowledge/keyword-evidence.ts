// Query cleanup may remove "when" before retrieval. Carry just this intent
// bit, never the user's unfiltered conversation, into the lexical reader.
export function asksForTime(query: string): boolean {
  return /\b(?:when|dates?|days?|deadline|duration|early|earliest|late|latest|soon|soonest|timeline|schedule|how long)\b/i.test(query)
}

// Contraction suffixes are not two-letter document codes. Strip them
// before either planner tokenizes the question, keeping separate IDs.
export function stripQuestionSuffixes(text: string) {
  return text.replace(/(\p{L})['’](?:s|re|ve|ll|d|m|t)\b/giu, '$1')
}

const calendar = /\b(?:\d{4}[-/.]\d{1,2}[-/.]\d{1,2}|\d{1,2}[-/.]\d{1,2}[-/.]\d{2,4}|(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\s+\d{1,2}(?:st|nd|rd|th)?(?:,?\s+\d{4})?)\b/i
const interval = /\b(?:\d+|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve)\s+(?:(?:business|working|calendar)\s+)?(?:hours?|days?|weeks?|months?|years?)\s+(?:after|before|from|following|prior to)\b/i

// A dated prerequisite gives better evidence for scheduling than an
// incidental date in a biography. Match only around the named subject.
const milestone = /\b(?:signed|issued|approved|scheduled|due|effective|takes? effect|expires?|starts?|opens?|begins?|completed|deadline|launch(?:ed)?)\b/i

/** Prefer a passage where the distinctive name and the other query terms
 * actually occur together. A date elsewhere on a long OCR page says little
 * about the entity. This is deliberately bounded to a short sentence span. */
export function nearbyEvidence(text: string, rare: ReadonlySet<string>, terms: ReadonlySet<string>, timing: boolean) {
  if (!rare.size || (!timing && terms.size < 2)) return 0
  const project = terms.has('project') || terms.has('projects')
  // Account for common inflections in the local window only. Never stem
  // the anchor itself or use these variants as new search terms.
  const variants = new Map<string, string>()
  for (const term of terms) {
    const root = /^(open|launch|start|end|sign|work|build|plan|ship|test)(?:s|ed|ing)$/.exec(term)?.[1]
    if (root && !terms.has(root)) variants.set(term, root)
  }
  let best = 0
  for (const sentence of text.toLowerCase().split(/[.!?。！？]+(?:\s+|$)|\n\s*\n/u)) {
    const matches = sentence.matchAll(/[\p{L}\p{M}\p{N}_]+/gu)
    for (const match of matches) {
      const anchor = match[0]
      if (!rare.has(anchor)) continue
      const nearby = sentence.slice(Math.max(0, match.index - 140), match.index + anchor.length + 140)
      const words = new Set(nearby.match(/[\p{L}\p{M}\p{N}_]+/gu))
      let neighbors = 0
      for (const term of terms) {
        const variant = variants.get(term)
        if (term !== anchor && (words.has(term) || (variant && words.has(variant)))) neighbors++
      }
      // Project records often refer to the named facility or milestone
      // without repeating the word "project" in every document.
      if (project && !words.has('project') && /\b(?:site|facility|contract|milestone|phase|construction|launch|commissioning)\b/.test(nearby)) neighbors++
      let schedule = 0
      if (timing) {
        if (interval.test(nearby)) schedule = 4
        else if (calendar.test(nearby)) schedule = milestone.test(nearby) ? 3 : 2
      }
      best = Math.max(best, Math.min(2, neighbors) + schedule)
      if (best === 6) return best
    }
  }
  return best
}
