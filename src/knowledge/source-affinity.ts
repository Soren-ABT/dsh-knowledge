import type { Neighborhood, Vertex } from './source-neighbors.js'
import { ratio } from './title-index.js'

type Ref = {
  key: string
  title: boolean
  proper: boolean
  idf: number
  near: number
  first: number
  count: number
}
function collect(node: Vertex, g: Neighborhood) {
  const out = new Map<string, Ref>()
  const n = node.body.length
  const distance = new Uint16Array(n)
  let d = 1000
  for (let i = n - 1; i >= 0; i--) {
    if (g.keys.has(node.body[i].key)) d = 0
    distance[i] = d++
  }
  d = 1000
  for (let i = 0; i < n; i++) {
    const t = node.body[i]
    if (g.keys.has(t.key)) d = 0
    const near = 1 / (1 + Math.min(distance[i], d++) / 4)
    if (!t.key || g.keys.has(t.key)) continue
    const prev = out.get(t.key)
    if (prev) {
      prev.near = Math.max(near, prev.near)
      prev.proper ||= t.proper
      prev.count++
    } else
      out.set(t.key, {
        key: t.key,
        title: node.titleKeys.has(t.key),
        proper: t.proper,
        idf: g.index.content.weight(t.key),
        near,
        first: i,
        count: 1,
      })
  }
  for (const t of node.title) {
    if (!t.key || g.keys.has(t.key) || out.has(t.key)) continue
    out.set(t.key, {
      key: t.key,
      title: true,
      proper: t.proper,
      idf: g.index.content.weight(t.key),
      near: 0,
      first: n + 1,
      count: 0,
    })
  }
  return out
}
const total = (refs: Map<string, Ref>) => {
  let s = 0
  for (const x of refs.values()) s += x.idf
  return s
}

/** An intermediate concept may have no page of its own. Project only
 * support for a missing query term through a *different* common concept. */
export function sourceAffinity(g: Neighborhood, rows: number[][]) {
  const { q, nodes, index, keys, bm, mass } = g
  const bank = index.content
  const refs = nodes.map((v) => collect(v, g))
  const totals = refs.map(total)
  const qw = [...keys].map((k) => ({ k, w: bank.weight(k) }))
  const maxQ = qw.reduce((s, p) => s + p.w, 0)
  const strongest = nodes
    .map((x, i) => i)
    .sort((a, b) => nodes[b].strength - nodes[a].strength)
    .slice(0, 14)
  const leaders = nodes.map((v, i) => {
    let name = 0,
      base = 0,
      lead = 0,
      rest = 0,
      extra = 0,
      qMass = 0
    for (const { k, w } of qw) {
      if (v.keys.has(k)) qMass += w
      if (v.titleKeys.has(k)) name += w
      if (v.bodyKeys.has(k)) base += w
      if (v.head.has(k)) lead += w
      if (v.keys.has(k) && !v.titleKeys.has(k)) rest += w
      if (v.keys.has(k) && !q.some((t) => t.key === k && t.proper)) extra += w
    }
    return { name, base, lead, rest, extra, qMass, raw: bm.get(v.doc.id) ?? 0 }
  })
  const anchor = nodes[strongest[0]]
  for (const [i, v] of nodes.entries()) {
    const a = leaders[i]
    const peak = new Array<number>(39).fill(0)
    let connections = 0,
      common = 0,
      missing = 0
    for (const j of strongest) {
      if (j === i) continue
      const b = leaders[j],
        src = nodes[j]
      let count = 0,
        proper = 0,
        rare = 0,
        title = 0,
        fromTitle = 0,
        toTitle = 0,
        near = 0,
        similar = 0,
        best = 0,
        caps = 0,
        first = 0,
        both = 0,
        totalName = 0,
        interaction = 0
      const reverse = refs[j].size < refs[i].size
      const small = refs[reverse ? j : i],
        big = refs[reverse ? i : j]
      for (const x of small.values()) {
        const y = big.get(x.key)
        if (!y) continue
        const self = reverse ? y : x,
          other = reverse ? x : y
        const w = x.idf
        count++
        similar += w
        best = Math.max(best, w)
        rare += Number(w > 4)
        if (self.title || other.title) title += w
        if (self.title) toTitle += w
        if (other.title) fromTitle += w
        if (self.proper && other.proper) {
          proper++
          caps = Math.max(caps, w)
          totalName += w
        }
        const quality =
          w * (0.7 + 0.5 * Number(self.proper && other.proper) + 0.4 * Number(self.title || other.title))
        near = Math.max(near, quality * (self.near + other.near))
        both = Math.max(both, quality * self.near * other.near)
        first = Math.max(first, quality / (1 + (other.first + self.first) / 16))
        interaction += quality * Math.log(2 + self.count * other.count)
      }
      if (!count) continue
      let newTerms = 0,
        newMass = 0,
        newNamed = 0,
        shared = 0
      for (const { k, w } of qw) {
        if (v.keys.has(k) && !src.keys.has(k)) {
          newTerms++
          newMass += w
          if (v.titleKeys.has(k)) newNamed += w
        }
        if (v.keys.has(k) && src.keys.has(k)) shared += w
      }
      const strength = src.strength
      const ab = b.qMass + newMass
      const freq = ratio(similar, Math.sqrt(totals[i] * totals[j]))
      const named = Number(!!src.mentioned)
      const values = [
        count,
        proper,
        rare,
        similar,
        best,
        caps,
        totalName,
        title,
        fromTitle,
        toTitle,
        near,
        both,
        first,
        interaction,
        freq,
        newTerms,
        newMass,
        newNamed,
        ab,
        ratio(ab, maxQ),
        best * newMass,
        near * newMass,
        proper * newMass,
        caps * newMass,
        similar * newMass,
        both * newMass,
        strength * caps,
        strength * best,
        strength * near,
        strength * both,
        strength * freq,
        strength * interaction,
        strength * caps * newMass,
        strength * near * newMass,
        strength * both * newMass,
        strength * similar * newMass,
        named * near,
        named * caps * newMass,
        b.raw * (caps + best) * newMass,
      ]
      for (let k = 0; k < values.length; k++) if (values[k] > peak[k]) peak[k] = values[k]
      connections += Number(caps >= 4)
      common += Number(shared > 0)
      missing += Number(newMass > 0 && caps > 0)
    }
    const missingAnchor = qw.reduce((s, t) => s + Number(!anchor.keys.has(t.k) && v.keys.has(t.k)) * t.w, 0)
    rows[i].push(
      a.name,
      a.base,
      a.lead,
      a.rest,
      a.extra,
      a.qMass,
      a.raw,
      ratio(a.raw, mass),
      ratio(a.qMass, maxQ),
      maxQ - a.qMass,
      missingAnchor,
      g.relation.get(v.doc.id) ?? 0,
      connections,
      common,
      missing,
      totals[i],
      ...peak,
    )
  }
}
