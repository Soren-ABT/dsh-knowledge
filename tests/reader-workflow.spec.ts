import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { expect, it, onTestFinished, vi } from 'vitest'
import type { SessionUser } from '../src/knowledge/auth/session.js'
import { Config, KnowledgeService } from '../src/knowledge/index.js'
import { retrieveForTurn } from '../src/tool-knowledge/auto-retrieve.js'
import { render } from '../src/tool-knowledge/research-tool.js'
import { runResearch, type ResearchStep } from '../src/tool-knowledge/research.js'
import { isolatedHome } from './helpers/isolated-home.js'
import { fakeDomain } from './helpers/memory-kv-table.js'

const question = 'Hey, if the pottery workshop sells out, how much would we take in from tickets?'
const seating = 'The pottery workshop has 18 seats, including 2 for staff. Use the signed Wren rate card for tickets.'
const signed = 'Wren signed rate card. Each paying guest pays USD 24.'
const draft = 'Wren draft rate card (superseded). Each paying guest pays USD 19.'

async function workshop(id: string) {
  await isolatedHome()
  vi.stubEnv('DSH_KNOWLEDGE_SKIP_STARTUP_DOWNLOADS', '1')
  const ctx = new Context()
  ctx.provide('webServer', { register: () => () => {} })
  ctx.provide('storageDomain', { open: async () => fakeDomain() })
  const fiber = await ctx.plugin(KnowledgeService, {
    ...Config({} as Config), authMode: 'local', embeddingProvider: 'none', embeddingModel: '', rerankModel: '',
    chunkStorePath: join(process.env.DSH_HOME!, 'chunks.sqlite'),
  })
  onTestFinished(() => fiber.dispose())
  const service = ctx.get('knowledge') as KnowledgeService
  await service.whenReady()
  const studio = await service.createBase({ name: 'Studio' })
  const rates = await service.createBase({ name: 'Contracts', config: { ownerId: 'manager', shared: false } })
  const notice = await service.addTextDocument({ baseId: studio.id, title: 'Pottery workshop', content: seating })
  await service.addTextDocument({ baseId: studio.id, title: 'Old proposal', content: draft })
  const card = await service.addTextDocument({ baseId: rates.id, title: 'Signed rates', content: signed })
  await service.waitForIdle()

  const reader: SessionUser = { id, name: id, kind: 'local', groups: [], permissions: ['read'] }
  const agent = { id, inject: vi.fn() }
  const signal = new AbortController().signal
  const background = await retrieveForTurn(service, agent, question, signal, true, reader)
  expect(await background?.recheck?.()).toBe(true)
  const context = background!.message.content[0]!.text
  expect(context).toContain('pottery workshop has 18 seats')
  background!.commit()

  const timeline: ResearchStep[] = []
  const report = await runResearch(service, {
    reader, question, signal, agentId: agent.id, maxSteps: 3,
    progress: (_, step) => { if (step) timeline.push(step) },
  }, async turn => {
    if (!turn.plan.length) return { name: 'search_library', args: {
      query: turn.question, plan: ['Find the seating rule', 'Look up the signed rate card'],
    } }
    const rule = turn.evidence.find(row => row.text.includes('pottery workshop'))!
    if (turn.remaining === 2) return { name: 'search_library', args: { query: rule.text.match(/\w+ rate card/)?.[0] } }
    const price = turn.evidence.find(row => row.text.includes('signed rate card'))
    // A planner may mistakenly relabel the old proposal when it cannot find a signed rate.
    const old = turn.evidence.find(row => row.text.includes('draft rate card'))!
    const quote = price?.text ?? old.text.replace('draft rate card (superseded)', 'signed rate card')
    return { name: 'finish_research', args: { gaps: [], findings: [
      { source: rule.source, quote: rule.text, claim: 'Workshop capacity and staff reservations' },
      { source: price?.source ?? old.source, quote, claim: 'Current ticket price' },
    ] } }
  })
  const followUp = timeline.find(step => step.kind === 'search' && step.request === 'Wren rate card')
  expect(followUp?.passages.map(row => row.text)).toContain(draft)
  const writer = render({ ...report, timeline }, 'https://library.example')
  expect(writer).toContain(seating)
  expect(writer).not.toContain('USD 19')
  return { report, writer, timeline, context, notice, card }
}

it('carries a conversational sellout question through reader search to two verified inputs', async () => {
  const { report, writer, notice, card } = await workshop('manager')
  expect(report.status).toBe('complete')
  expect(report.findings.map(row => row.documentId)).toEqual([notice.id, card.id])
  expect(writer).toContain(signed)
})

it('keeps the available evidence and rejects a draft relabeled as a private signed rate', async () => {
  const { report, writer, timeline, context, notice } = await workshop('volunteer')
  expect(JSON.stringify({ context, timeline, writer })).not.toContain('USD 24')
  expect(report.status).toBe('partial')
  expect(report.findings.map(row => row.documentId)).toEqual([notice.id])
  expect(report.gaps.join(' ')).toContain('could not be verified')
})
