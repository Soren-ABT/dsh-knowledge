/** Small English word families for finding a requested relationship even
 * when the statement uses its inverse or a different part of speech.
 * These are scoring features only. All text still comes from the anchor. */
const groups = [
  'born birth birthplace birthday birthdate native',
  'die dies died dying dead death deaths killed passed deceased burial buried',
  'father mother parents parent son daughter sons daughters children child grandmother grandfather granddaughter grandson grandparents siblings sister brother family',
  'married spouse husband wife partner wedding marriage divorced',
  'education university college degree school attended graduated graduate studied student educated',
  'found founded founder founding established started formed created creation began launched',
  'author authors write wrote written writer novel book publication published publisher',
  'directors director directing directed filmmaker',
  'perform performed performer singer song recorded recording band album music',
  'played actor actress role cast starred stars starring',
  'headquartered location located situated city town village region district state country province lives lived residence based',
  'work works worked employed occupation job career business profession',
  'serve served member office position post appointment appointed elected',
  'lead led leader leadership chair president chief executive manager',
  'owner owns owned acquired bought purchased subsidiary ownership',
  'win won winner award awards awarded prize nominated',
  'price priced cost costs amount total value rate paid pay',
  'duration year years month months day days time hours minutes seconds date',
  'start first earliest before begin began beginning initial originally original',
  'end ends ended last latest after final closing since until',
  'name named names called known title titled',
  'cause caused due reason because result consequence led',
]
const vocabulary = new Map<string, number>()
for (const [i, group] of groups.entries()) {
  for (const t of group.split(' ')) vocabulary.set(t, (vocabulary.get(t) ?? 0) | (1 << i))
}

function family(text: string) {
  let mask = 0, first = 0, last = 0
  for (const w of text.toLowerCase().match(/[a-z]+/gu) ?? []) {
    const key = vocabulary.get(w)
    if (!key) continue
    if (!first) first = key
    last = key
    mask |= key
  }
  return { mask, first, last }
}

function count(mask: number) {
  let n = 0
  while (mask) { n++; mask &= mask - 1 }
  return n
}

export function languageFeatures(query: string) {
  const q = family(query)
  const intent = [
    /\b(?:when|date|year|time|earlier|later|older|younger|first|last)\b/iu,
    /\b(?:where|place|location|country|city|nationality)\b/iu,
    /\b(?:who|whose|whom)\b/iu, /\b(?:why|reason|cause)\b/iu,
    /\b(?:how many|how much|number|amount|total|price)\b/iu,
  ].map(test => Number(test.test(query)))
  return (text: string) => {
    const s = family(text)
    return [
      ...intent, count(q.mask), count(s.mask), count(q.mask & s.mask),
      Number(!!(q.first & s.mask)), Number(!!(q.last & s.mask)),
      Number(!!(q.first & s.first)), Number(!!(q.last & s.last)),
      (text.match(/\b\d{4}\b/gu) ?? []).length,
      Number(/\b\d{3,4}\s*[-–—]\s*\d{3,4}\b/u.test(text)),
      Number(/\b(?:January|February|March|April|May|June|July|August|September|October|November|December)\b/u.test(text)),
      Number(/\b(?:in|at|from|near|to|of) (?:the )?\p{Lu}/u.test(text)),
      Number(/^(?:He|She|His|Her|They|Their|It|Its)\b/u.test(text)),
      ...[0, 1, 2, 3, 4, 5, 10].map(i => Number(!!(s.mask & (1 << i)))),
    ]
  }
}
