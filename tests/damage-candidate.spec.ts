import { describe, expect, it } from 'vitest'
import { isDamageCandidate } from '../src/knowledge/index.js'
import type { KnowledgeDocument } from '../src/knowledge/types.js'

const base = {
  id: 'd1', baseId: 'b1', title: 'doc', sourceType: 'file', charCount: 10, chunkCount: 0,
  createdAt: 1, updatedAt: 1,
} as KnowledgeDocument

describe('damage candidate', () => {
  it('accepts interrupted work and legacy chunkless text', () => {
    expect(isDamageCandidate({ ...base, incomplete: true })).toBe(true)
    expect(isDamageCandidate({ ...base, incomplete: true, chunkCount: 1 })).toBe(true)
    expect(isDamageCandidate({ ...base, rawText: 'text' })).toBe(true)
  })
  it('rejects completed-empty, terminal failures, directories and indexed documents', () => {
    expect(isDamageCandidate({ ...base, incomplete: false })).toBe(false)
    expect(isDamageCandidate({ ...base, errorCode: 'parse_failed', rawText: 'text' })).toBe(false)
    expect(isDamageCandidate({ ...base, embeddingError: 'down', rawText: 'text' })).toBe(false)
    expect(isDamageCandidate({ ...base, sourceType: 'directory' })).toBe(false)
    expect(isDamageCandidate({ ...base, chunkCount: 2 })).toBe(false)
  })
})
