import { describe, expect, it } from 'vitest'
import { KnowledgeService } from '../src/knowledge/index.js'

describe('automatic chunk repair ceiling', () => {
  it('repairs small damaged sets and skips huge ones', () => {
    expect(KnowledgeService.shouldAutoRepairChunkless(0, 2000)).toBe(true)
    expect(KnowledgeService.shouldAutoRepairChunkless(2000, 2000)).toBe(true)
    expect(KnowledgeService.shouldAutoRepairChunkless(2001, 2000)).toBe(false)
  })

  it('treats a non-positive limit as unbounded', () => {
    expect(KnowledgeService.shouldAutoRepairChunkless(99999, 0)).toBe(true)
    expect(KnowledgeService.shouldAutoRepairChunkless(99999, -1)).toBe(true)
  })
})
