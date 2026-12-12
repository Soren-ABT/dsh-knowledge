import { execFileSync } from 'node:child_process'
import { copyFile, mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { recallFromText } from '../scripts/evidence-recall.mjs'
import { contextRecall } from '../scripts/eval-rag.mjs'

it('measures partial sentence coverage in English and Chinese and preserves decimals', () => {
  expect(contextRecall('Shipping costs 1.25 dollars. The other fee was waived.', [{ text: 'Shipping costs 1.25 dollars.' }])).toBe(0.5)
  expect(contextRecall('发货需要一天。配送需要两天。', [{ text: '配送需要两天。' }])).toBe(0.5)
})

it('discovers the private question set under a checkout with spaces and Unicode', async () => {
  const root = await mkdtemp(join(tmpdir(), 'KB Notes 知识 '))
  try {
    const scripts = join(root, 'scripts')
    await mkdir(scripts)
    await mkdir(join(root, 'eval'))
    const cli = join(scripts, 'eval-retrieval.mjs')
    await copyFile(new URL('../scripts/eval-retrieval.mjs', import.meta.url), cli)
    await writeFile(join(scripts, 'eval-client.mjs'), `
      export const request = async () => []
      export const search = async query => ({ hits: [{ documentTitle: query }] })
    `)
    await writeFile(join(root, 'eval', 'eval-questions.json'), JSON.stringify({
      questions: [{ query: 'example', expect: ['example'] }],
    }))
    expect(execFileSync(process.execPath, [cli], { cwd: scripts, encoding: 'utf8' })).toContain('1/1 questions')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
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
  for (const other of ['125', '-1.25', '1,25', '1.250']) {
    expect(contextRecall('Shipping costs 1.25 dollars.', [{ text: `Shipping costs ${other} dollars.` }])).toBe(0)
  }
  expect(contextRecall('Shipping costs 1.', [{ text: 'Shipping costs 1.25' }])).toBe(0)
  expect(contextRecall('Shipping costs 1.25 dollars.', [{ text: 'Shipping costs' }, { text: '1.25 dollars.' }])).toBe(0)
  expect(contextRecall('Shipping costs 1.25 dollars.', [{ text: 'Shipping costs', siblingContext: '1.25 dollars.' }])).toBe(0)
  expect(contextRecall('Shipping costs 1.25 dollars.', [{ siblingContext: 'Shipping costs 1.25 dollars.' }])).toBe(1)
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
