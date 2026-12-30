import { describe, expect, it } from 'vitest'
import { anchors } from '../src/knowledge/graph-anchors.js'
import model from '../src/knowledge/graph-model.json' with { type: 'json' }

function page(id: string, raw: number, term?: number[]) {
  return { id, raw, reading: { bridge: 0, final: 0, relevance: 0, span: term && { term, margin: 2, offset: 1 } } }
}
const docs: Record<string, number[]> = {
  a: [2120, 1012, 3130, 3130, 4140, 5150],
  b: [4140, 5150, 1012, 6160, 2120],
  c: [7170, 1012, 3130, 3130, 4140, 8180],
  d: [1012, 1012],
}
const pages = [page('a', 9, [4140, 5150]), page('b', 7, [2120]), page('c', 1), page('d', -1)]
const get = (id: string) => Uint16Array.from(docs[id])

describe('evidence shared between contextual search results', () => {
  it('aligns the feature layout with the packaged ranking model', () => {
    const rows = anchors(pages, [2120, 6160, 6160], get)
    expect(rows.every((row) => row.length === 78 && row.every(Number.isFinite))).toBe(true)
    const columns = new Set(model.flatMap((tree) => tree.filter((_, j) => j % 3 === 0)))
    const count = 218 + rows[0].length
    expect(Math.max(...columns)).toBeLessThan(count)
    expect([...columns].some((k) => k >= 218)).toBe(true)
    for (const tree of model) {
      for (let j = 0; j < tree.length; j += 3) {
        if (tree[j] === -1) continue
        const right = tree[j + 2]
        if (!(tree[j] >= 0 && right > j + 3 && right < tree.length && right % 3 === 0))
          throw new Error('Invalid split')
      }
    }
  })
  it('recognizes both directions of a link and excludes the candidate itself', () => {
    const [a, b, c, d] = anchors(pages, [2120, 6160, 6160], get)
    expect(a[0]).toBe(2)
    expect(a[24]).toBe(0)
    expect(b[24]).toBeCloseTo(Math.log(5))
    expect(b[18]).toBe(1)
    expect(b[20]).toBeCloseTo(Math.log(5))
    expect(a[24 + 2 * 20]).toBe(1)
    expect(a[24 + 2 * 21]).toBe(1)
    expect(b[24 + 2 * 14]).toBe(1)
    expect(b[24 + 2 * 15]).toBe(1)
    expect(c[24 + 2 * 14]).toBe(0)
    expect(d[24 + 2 * 8]).toBe(0)
    expect(a[24 + 2 * 26]).toBe(0)
  })
  it('scores the best contiguous match past an earlier partial occurrence', () => {
    const [a, b] = anchors(pages, [3130, 4140, 5150], get)
    expect(a[14]).toBe(3)
    expect(b[16]).toBe(2)
    expect(b[13]).toBe(1)
    expect(a[12]).toBe(1)
  })
  it('handles missing separators, control-only queries, empty lists and equal scores', () => {
    expect(anchors([], [], get)).toEqual([])
    const [only] = anchors([page('x', 0)], [101, 102], () => [7170])
    expect(only[0]).toBe(0)
    expect(only[2]).toBe(0)
    expect(only.slice(24)).toEqual(Array(54).fill(0))
    const tied = pages.map((x) => ({ ...x, raw: 0 }))
    const query = [2120, 6160]
    const first = anchors(tied, query, get)
    expect(first).toEqual(anchors(tied, query, (id) => docs[id]))
    expect(first.every((row) => row.every(Number.isFinite))).toBe(true)
    expect(query).toEqual([2120, 6160])
    expect(tied.map((x) => x.id)).toEqual(['a', 'b', 'c', 'd'])
  })
})
