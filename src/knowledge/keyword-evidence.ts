// Keep question filler out of both lexical ranking and Recall Test previews.
export const QUESTION_WORDS: ReadonlySet<string> = new Set(('about also and are can could did does earliest find for from have hey how just latest like please soonest '
  + 'search should tell that the their them they this what when where which who will with would you your').split(' '))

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

const eventWord = /^(?:announced|approved|decided|filed|issued|published|signed|effective)$/

/** Repeated running headers in a long PDF often make every query term
 * common. Prefer a date attached to the requested event on a page that
 * also mentions the subject. An unrelated date on the page is insufficient. */
export function datedEventMatcher(terms: ReadonlySet<string>, timing: boolean = false) {
  const events = [...terms].filter(term => eventWord.test(term))
  if ((!events.length && !timing) || !terms.size) return
  const pattern = events.length ? new RegExp('\\b(?:' + events.join('|') + ')\\b', 'g') : undefined
  return (text: string) => {
    const lower = text.toLowerCase()
    // The subject may be immediately followed by the date, without a
    // verb in between. Preserve the actual lexical connection to the date.
    if (timing) {
      for (const match of lower.matchAll(/\b([a-z]{3,})\s+on\s+/g)) {
        if (!terms.has(match[1]) || eventWord.test(match[1])) continue
        const start = match.index + match[0].length
        if (calendar.exec(lower.slice(start, start + 32))?.index === 0) return true
      }
    }
    if (!pattern) return false
    for (const match of lower.matchAll(pattern)) {
      const following = lower.slice(match.index + match[0].length, match.index + match[0].length + 48)
      const date = calendar.exec(following)
      if (!date || !/^[,:\s-]*(?:(?:on|as of)\s+)?$/.test(following.slice(0, date.index))) continue
      const nearby = lower.slice(Math.max(0, match.index - 400), match.index + 200)
      if (nearby.match(/[\p{L}\p{M}\p{N}_]+/gu)?.some(word => terms.has(word) && !eventWord.test(word))) return true
    }
    return false
  }
}

/** A shared first name or an incidental verb can outweigh a complete
 * organization or personal name. Reward adjacent name parts, allowing
 * a single middle name or initial, without making a name mandatory. */
export function namedSubjectMatcher(query: string, terms: ReadonlySet<string>) {
  const pairs = new Map<string, string>()
  for (const match of query.matchAll(/\b([A-Z][a-z]{2,})\s+(?=([A-Z][a-z]{2,})\b)/g)) {
    const first = match[1].toLowerCase()
    const second = match[2].toLowerCase()
    if (terms.has(first) && terms.has(second)) pairs.set(first, second)
  }
  if (!pairs.size) return
  return (text: string) => {
    const words = text.match(/[\p{L}\p{M}\p{N}_]+/gu) ?? []
    return words.some((word, i) => {
      const next = pairs.get(word.toLowerCase())
      return next !== undefined && (words[i + 1]?.toLowerCase() === next ||
        (/^\p{Lu}\p{L}*$/u.test(words[i + 1] ?? '') && words[i + 2]?.toLowerCase() === next))
    })
  }
}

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
