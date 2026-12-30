import { MAX_RESEARCH_EVENTS } from './research-limits.js'
import { z } from 'zod'

const id = z.string().min(1).max(160)
// clipRange budgets up to 1,200 tokens at four UTF-16 units per token.
const excerpt = z.string().max(4800)
const evidence = z.object({
  documentId: id,
  stamp: z.string().regex(/^[a-f0-9]{64}$/),
})

export const researchCheckpoint = z.object({
  step: z.number().int().min(0).max(16),
  plan: z.array(z.string().max(320)).max(5),
  steps: z.array(z.string().max(1200)).max(64),
  seen: z.array(z.string().max(500)).max(12),
  sources: z.array(evidence.extend({
    id: z.string().regex(/^S[1-9]\d?$/),
    chunkId: id,
    index: z.number().int().min(0).max(10_000_000),
    excerpt,
    ranges: z.array(z.object({ start: z.number().int().nonnegative(), end: z.number().int().positive() })).max(32),
  // Four batches can now cover all twelve six-hit searches. Eleven
  // further reads can add a neighbouring chunk before the final review.
  })).max(12 * 6 + (16 - 4 - 1)),
  feedback: z.string().max(1200).optional(),
  matchedQuotes: z.array(z.object({
    position: z.number().int().min(1).max(8),
    source: z.string().regex(/^S[1-9]\d?$/),
    quote: z.string().min(1).max(600),
  })).max(8).optional(),
  rejectedQuery: z.string().max(500).optional(),
  retrievalGap: z.boolean(),
  finishCorrections: z.number().int().min(0).max(2).optional(),
  invalidDecisions: z.number().int().min(0).max(16),
  retriedLimit: z.boolean(),
})
export type ResearchCheckpoint = z.infer<typeof researchCheckpoint>

const step = z.object({
  placement: z.literal('indexer').optional(),
  kind: z.enum(['plan', 'search', 'read', 'verify', 'review', 'retry']),
  request: z.string().max(2000),
  response: z.string().max(3000),
  passages: z.array(z.object({ title: z.string().max(160), text: excerpt, href: z.string().max(3000).optional() })).max(8),
})
export const researchProgress = z.object({ preview: z.string().max(3000), step: step.optional() })
export type ResearchProgress = z.infer<typeof researchProgress>

const report = z.object({
  elapsedMs: z.number().int().nonnegative().optional(),
  usageRecorded: z.boolean().optional(),
  status: z.enum(['complete', 'partial', 'unavailable']),
  answer: z.string().max(1200).optional(),
  plan: z.array(z.string().max(320)).max(5),
  steps: z.array(z.string().max(1200)).max(64),
  findings: z.array(z.object({
    claim: z.string().max(600), source: id, baseId: id, documentId: id, chunkId: id,
    quote: z.string().max(600), tableHeading: z.string().max(400).optional(), citation: z.string().max(6000),
  })).max(8),
  gaps: z.array(z.string().max(1200)).max(10),
  plannerGapCount: z.number().int().min(0).max(6).optional(),
})

export const researchJournalPayload = z.object({
  version: z.literal(1),
  bases: z.array(id).max(1000),
  checkpoint: researchCheckpoint.optional(),
  // Preserve old timelines. New timed updates are transient and never
  // increase the amount of evidence saved or replayed.
  events: z.array(researchProgress).max(MAX_RESEARCH_EVENTS),
  report: report.optional(),
})
export type ResearchJournalPayload = z.infer<typeof researchJournalPayload>
