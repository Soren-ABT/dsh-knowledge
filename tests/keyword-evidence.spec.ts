import { describe, expect, it } from 'vitest'
import { asksForTime, nearbyEvidence } from '../src/knowledge/keyword-evidence.js'
import { cleanRetrieveQuery } from '../src/tool-knowledge/auto-retrieve-query.js'

describe('nearby keyword evidence', () => {
  const anchors = new Set(['magnolia'])
  const words = new Set(['magnolia', 'permit'])
  const score = (text: string, timing = true) => nearbyEvidence(text, anchors, words, timing)

  it('preserves timing intent when question words are cleaned out', () => {
    expect(asksForTime('When’s the earliest we could start?')).toBe(true)
    expect(asksForTime('Look up the Magnolia permit')).toBe(false)
    expect(score('Magnolia permit effective 2026-01-28.')).toBeGreaterThan(score('Magnolia permit issued.'))
    expect(score('MAGNOLIA opens four business days after the inspection.')).toBeGreaterThan(0)
    expect(score('Magnolia opens January 28, 2026.', false)).toBe(0)
  })

  it('counts only local evidence, tolerates OCR line breaks and respects whole words', () => {
    expect(score('Magnolias on exhibit January 28, 2026.')).toBe(0)
    expect(score('Magnolia. A different permit was issued January 28, 2026.')).toBe(0)
    expect(score('Magnolia\n\nPermit issued January 28, 2026.')).toBe(0)
    expect(score('Magnolia ' + 'unrelated '.repeat(24) + 'permit issued January 28, 2026.')).toBe(0)
    expect(score('Magnolia\npermit issued January 28, 2026.')).toBe(4)
    expect(nearbyEvidence('Érable site', new Set(['érable']), new Set(['érable', 'project']), false)).toBe(1)
  })

  it('distinguishes scheduled events and prerequisites from incidental dates and spans', () => {
    const incidental = score('Magnolia premiered at a festival January 28, 2026.')
    expect(score('Magnolia was approved January 28, 2026.')).toBeGreaterThan(incidental)
    expect(score('Magnolia starts seven days after transfer.')).toBeGreaterThan(incidental)
    expect(score('Magnolia celebrated 30 years of growth.')).toBe(0)
    expect(nearbyEvidence('Magnolia may open next week.', anchors, new Set(['magnolia', 'opening']), false)).toBe(1)
    expect(cleanRetrieveQuery('When they’re opening Magnolia')).toEqual(cleanRetrieveQuery('When they are opening Magnolia'))
    expect(cleanRetrieveQuery("When they're opening Magnolia RE")).toContain('re')
  })
})
