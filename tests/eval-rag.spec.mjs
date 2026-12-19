import { execFileSync } from 'node:child_process'
import { copyFile, mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { recallFromText } from '../scripts/evidence-recall.mjs'
import { titleMetrics } from '../scripts/eval-options.mjs'
import { contextRecall } from '../scripts/eval-rag.mjs'

it('measures partial sentence coverage in English and Chinese and preserves decimals', () => {
  expect(contextRecall('Shipping costs 1.25 dollars. The other fee was waived.', [{ text: 'Shipping costs 1.25 dollars.' }])).toBe(0.5)
  expect(contextRecall('发货需要一天。配送需要两天。', [{ text: '配送需要两天。' }])).toBe(0.5)
})

it('uses the first matching hit regardless of title label order and scores misses as zero', () => {
  const hits = ['A.pdf', 'B.txt', 'C.pdf'].map(documentTitle => ({ documentTitle }))
  expect(titleMetrics(hits, ['C', 'B', 'D'])).toEqual({ found: ['C', 'B'], firstRank: 2, hit: true, mrr: 0.5 })
  expect(titleMetrics(hits, ['b'])).toEqual({ found: [], firstRank: 0, hit: false, mrr: 0 })
})

async function withEvalCheckout(check) {
  const root = await mkdtemp(join(tmpdir(), 'KB Notes 知识 '))
  try {
    const scripts = join(root, 'scripts')
    await mkdir(scripts)
    await mkdir(join(root, 'shared'))
    await copyFile(new URL('../shared/quantity-boundaries.mjs', import.meta.url), join(root, 'shared', 'quantity-boundaries.mjs'))
    await mkdir(join(root, 'eval'))
    const cli = join(scripts, 'eval-retrieval.mjs')
    for (const script of ['eval-retrieval', 'eval-rag', 'eval-options', 'evidence-recall', 'cli-entry']) {
      const name = script + '.mjs'
      await copyFile(new URL('../scripts/' + name, import.meta.url), join(scripts, name))
    }
    await writeFile(join(scripts, 'eval-client.mjs'), `
      export const request = async () => []
      export const search = async (query, baseId, topK, mode) => {
        if (query === 'must not run') throw new Error('search called before validation')
        console.log('sent', topK)
        const partial = baseId === 'mixed'
        const actual = partial ? mode : 'lexical'
        const lexical = { attempted: actual !== 'vector', succeeded: actual !== 'vector' }
        const vector = { attempted: partial, succeeded: partial, ...(partial && { errorCode: 'embedding_unavailable' }) }
        return { mode: actual, retrieval: { effectiveMode: actual, lexical, vector }, hits: [{ documentTitle: query }] }
      }
    `)
    await writeFile(join(root, 'eval', 'eval-questions.json'), JSON.stringify({
      questions: [{ query: 'example', expect: ['example'] }],
    }))
    const run = (...args) => execFileSync(process.execPath, args, { cwd: scripts, stdio: 'pipe', encoding: 'utf8' })
    await check({ root, scripts, cli, run })
  } finally {
    await rm(root, { recursive: true, force: true })
  }
}

it('discovers the private question set under a checkout with spaces and Unicode', async () => {
  await withEvalCheckout(({ cli, run }) => {
    expect(run(cli)).toContain('1/1 questions')
    expect(run(cli, '--mode', 'auto')).toContain('mode=lexical')
    expect(run(cli, '--mode', 'lexical')).toContain('mode=lexical')
    expect(() => run(cli, '--mode', 'vector')).toThrow('Requested vector retrieval but got lexical')
    expect(() => run(cli, '--mode', 'hybrid')).toThrow('Requested hybrid retrieval but got lexical')
    expect(() => run(cli, '--mode', '')).toThrow('mode must be')
    for (const mode of ['hybrid', 'vector']) {
      expect(() => run(cli, '--base', 'mixed', '--mode', mode)).toThrow('Incomplete vector retrieval')
    }
  })
})

it.each(['eval-retrieval', 'eval-rag'])('validates the complete question set and topK in %s', async name => {
  await withEvalCheckout(async ({ root, scripts, run }) => {
    const command = join(scripts, name + '.mjs')
    const file = join(root, 'questions.json')
    const write = topK => writeFile(file, JSON.stringify({ topK, questions: [{ query: 'example', expect: ['example'] }] }))
    const valid = { query: 'must not run', expect: ['title'] }
    await writeFile(file, JSON.stringify({ questions: [valid, { ...valid, query: 'x'.repeat(2001) }] }))
    expect(() => run(command, '--file', file)).toThrow('Question 2 query must not exceed 2000')
    for (const expectTitles of [undefined, [], [''], ['title', '  '], [42], 'title']) {
      await writeFile(file, JSON.stringify({ questions: [valid, { query: 'second', expect: expectTitles }] }))
      expect(() => run(command, '--file', file)).toThrow('Question 2 needs an expect array')
    }
    await writeFile(file, JSON.stringify({ questions: [{ ...valid, baseId: 'selected' }] }))
    expect(() => run(command, '--file', file, '--base', '')).toThrow('--base must be a nonblank library ID')
    await writeFile(file, JSON.stringify({ questions: [valid, { ...valid, baseId: '  ' }] }))
    expect(() => run(command, '--file', file)).toThrow('Question 2 has an invalid baseId')
    await write(1)
    expect(run(command, '--file', file)).toContain('sent 1')
    expect(run(command, '--file', file, '--topK', '50')).toContain('sent 50')
    expect(() => run(command, '--file', file, '--topK', '100')).toThrow('topK must be an integer')
    await write(0)
    expect(() => run(command, '--file', file)).toThrow('topK must be an integer')
  })
})

it('executes CLI entry points through a linked package directory', async () => {
  const root = await mkdtemp(join(tmpdir(), 'kb-cli-'))
  try {
    const linked = join(root, 'linked-package')
    await symlink(process.cwd(), linked, process.platform === 'win32' ? 'junction' : 'dir')
    const cli = join(linked, 'scripts', 'verify-build-policy.mjs')
    expect(execFileSync(process.execPath, [cli, '--self-test'], { encoding: 'utf8' })).toContain('self-test passed')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

it('keeps numeric punctuation, signs and passage boundaries when measuring recall', () => {
  expect(contextRecall('Keep X-Trace intact.', [{ text: 'Keep `X-Trace` intact.' }])).toBe(1)
  expect(contextRecall('Output is 5.', [{ text: 'Output is 5, measured today.' }])).toBe(1)
  expect(contextRecall('Output is 5.', [{ text: 'Output is 5,000.' }])).toBe(0)
  for (const [expected, actual] of [
    ['5 m', '5 mg'], ['5', '5e9'], ['5', '5 kg'], ['5 m', '5 m/s'], ['5 W', '5 W ± 2 W'],
  ]) {
    expect(contextRecall(`Output is ${expected}.`, [{ text: `Output is ${actual}.` }])).toBe(0)
  }
  for (const other of ['125', '-1.25', '1,25', '1.250']) {
    expect(contextRecall('Shipping costs 1.25 dollars.', [{ text: `Shipping costs ${other} dollars.` }])).toBe(0)
  }
  expect(contextRecall('Shipping costs 1.', [{ text: 'Shipping costs 1.25' }])).toBe(0)
  expect(contextRecall('Shipping costs 1.25 dollars.', [{ text: 'Shipping costs' }, { text: '1.25 dollars.' }])).toBe(0)
  expect(contextRecall('Shipping costs 1.25 dollars.', [{ text: 'Shipping costs', siblingContext: '1.25 dollars.' }])).toBe(0)
  expect(contextRecall('Shipping costs 1.25 dollars.', [{ siblingContext: 'Shipping costs 1.25 dollars.' }])).toBe(1)
})

it('does not turn two numeric rows into a single amount', () => {
  expect(recallFromText('42 123', '42\n123')).toBe(0)
  expect(recallFromText('42', '42\n123')).toBe(1)
  expect(recallFromText('123', '42\n123')).toBe(1)
  expect(recallFromText('42', '42 123')).toBe(0)
})

it('requires complete quantities in raw and rendered evidence', () => {
  for (const value of ['1/2', '1 / 2', '1⁄2', '1∕2', '1.2', '1e2', '1 × 10²', '1 ± 2', '−2', '$2', '≥ 2']) {
    const text = `Weight ${value} kg.`
    expect(contextRecall('2 kg.', [{ text }]), value).toBe(0)
    expect(recallFromText('2 kg.', text), value).toBe(0)
    expect(contextRecall(value + ' kg.', [{ text }]), value).toBe(1)
  }
  expect(contextRecall('2 kg.', [{ text: 'Weight 2 kg.' }])).toBe(1)
})

it('allows soft wrapping and numeric sentence starts without combining excerpts', () => {
  expect(contextRecall('1.25 dollars.', [{ text: 'Shipping. 1.25 dollars.' }])).toBe(1)
  expect(contextRecall('1.25 dollars.', [{ text: 'Shipping, 1.25 dollars.' }])).toBe(1)
  expect(contextRecall('1.25 dollars.', [{ text: 'Shipping 11.25 dollars.' }])).toBe(0)
  const answer = 'Shipping costs 1.25 dollars.'
  for (const wrap of ['\n', '\r\n']) {
    const text = 'Shipping costs 1.25' + wrap + 'dollars.'
    expect(contextRecall(answer, [{ text }])).toBe(1)
    expect(recallFromText(answer, text)).toBe(1)
    const separate = 'Shipping costs 1.25' + wrap + wrap + 'dollars.'
    expect(contextRecall(answer, [{ siblingContext: separate }])).toBe(0)
    expect(recallFromText(answer, separate)).toBe(0)
  }
})
