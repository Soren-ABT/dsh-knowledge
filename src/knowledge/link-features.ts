/** Symmetric document-pair features. No IDs, raw vocabulary, candidate
 * positions, corpus names or external knowledge enter the predictor. */
type Doc = { title: string; text: string }
type Bag = Set<string>
const ignored = new Set('a an and are as at be been by can did do does for from had has have he her his how i in is it its of on or that the their these they this to was were what when where which who whom whose why will with would'.split(' '))
const clean = (s: string) => s.replace(/\s*\([^()]*\)\s*$/u, '').trim()
const normalize = (s: string) => s.normalize('NFKC').replace(/[’']/gu, "'")
const tokens = (s: string) => normalize(s).match(/[\p{Script=Han}]|[\p{Script=Latin}\p{N}]+/gu) ?? []
const stem = (t: string) => t.length <= 4 ? t : t.replace(/(?:ies|ied)$/u,'y').replace(/(?:ing|ed|s)$/u, '')
const make = (s: string) => {
  const raw = tokens(s)
  const seq = raw.map(w => w.toLowerCase())
  const words = seq.map(stem)
  const names = raw.filter((t,i) => /[\p{Lu}\d]/u.test(t) && !ignored.has(seq[i])).map(w => w.toLowerCase())
  const pairs = seq.slice(1).map((b, i) => seq[i] + ' ' + b)
  return { s: ' ' + seq.join(' ') + ' ', ordered: words, words: new Set(words), names: new Set(names),
    keys: new Set(words.filter(w => w.length > 1 && !ignored.has(w))), pairs: new Set(pairs), seq }
}
type Parsed = ReturnType<typeof make>
function union(a: Bag, b: Bag) { return new Set([...a, ...b]) }
function overlap(a: Bag, b: Bag): number {
  if (a.size>b.size) return overlap(b,a)
  let n = 0
  for (const w of a) if (b.has(w)) n++
  return n
}
function ratio(n: number, d: number) { return n / Math.max(d, 1) }
function contains(a: Parsed, b: Parsed) {
  return Number(!!b.seq.length && a.s.includes(b.s))
}
function longest(a: Parsed, b: Parsed) {
  let max = 0
  for (let i = 0; i + max < b.seq.length; i++) {
    for (let n = max + 1; i + n <= b.seq.length; n++) {
      if (!a.s.includes(' ' + b.seq.slice(i, i + n).join(' ') + ' ')) break
      max = n
    }
  }
  return max
}
function links(a: Parsed, t: Parsed) {
  const n = overlap(t.keys, a.keys)
  return [contains(a, t), longest(a, t), n, ratio(n, t.keys.size),
    overlap(t.pairs, a.pairs), overlap(t.names, a.names), ratio(overlap(t.words, a.words), t.words.size)]
}

export function linkFeatures(query: string, documents: Doc[]) {
  const q = make(query.slice(0, 2000))
  function grams(keys: Bag) {
    const out = new Set<string>()
    for (const w of keys) if (w.length >= 4) {
      for (let i=0; i<=w.length-3; i++) out.add(w.slice(i,i+3))
    }
    return out
  }
  const q3 = grams(q.keys)
  const topic = make(query.split(/[,?;.!]/u).filter(Boolean).at(-1) ?? '')
  const norm = (s:string) => s.normalize('NFKD').toLowerCase().replace(/[^\p{L}\p{N}]/gu,'')
  const qnorm = norm(query)
  const docs = documents.map(d => {
    const title = d.title.slice(0,192)
    const label = clean(title)
    const text = d.text.slice(0,4096)
    const t = make(title)
    const alias = label === title ? t : make(label)
    const b = make(text)
    const all = union(t.keys, b.keys)
    const sentences = text.split(/(?:\.\s+|[?!。！？\r\n])+/u).filter(Boolean).slice(0,32).map(s=>s===text?b:make(s))
    const short = norm(label)
    const refs = sentences.map(s => ({s, hits:overlap(q.keys,s.keys), phrases:overlap(q.pairs,s.pairs)}))
    const b3 = grams(all), t3 = grams(alias.keys)
    const unseen = new Set([...t3].filter(w=>!q3.has(w)))
    return { t, alias, b, all, name: union(t.names,b.names), refs, b3, t3, unseen, short, full:norm(text) }
  })
  const freq = new Map<string, number>()
  for (const d of docs) for (const w of d.all) freq.set(w, (freq.get(w) ?? 0) + 1)
  const idf = (a: Bag, b: Bag) => {
    let sum = 0
    for (const w of a) if (b.has(w)) sum += 1 / (freq.get(w) ?? 1)
    return sum
  }
  // Cache each directed title match once. An indirect link can then be
  // detected without repeatedly scanning paragraphs for every pair.
  const mentions = docs.map(d=>docs.map(o=>contains(d.b,o.alias)))
  // The terms left over after removing an entity name describe the relation.
  // Count those terms close to a reference to the *other* document rather
  // than giving the edge credit for every word in a long paragraph.
  const context = docs.map((d, i) => {
    const residual = [...q.keys].filter(w => !d.alias.keys.has(w))
    const names = new Set([...q.names].filter(w => !d.alias.names.has(w)))
    const lead = d.refs[0]?.s ?? d.b
    const sources = docs.filter((_, j) => i !== j)
    const ambiguity = sources.filter(o => contains(o.alias,d.alias) || contains(d.alias,o.alias)).length
    const incoming = docs.filter((_,j)=>i!==j && mentions[j][i])
    const outgoing = docs.filter((_,j)=>i!==j && mentions[i][j])
    const titleTerms = [...d.alias.keys]
    const commonTitle = titleTerms.filter(w => sources.some(o => o.alias.keys.has(w))).length
    const nameMatch = overlap(q.names, d.name)
    const residualCount = residual.filter(w => d.b.keys.has(w)).length
    const keys = [...q.keys].filter(w => d.all.has(w))
    const standalone = keys.filter(w => freq.get(w) === 1)
    const leadHits = overlap(q.keys,lead.keys)
    const n = overlap(q.keys,d.alias.keys)
    const outside = [...q.keys].filter(w => !d.all.has(w))
    const first = d.b.ordered.slice(0,24)
    const firstCount = first.filter(w => q.keys.has(w)).length
    const leading = new Set(first)
    const onTopic = (o: typeof d) => overlap(q.keys,o.all)
    const otherTitle = Math.max(0,...sources.map(o=>overlap(q.keys,o.alias.keys)))
    const strength = [
      nameMatch, keys.length, idf(q.keys,d.all), overlap(q.pairs,d.b.pairs),
      n, overlap(q.names,d.alias.names), contains(q,d.alias) * d.alias.seq.length,
      residualCount, leadHits, firstCount, standalone.length,
    ]
    const sourceStats = [
      ambiguity, incoming.length, outgoing.length, commonTitle, titleTerms.length-commonTitle,
      ratio(commonTitle,titleTerms.length), residualCount, ratio(residualCount,residual.length),
      overlap(names,d.b.names), ratio(overlap(names,d.b.names),names.size),
      Math.max(0,...incoming.map(onTopic)), Math.max(0,...outgoing.map(onTopic)),
      Math.max(0,...incoming.map(o=>overlap(q.names,o.name))),
      Math.max(0,...outgoing.map(o=>overlap(q.names,o.name))),
      firstCount, n-otherTitle, standalone.length, ratio(standalone.length,q.keys.size),
      overlap(q.keys,leading), overlap(q.pairs,d.alias.pairs), overlap(q.names,lead.names),
      ratio(n,q.keys.size), ratio(overlap(q.names,d.alias.names),q.names.size),
    ]
    return {residual,keys,lead,outside,leading,sourceStats,strength,mentions:incoming.length}
  })
  const relative = context.map(c => {
    const stats: number[] = []
    for (const [k,x] of c.strength.entries()) {
      let max=x, higher=0
      for (const o of context) {
        const other = o.strength[k]
        if (other > x) higher++
        if (other > max) max=other
      }
      stats.push(x-max,higher)
    }
    return stats
  })
  const features = docs.map(({ t, b, alias, all, name }, i) => {
    return [...links(q, t), ...links(q, alias), contains(b, alias),
      Math.min(t.seq.length, 15), Math.min(b.seq.length, 512), context[i].mentions,
      longest(b,q), overlap(q.words,b.words), overlap(q.pairs,b.pairs),
      overlap(q.keys,b.keys), overlap(q.names,b.names), overlap(q.keys,all),
      overlap(q.names,name), idf(q.keys,all), idf(q.keys,t.keys),
      ratio(overlap(q.keys,all),q.keys.size), ratio(overlap(q.names,name),q.names.size),
      ratio(overlap(q.pairs,b.pairs),q.pairs.size)]
  })
  const evidence = docs.map(d => {
    const {refs,b,alias,b3,t3} = d
    const exact = refs.filter(r=>contains(r.s,alias))
    const most = (ref: typeof refs) => Math.max(0,...ref.map(r=>r.hits))
    const other = docs.filter(o=>o!==d)
    const asTopic = [...q.keys].filter(k=>!d.alias.keys.has(k))
    const outside = [...q3].filter(k=>!t3.has(k))
    const words = b.ordered
    return [most(refs), Math.max(0,...refs.map(r=>r.phrases)), most(exact), exact.length, refs.length,
      refs[0]?.hits??0, refs[0]?.phrases??0, refs.filter(r=>r.hits>=2).length,
      words.filter(w=>q.keys.has(w)).length, words.filter(w=>q.keys.has(w)&&!alias.keys.has(w)).length,
      asTopic.filter(k=>d.b.keys.has(k)).length, outside.filter(k=>b3.has(k)).length,
      overlap(q3,b3),overlap(q3,t3),ratio(overlap(q3,t3),t3.size),
      ratio(overlap(q3,b3),q3.size),overlap(topic.keys,b.keys),overlap(topic.keys,alias.keys),
      Number(!!d.short && qnorm.includes(d.short)), Number(!!d.short && d.full.includes(d.short)),
      other.filter(o=>o.short && d.full.includes(o.short)).length,
      other.filter(o=>o.short && o.full.includes(d.short) && !qnorm.includes(o.short)).length,
      other.filter(o=>o.short && o.full.includes(d.short) && qnorm.includes(o.short)).length,
      other.filter(o=>o.short && d.full.includes(o.short) && qnorm.includes(o.short)).length]
  })
  const common = [q.keys.size, q.names.size, q.words.size, Number(/\b(?:both|either|or|same|each|than|between|compare)\b/iu.test(query))]
  const edges: { i: number; j: number; x: number[] }[] = []
  for (const [i,a] of docs.entries()) for (let j=i+1; j<docs.length; j++) {
    const b = docs[j]
    const qa = overlap(q.keys, a.all), qb = overlap(q.keys,b.all)
    let total = 0, names = 0, both = 0, rare = 0
    for (const k of q.keys) {
      if (a.all.has(k) || b.all.has(k)) {
        total++
        rare += 1 / (freq.get(k) ?? 1)
        if (a.all.has(k) && b.all.has(k)) both++
      }
    }
    for (const k of q.names) if (a.name.has(k) || b.name.has(k)) names++
    const [small,large] = a.all.size <= b.all.size ? [a.all,b.all] : [b.all,a.all]
    const x = [...common, total, ratio(total,q.keys.size), q.keys.size-total, names,
      ratio(names,q.names.size), q.names.size-names, both, rare, total-Math.max(qa,qb),
      overlap(small,large)-both, idf(small,large), overlap(a.name,b.name), overlap(a.t.keys,b.t.keys),
      overlap(a.t.pairs,b.t.pairs), overlap(a.t.names,b.t.names), overlap(a.b.pairs,b.b.pairs)]
    function symmetric(u: number[], v: number[]) {
      for (let k = 0; k < u.length; k++) x.push(Math.min(u[k],v[k]),Math.max(u[k],v[k]))
    }
    symmetric(features[i],features[j])
    symmetric(evidence[i],evidence[j])
    let cover = 0, uncovered = 0
    for (const k of q3) {
      if (a.b3.has(k)||b.b3.has(k)) cover++
      if (!a.t3.has(k)&&!b.t3.has(k)&&!a.b3.has(k)&&!b.b3.has(k)) uncovered++
    }
    x.push(cover,uncovered,ratio(cover,q3.size),overlap(a.t3,b.t3))
    const direction = (left: typeof a, right: typeof a) => {
      const aToB = contains(left.b,right.alias)
      const joint = [...right.alias.keys].filter(k => left.b.keys.has(k) && !q.keys.has(k))
      const shared = [...right.alias.names].filter(k => left.b.names.has(k) && !q.names.has(k))
      return [...links(left.b,right.alias), contains(left.b,right.t), joint.length, shared.length,
        idf(left.all,right.t.keys), ratio(joint.length,right.alias.keys.size),
        contains(q,left.alias)*aToB, contains(q,left.alias)*joint.length, contains(q,left.alias)*shared.length,
        overlap(q.keys,left.t.keys)*aToB, overlap(q.keys,left.all)*aToB, overlap(q.names,left.t.names)*shared.length]
    }
    symmetric(direction(a,b),direction(b,a))
    const contextual = (left: number,right: number) => {
      const l = docs[left], r = docs[right]
      const refs = mentions[left][right] ? l.refs.filter(f=>contains(f.s,r.alias)) : []
      const qOther = context[left].outside
      const unseen = overlap(r.unseen,l.b3)
      const trigrams = overlap(r.t3,l.b3)
      const predicted = !!r.short && l.full.includes(r.short)
      return [Number(predicted),Number(predicted && qnorm.includes(l.short)),
        Number(contains(q,l.alias)&&!contains(q,r.alias)&&predicted),
        refs.length,Math.max(0,...refs.map(f=>f.hits)), Math.max(0,...refs.map(f=>f.phrases)),
        Number(!!refs.length && refs[0]===l.refs[0]),
        qOther.filter(k=>r.b.keys.has(k)).length*Number(predicted),
        trigrams,ratio(trigrams,r.t3.size),unseen,ratio(unseen,r.unseen.size),
        Number(predicted)*overlap(q.keys,r.all),Number(predicted)*overlap(q.keys,r.alias.keys)]
    }
    symmetric(contextual(i,j),contextual(j,i))
    symmetric(context[i].sourceStats,context[j].sourceStats)
    symmetric(relative[i],relative[j])
    const attribution = (l: number,r: number) => {
      const left = docs[l], right = docs[r]
      const f = context[l], h = context[r]
      const ref = mentions[l][r]
      const present = contains(q,left.alias)
      const other = f.outside.filter(w=>right.all.has(w))
      const hits = f.residual.filter(w=>right.b.keys.has(w))
      const residual = hits.filter(w=>!right.alias.keys.has(w))
      let nearby = 0, newTerms = 0, weight = 0, aliasWords = 0, early = 0
      for (const {s} of left.refs) {
        const aliases = overlap(s.keys,right.alias.keys)
        if (!aliases) continue
        const focus = f.residual.filter(w=>s.keys.has(w) && !right.alias.keys.has(w))
        const shared = focus.length
        const embedded = contains(s,right.alias)
        nearby = Math.max(nearby,shared*embedded)
        newTerms = Math.max(newTerms,focus.filter(w=>!right.all.has(w)).length * embedded)
        aliasWords = Math.max(aliasWords,shared*ratio(aliases,right.alias.keys.size))
        weight = Math.max(weight,embedded*focus.reduce((n,w)=>n+1/(freq.get(w)??1),0))
        if(s === f.lead) early = shared*embedded
      }
      const own = overlap(q.keys,left.alias.keys)
      let otherNames = 0
      for (const w of right.alias.names) if (!q.names.has(w) && left.b.names.has(w)) otherNames++
      const balance = Math.min(other.length, h.outside.filter(w=>left.all.has(w)).length)
      return [ref*other.length,ref*residual.length,ref*own,otherNames,otherNames*own,
        otherNames*other.length,ratio(other.length,f.outside.length),
        ratio(hits.length,f.residual.length),ratio(residual.length,f.residual.length),
        nearby,newTerms,weight,aliasWords,early,present*nearby,present*weight,
        ref*overlap(q.names,left.name),ref*overlap(q.names,right.name),
        ref*overlap(q.pairs,right.b.pairs),ref*overlap(q.pairs,left.b.pairs),
        ratio(overlap(left.b.names,right.alias.names),right.alias.names.size),
        overlap(f.leading,right.alias.keys),overlap(f.lead.names,right.alias.names),
        balance,ratio(own,left.alias.keys.size)*other.length]
    }
    symmetric(attribution(i,j),attribution(j,i))
    let run=0,covered=0,longestRun=0,adjacent=0,titles=0,titleRun=0,titleSpan=0
    for (const w of q.ordered) {
      if (!q.keys.has(w)) continue
      if (a.all.has(w) || b.all.has(w)) {
        covered++
        longestRun=Math.max(longestRun,++run)
      } else run=0
      if (a.alias.keys.has(w) || b.alias.keys.has(w)) {
        titles++
        titleSpan=Math.max(titleSpan,++titleRun)
      } else titleRun=0
    }
    for (const phrase of q.pairs) if (a.b.pairs.has(phrase) || b.b.pairs.has(phrase)) adjacent++
    const leading = overlap(context[i].leading,context[j].leading)
    let outsideNames=0, outsidePhrases=0, matchingTitles=0
    for (const w of a.name) if (b.name.has(w) && !q.names.has(w)) outsideNames++
    for (const w of a.b.pairs) if (b.b.pairs.has(w) && !q.pairs.has(w)) outsidePhrases++
    for (const w of q.names) if (a.alias.names.has(w) || b.alias.names.has(w)) matchingTitles++
    let indirect=0, joint=0, indirectHits=0, jointHits=0
    for (let k=0; k<docs.length; k++) {
      if (i===k || j===k) continue
      if (mentions[i][k] && mentions[j][k]) {
        indirect++
        indirectHits=Math.max(indirectHits,context[k].keys.length)
      }
      if (mentions[k][i] && mentions[k][j]) {
        joint++
        jointHits=Math.max(jointHits,context[k].keys.length)
      }
    }
    x.push(covered,longestRun,ratio(longestRun,covered),adjacent,ratio(adjacent,q.pairs.size),
      titles,titleSpan,leading,outsideNames,outsidePhrases,matchingTitles,ratio(matchingTitles,q.names.size),
      indirect,joint,indirectHits,jointHits)
    edges.push({i,j,x})
  }
  return edges
}
