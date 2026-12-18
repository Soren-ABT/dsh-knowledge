import { ToolCallId, type GenerateOptions } from '@deepseek-ai/dsh-llm'
import { expect, it } from 'vitest'
import { chatRequest } from '../deploy/inference/pool.mjs'
import { modelDecisions } from '../src/tool-knowledge/research-tool.js'
import { ResearchOutputLimit, type ResearchTurn } from '../src/tool-knowledge/research.js'
import { ResearchContextLimit } from '../src/tool-knowledge/research-context.js'

const route = { provider: 'private-router', model: 'fixture' }
const signal = new AbortController().signal
const turn: ResearchTurn = { question: 'Which records apply?', plan: ['Locate records'], history: [], evidence: [], remaining: 3 }
const block = { type: 'tool-call', id: ToolCallId('first'), name: 'finish_research',
  arguments: JSON.stringify({ findings: [], gaps: ['Missing data'] }) } as const

async function capture(state: ResearchTurn) {
  let sent!: GenerateOptions
  const decide = modelDecisions({ async *stream(options) {
    sent = options
    yield { type: 'finish', reason: { kind: 'stop' } }
  } }, route)
  await decide(state, signal)
  const input = sent.messages[0]!.content[0]!
  if (input.type !== 'text') throw Error('Expected a single serialized planner turn')
  // Use the private adapter's wire format and the router's actual admission check.
  const request = chatRequest({
    model: route.model, max_tokens: sent.maxTokens,
    messages: [{ role: 'system', content: sent.system }, { role: 'user', content: input.text }],
    tools: sent.tools!.map(({ name, description, parameters }) => ({ type: 'function', function: { name, description, parameters } })),
  }, { 'x-inference-user': 'fixture' })
  return { tokens: request.input + request.output, body: JSON.parse(input.text) as ResearchTurn & { contextNotice?: string } }
}

it('preserves small turns byte for byte', async () => {
  expect((await capture(turn)).body).toEqual(turn)
})

it('fits long multilingual PDF searches and reads within the private worker profile', async () => {
  const evidence = Array.from({ length: 83 }, (_, i) => ({
    source: 'S' + (i + 1), title: 'Evidence “' + i + '”', index: i,
    text: i < 72 ? 'Text "\\n" 设备📄'.repeat(40) : 'Long printed condition. '.repeat(190),
  }))
  const state = { ...turn, question: '查证'.repeat(1000), history: Array(12).fill('Search “Annual report”'),
    matchedQuotes: [{ source: 'S1', position: 1, quote: '设备' }], evidence }
  const { tokens, body } = await capture(state)
  expect(tokens).toBeLessThanOrEqual(65_536)
  expect(body.question).toBe(state.question)
  expect(body.matchedQuotes).toEqual(state.matchedQuotes)
  expect(body.contextNotice).toMatch(/shortened.*read_source/i)
  expect(body.evidence.map(e => e.source)).toEqual(evidence.map(e => e.source))
  expect(body.evidence.at(-1)).toEqual(evidence.at(-1))
  // Unicode mode treats a valid surrogate pair as a single code point.
  expect(body.evidence.every(e => e.text && !/[\ud800-\udfff]/u.test(e.text))).toBe(true)
  expect(evidence[0]!.text).toContain('设备📄'.slice(-2))
})

it('reports an oversized question before dispatch without truncating the user request', async () => {
  let calls = 0
  const decide = modelDecisions({ async *stream() {
    calls++
    yield { type: 'finish', reason: { kind: 'stop' } }
  } }, route)
  await expect(decide({ ...turn, question: '📚'.repeat(17_000) }, signal)).rejects.toBeInstanceOf(ResearchContextLimit)
  expect(calls).toBe(0)
})

it('keeps both disjoint ranges when a read expands the start of an earlier source', async () => {
  const row = { title: 'Appendix', index: 42, source: 'S1', text: 'Opening. '.repeat(430) + 'Fine print.' }
  const evidence = Array.from({ length: 60 }, (_, i) => ({
    ...row, index: i, source: 'S' + (i + 2), text: 'Earlier evidence. '.repeat(90),
  }))
  const expanded = [row, { ...row, text: '…Closing paragraph.' }]
  const { tokens, body } = await capture({ ...turn, evidence: [...evidence, ...expanded] })
  expect(tokens).toBeLessThanOrEqual(65_536)
  expect(body.evidence.slice(-2)).toEqual(expanded)
})

it('keeps question terms near the end of a non-final search result when shortening', async () => {
  const matches = 'The lighthouse inspection is on Friday.'
  const evidence = Array.from({ length: 72 }, (_, i) => ({
    source: 'S' + (i + 1), title: 'Field notes', index: i,
    text: 'Other operations. '.repeat(58) + (i === 2 ? matches : ''),
  }))
  const { body, tokens } = await capture({ ...turn, question: 'When is the lighthouse inspection?', evidence })
  expect(tokens).toBeLessThanOrEqual(65_536)
  expect(body.evidence[2]?.text).toContain(matches)
})

it('rejects two calls that reuse the same block index', async () => {
  const decide = modelDecisions({ async *stream() {
    yield { type: 'block-end', index: 0, block }
    yield { type: 'block-end', index: 0, block: { ...block, id: ToolCallId('second') } }
    yield { type: 'finish', reason: { kind: 'tool-calls' } }
  } }, route)
  expect(await decide(turn, signal)).toBeUndefined()
})

it('rejects a complete-looking action followed by a truncation signal', async () => {
  const decide = modelDecisions({ async *stream() {
    yield { type: 'block-end', index: 0, block }
    yield { type: 'finish', reason: { kind: 'max-tokens' } }
  } }, route)
  await expect(decide(turn, signal)).rejects.toBeInstanceOf(ResearchOutputLimit)
})

it('stops collecting an oversized streamed action even when a shorter final block follows', async () => {
  let continued = false
  const decide = modelDecisions({ async *stream() {
    yield { type: 'tool-call-delta', index: 0, id: block.id, name: block.name, argumentsDelta: 'x'.repeat(48_000) }
    yield { type: 'tool-call-delta', index: 0, id: block.id, argumentsDelta: 'x' }
    continued = true
    yield { type: 'block-end', index: 0, block }
    yield { type: 'finish', reason: { kind: 'tool-calls' } }
  } }, route)
  expect(await decide(turn, signal)).toBeUndefined()
  expect(continued).toBe(false)
})
