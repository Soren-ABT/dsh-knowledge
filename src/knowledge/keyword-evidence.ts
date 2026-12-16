// Query cleanup may remove "when" before retrieval. Carry just this intent
// bit, never the user's unfiltered conversation, into the lexical reader.
export function asksForTime(query: string): boolean {
  return /\b(?:when|dates?|days?|deadline|duration|early|earliest|late|latest|soon|soonest|timeline|schedule|how long)\b/i.test(query)
}

const calendar = /\b(?:\d{4}[-/.]\d{1,2}[-/.]\d{1,2}|\d{1,2}[-/.]\d{1,2}[-/.]\d{2,4}|(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\s+\d{1,2}(?:st|nd|rd|th)?(?:,?\s+\d{4})?)\b/i
const interval = /\b(?:\d+|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve)\s+(?:(?:business|working|calendar)\s+)?(?:hours?|days?|weeks?|months?|years?)\s+(?:after|before|from|following|prior|of)\b/i

/** Prefer a passage where the distinctive name and the other query terms
 * actually occur together. A date elsewhere on a long OCR page says little
 * about the entity. This is deliberately bounded to a short sentence span. */
export function nearbyEvidence(text: string, rare: ReadonlySet<string>, terms: ReadonlySet<string>, timing: boolean) {
  if (!rare.size || (!timing && terms.size < 2)) return 0
  const project = terms.has('project') || terms.has('projects')
  let best = 0
  for (const sentence of text.toLowerCase().split(/[.!?。！？]+(?:\s+|$)|\n\s*\n/u)) {
    const matches = sentence.matchAll(/[\p{L}\p{M}\p{N}_]+/gu)
    for (const match of matches) {
      const anchor = match[0]
      if (!rare.has(anchor)) continue
      const nearby = sentence.slice(Math.max(0, match.index - 140), match.index + anchor.length + 140)
      const words = new Set(nearby.match(/[\p{L}\p{M}\p{N}_]+/gu))
      let neighbors = 0
      for (const term of terms) if (term !== anchor && words.has(term)) neighbors++
      // Project records often refer to the named facility or milestone
      // without repeating the word "project" in every document.
      if (project && !words.has('project') && /\b(?:site|facility|contract|milestone|phase|construction|launch|commissioning)\b/.test(nearby)) neighbors++
      const dated = timing && (calendar.test(nearby) || interval.test(nearby))
      best = Math.max(best, Math.min(2, neighbors) + (dated ? 2 : 0))
      if (best === 4) return best
    }
  }
  return best
}
