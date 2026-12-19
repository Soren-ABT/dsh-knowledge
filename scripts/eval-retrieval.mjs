#!/usr/bin/env node
/**
 * Retrieval quality evaluator for dsh-knowledge.
 *
 * Runs a set of real questions against the running knowledge service and
 * reports how often the expected documents surface in the top-K results —
 * the numbers you can watch change as you tune chunking, embeddings, rerank
 * or search mode.
 *
 * Usage:
 *   node scripts/eval-retrieval.mjs                       # default eval set
 *   node scripts/eval-retrieval.mjs --file my-questions.json
 *   node scripts/eval-retrieval.mjs --base <baseId> --topK 10
 *
 * Eval set format (JSON):
 * {
 *   "topK": 5,
 *   "questions": [
 *     { "query": "报销流程是什么", "baseId": "<optional>", "expect": ["报销流程.docx"] }
 *   ]
 * }
 * `expect` entries are matched against hit document titles by substring.
 */
import { existsSync } from 'node:fs'
import { evaluatedMode, evaluationArgs, readEvaluationSet, titleMetrics } from './eval-options.mjs'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { request, search } from './eval-client.mjs'
// The private set lives OUTSIDE the published directory: `scripts/` ships in the
// npm package, so a real set kept there would be committed and published (the
// privacy regression the 0.2.12 changelog records). `eval/` is git-ignored.
const EVAL_SET_CANDIDATES = [
  new URL('../eval/eval-questions.json', import.meta.url),
  new URL('./eval-questions.json', import.meta.url),
].map(url => fileURLToPath(url))

const args = evaluationArgs(true)
const discovered = EVAL_SET_CANDIDATES.find(candidate => existsSync(candidate))
const setPath = resolve(args.file ?? discovered ?? EVAL_SET_CANDIDATES[0])
if (!existsSync(setPath)) {
  console.error(`eval set not found: ${setPath}\nCopy scripts/eval-questions.example.json to eval/eval-questions.json and fill in real questions (eval/ is git-ignored and never published).`)
  process.exit(1)
}
const { questions, topK: defaultTopK } = readEvaluationSet(setPath, args)
const forceBase = args.base
const forceMode = args.mode // auto | hybrid | vector | lexical — compare modes on the same set

const bases = await request('/bases')
console.log(`knowledge bases: ${bases.map(b => `${b.name} (${b.id.slice(0, 8)}, ${b.chunkCount} chunks)`).join(' | ')}\n`)

const rows = []
let hitSum = 0
let recallNumerator = 0
let recallDenominator = 0
let mrrSum = 0

for (const question of questions) {
  const result = await search(question.query, forceBase ?? question.baseId, defaultTopK, forceMode)
  const mode = evaluatedMode(result, forceMode)
  const expected = question.expect
  const { found, hit, mrr } = titleMetrics(result.hits, expected)
  const recall = found.length / expected.length
  const topTitles = result.hits.slice(0, 3).map(hit => hit.documentTitle)
  hitSum += hit ? 1 : 0
  recallNumerator += found.length
  recallDenominator += expected.length
  mrrSum += mrr
  rows.push({ query: question.query, mode, hit, recall, mrr, expected, found, topTitles })
}

console.log('── per question ────────────────────────────────────────────')
for (const row of rows) {
  const mark = row.hit ? '✓' : '✗'
  console.log(`${mark} "${row.query}"  mode=${row.mode} recall=${row.recall.toFixed(2)} mrr=${row.mrr.toFixed(2)}`)
  console.log(`    expect: ${row.expected.join(' | ')}`)
  if (row.found.length > 0) console.log(`    found:  ${row.found.join(' | ')}`)
  else console.log(`    top:    ${row.topTitles.join(' | ') || '(no hits)'}`)
}

const n = rows.length
console.log('── summary ────────────────────────────────────────────────')
console.log(`questions: ${n}${forceMode ? `  requested mode: ${forceMode}` : ''}${forceBase ? `  base: ${forceBase.slice(0, 8)}` : ''}`)
console.log(`Hit@${defaultTopK}   : ${(hitSum / n).toFixed(3)} (${hitSum}/${n} questions surfaced an expected doc)`)
console.log(`Recall@${defaultTopK}: ${(recallNumerator / recallDenominator).toFixed(3)}`)
console.log(`MRR@${defaultTopK}   : ${(mrrSum / n).toFixed(3)}`)
