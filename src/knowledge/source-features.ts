import { overlap, ratio, type Term, type Mention } from './title-index.js'
import type { Neighborhood, Vertex } from './source-neighbors.js'
import { sourceAffinity } from './source-affinity.js'

function pairKeys(xs: Term[]) {
  const set = new Set<string>()
  for (let i = 1; i < xs.length; i++) {
    const a = xs[i - 1],
      b = xs[i]
    if (a.key || b.key) set.add((a.key || a.word) + ' ' + (b.key || b.word))
  }
  return set
}
function maxInto(target: number[], values: readonly number[]) {
  for (let i = 0; i < values.length; i++) if (values[i] > target[i]) target[i] = values[i]
}
function intersection(a: Set<string>, b: Set<string>) {
  return new Set([...a].filter((k) => b.has(k)))
}
const proximity = (distance: number) => 1 / (1 + Math.max(0, distance))
interface Link {
  from: number
  to: number
  mention: Mention
  affinity: number
}

/** Features contain numerical counts, relative positions and local agreement.
 * No term identity, document identifier or query label enters a tree. */
export function sourceFeatures(graph: Neighborhood) {
  const { nodes, q, keys, index } = graph
  if (!nodes.length) return []
  const names = new Set(q.filter((x) => x.key && x.proper).map((x) => x.key))
  const ordered = q.map((t) => t.key).filter(Boolean)
  const anchors = nodes.filter((x) => x.mentioned)
  const questionPairs = pairKeys(q)
  const coverage = new Map<string, number>()
  const titleDf = new Map<string, number>()
  for (const node of nodes)
    for (const key of keys) {
      if (node.keys.has(key)) coverage.set(key, (coverage.get(key) ?? 0) + 1)
      if (node.titleKeys.has(key)) titleDf.set(key, (titleDf.get(key) ?? 0) + 1)
    }
  const topical = new Map([...keys].map((k) => [k, Math.log((nodes.length + 1) / ((coverage.get(k) ?? 0) + 0.5))]))
  const sum = (words: Iterable<string>, weight: (k: string) => number) => {
    let s = 0
    for (const w of words) s += weight(w)
    return s
  }
  const rarity = (k: string) => topical.get(k) ?? 0
  const importance = (k: string) => index.weight(k)
  const questionMass = Math.max(1, sum(keys, rarity))
  const pointers = new Map(nodes.map((node, i) => [node.doc.id, i]))
  const incoming: Link[][] = nodes.map(() => []),
    outgoing: Link[][] = nodes.map(() => [])
  const local = nodes.map((node) => {
    const covered = intersection(keys, node.keys)
    const named = intersection(names, node.keys)
    const inTitle = intersection(keys, node.titleKeys)
    const topicality = sum(covered, rarity)
    const exact = node.mentioned
    const exactLength = exact ? exact.end - exact.start : 0
    const hits = covered.size
    const hitNames = named.size
    const titleHits = inTitle.size
    const leadHits = overlap(keys, node.head)
    const support = exactLength * 2 + titleHits + topicality / 2 + 3 / (node.primary + 1)
    return { covered, named, inTitle, topicality, exactLength, hits, hitNames, titleHits, leadHits, support }
  })
  const leaders = local.map((_, i) => i).sort((a, b) => local[b].support - local[a].support)
  const best = local[leaders[0]]
  const topScore = nodes[0].score
  for (const [from, node] of nodes.entries()) {
    for (const [id, mention] of node.edges) {
      const to = pointers.get(id)
      if (to === undefined) continue
      const { start, end, frequency } = mention
      const affinity =
        (1 + Math.log(1 + end - start) + Number(mention.exact) + Number(node.body[start].proper)) /
        Math.sqrt(frequency) /
        (1 + start / 24)
      const link = { from, to, mention, affinity }
      incoming[to].push(link)
      outgoing[from].push(link)
    }
  }
  const adjacent = nodes.map(
    (_, i) => new Set([...incoming[i].map((e) => e.from), ...outgoing[i].map((e) => e.to)]),
  )
  // Two passes over directed edges, discounting long and ambiguous links.
  const activation = local.map((x, i) => [x.support, x.exactLength, 1 / (1 + nodes[i].primary)])
  const propagate = (previous: number[][]) =>
    nodes.map((_, i) => {
      const messages = [0, 0, 0]
      for (const edge of incoming[i])
        maxInto(
          messages,
          previous[edge.from].map((v) => v * edge.affinity),
        )
      for (const edge of outgoing[i])
        maxInto(
          messages,
          previous[edge.to].map((v) => v * edge.affinity * 0.5),
        )
      return messages
    })
  const first = propagate(activation),
    second = propagate(first)
  const near = (node: Vertex, m: Mention) => {
    const { start, end } = m
    let prev = 0,
      next = 0,
      before = 0,
      after = 0,
      residual = 0,
      capital = 0
    for (let i = Math.max(0, start - 18); i < Math.min(end + 18, node.body.length); i++) {
      const t = node.body[i]
      if (i >= start && i < end) {
        capital += Number(t.proper)
        continue
      }
      if (!keys.has(t.key)) continue
      if (i < start) {
        prev = Math.max(prev, proximity(start - i - 1))
        before++
      } else {
        next = Math.max(next, proximity(i - end))
        after++
      }
      if (!node.titleKeys.has(t.key)) residual++
    }
    return [prev, next, before, after, residual, capital, ratio(capital, end - start)]
  }
  const edgeSize = 40
  const describe = (i: number, e: Link, inbound: boolean) => {
    const j = inbound ? e.from : e.to
    const other = nodes[j],
      self = nodes[i]
    const a = local[i],
      b = local[j]
    const shared = overlap(a.covered, b.covered)
    const collective = a.hits + b.hits - shared
    const bothNames = a.hitNames + b.hitNames - overlap(a.named, b.named)
    const delta = sum(a.covered, (k) => (b.covered.has(k) ? 0 : rarity(k)))
    const titleUnique = sum(a.inTitle, (k) => (b.covered.has(k) ? 0 : rarity(k)))
    const relation = near(nodes[e.from], e.mention)
    const location = 1 / (1 + e.mention.start)
    const outgoingStrength = 1 / (1 + outgoing[e.from].length)
    const features = [
      1 / (1 + other.primary),
      other.score,
      b.support,
      b.exactLength,
      b.hits,
      b.titleHits,
      b.hitNames,
      b.leadHits,
      b.topicality,
      e.affinity,
      location,
      e.mention.end - e.mention.start,
      Number(e.mention.exact),
      1 / e.mention.frequency,
      outgoingStrength,
      Number(self.edges.has(other.doc.id) && other.edges.has(self.doc.id)),
      shared,
      collective,
      ratio(collective, keys.size),
      bothNames,
      ratio(bothNames, names.size),
      a.hits - shared,
      b.hits - shared,
      delta,
      titleUnique,
      b.topicality + delta,
      b.support * (a.hits - shared),
      b.support * delta,
      b.support * location,
      b.support * e.affinity,
      b.support * relation[0],
      b.support * relation[1],
      b.support * relation[4],
      ...relation,
    ]
    return features
  }
  const summarize = (i: number, links: Link[], inbound: boolean) => {
    const peak = Array<number>(edgeSize).fill(0)
    let best = -1,
      secondBest = 0,
      anchored = 0,
      primary = 0,
      mass = 0,
      nearest = 0
    for (const link of links) {
      const j = inbound ? link.from : link.to
      const neighbor = local[j]
      const strength = neighbor.support
      if (strength > best) {
        secondBest = Math.max(0, best)
        best = strength
      } else secondBest = Math.max(secondBest, strength)
      anchored += Number(neighbor.exactLength > 0)
      primary += Number(nodes[j].primary < 5)
      mass += strength * link.affinity
      nearest = Math.max(nearest, (link.affinity * strength) / (1 + nodes[j].primary))
      maxInto(peak, describe(i, link, inbound))
    }
    return [links.length, best, secondBest, anchored, primary, mass, nearest, ...peak]
  }
  const rows = nodes.map((node, i) => {
    const { covered, inTitle, topicality, exactLength, hits, hitNames, titleHits, leadHits, support } = local[i]
    const title = index.titles.get(node.doc.id)
    const titleCount = title?.occurrences ?? 1
    const m = node.mentioned
    const titleMass = sum(inTitle, rarity)
    let longest = 0,
      run = 0,
      titleRun = 0,
      titleBest = 0,
      unambiguous = 0,
      sole = 0,
      firstHit = 0,
      leading = 0
    for (const key of ordered) {
      run = covered.has(key) ? run + 1 : 0
      titleRun = inTitle.has(key) ? titleRun + 1 : 0
      longest = Math.max(longest, run)
      titleBest = Math.max(titleBest, titleRun)
      if (inTitle.has(key) && titleDf.get(key) === 1) unambiguous++
      if (covered.has(key) && coverage.get(key) === 1) sole++
    }
    for (let j = 0; j < node.body.length; j++)
      if (keys.has(node.body[j].key)) {
        if (!firstHit) firstHit = 1 / (1 + j)
        leading += 1 / (1 + j)
      }
    const pairCount = (xs: Term[]) => overlap(questionPairs, pairKeys(xs))
    const inBody = overlap(keys, node.bodyKeys)
    const bodyPairs = pairCount(node.body),
      titlePairs = pairCount(node.title)
    const commonTitle = overlap(node.titleKeys, names)
    const leader = i === leaders[0] ? local[leaders[1] ?? leaders[0]] : best
    const outside = hits - overlap(covered, leader.covered)
    const beyond = sum(covered, (k) => (leader.covered.has(k) ? 0 : rarity(k)))
    const left = keys.size - hits
    const hard = anchors.length
    let bridgeCount = 0,
      anchorNeighbors = 0,
      topNeighbors = 0
    const coveredByNeighbors = new Set(covered)
    for (const j of adjacent[i]) {
      for (const key of local[j].covered) coveredByNeighbors.add(key)
      anchorNeighbors += Number(!!nodes[j].mentioned)
      topNeighbors += Number(nodes[j].primary < 5)
      if (nodes[j].mentioned)
        for (const k of adjacent[i]) {
          if (k !== j && !adjacent[j].has(k) && local[k].hits > 0) bridgeCount++
        }
    }
    return [
      q.length,
      keys.size,
      names.size,
      hard,
      node.primary,
      1 / (1 + node.primary),
      node.score,
      topScore - node.score,
      ratio(node.score, topScore),
      node.expansion,
      node.edges.size,
      node.title.length,
      node.body.length,
      node.titleKeys.size,
      node.bodyKeys.size,
      titleCount,
      exactLength,
      Number(!!m?.exact),
      m ? 1 / m.frequency : 0,
      m ? m.start : -1,
      m ? q.length - m.end : -1,
      hits,
      leadHits,
      titleHits,
      inBody,
      hitNames,
      commonTitle,
      longest,
      titleBest,
      unambiguous,
      sole,
      ratio(hits, keys.size),
      ratio(titleHits, node.titleKeys.size),
      ratio(hitNames, names.size),
      ratio(commonTitle, names.size),
      ratio(commonTitle, node.titleKeys.size),
      ratio(titleHits, keys.size),
      ratio(leadHits, hits),
      ratio(leadHits, keys.size),
      ratio(inBody, keys.size),
      sum(covered, importance),
      sum(inTitle, importance),
      titleMass,
      topicality,
      topicality - titleMass,
      ratio(topicality, questionMass),
      sum(covered, (w) => 1 / (coverage.get(w) ?? 1)),
      support,
      best.support - support,
      support - leader.support,
      outside,
      beyond,
      left,
      firstHit,
      leading,
      bodyPairs,
      titlePairs,
      ratio(bodyPairs, questionPairs.size),
      ratio(titlePairs, questionPairs.size),
      adjacent[i].size,
      anchorNeighbors,
      topNeighbors,
      bridgeCount,
      coveredByNeighbors.size,
      ratio(coveredByNeighbors.size, keys.size),
      coveredByNeighbors.size - hits,
      ...first[i],
      ...second[i],
      ...summarize(i, incoming[i], true),
      ...summarize(i, outgoing[i], false),
    ]
  })
  // Relative contrast is useful when no candidate is a strong absolute match.
  const attach = (f: (i: number) => number) => {
    const values = nodes.map((_, i) => f(i))
    const order = values.map((_, i) => i).sort((a, b) => values[b] - values[a])
    let rank = 0
    for (const [j, i] of order.entries()) {
      if (j > 0 && values[i] !== values[order[j - 1]]) rank = j
      rows[i].push(rank, values[order[0]] - values[i])
    }
  }
  attach((i) => local[i].support)
  attach((i) => local[i].topicality)
  attach((i) => local[i].hits)
  attach((i) => local[i].exactLength)
  attach((i) => first[i][0])
  attach((i) => second[i][0])
  sourceAffinity(graph, rows)
  for (const k of [178, 183, 184, 194 + 30, 194 + 32, 194 + 33, 194 + 38]) attach((i) => rows[i][k])
  return rows
}
