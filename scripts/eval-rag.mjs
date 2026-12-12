#!/usr/bin/env node
/**
 * RAG-style evaluation for dsh-knowledge — retrieval quality against golden
 * answers, computed locally (no LLM needed):
 *
 * - Hit@k: how often the expected document surfaces in the top-K results
 *   (`expect` titles matched by substring, as in eval-retrieval.mjs).
 * - Context Recall (RAGAS-style approximation): the fraction of the golden
 *   answer's sentences covered by the retrieved context (normalized
 *   literal matches within individual passages). Higher = the retrieved
 *   chunks actually carry the answer's content.
 * - Context Precision (approximation): mean reciprocal rank of the expected
 *   documents among the hits — how early the relevant source appears.
 *
 * A full RAGAS suite (answer faithfulness, completeness via an LLM judge)
 * needs a chat model; this script stays dependency-free and focuses on the
 * retrieval half, which is what chunking/embedding/rerank changes affect.
 *
 * Usage:
 *   node scripts/eval-rag.mjs --file rag-set.json --base <baseId> --topK 5
 *
 * Eval set format (JSON):
 * {
 *   "topK": 5,
 *   "questions": [
 *     {
 *       "query": "什么是马尔可夫链的转移概率?",
 *       "groundTruth": "从状态 i 到状态 j 的概率记为 p_ij…",
 *       "expect": ["马尔科夫链模型.pdf"],
 *       "baseId": "<optional>"
 *     }
 *   ]
 * }
 */
import { existsSync } from 'node:fs'
import { evaluatedMode, evaluationArgs, readEvaluationSet, titleMetrics } from './eval-options.mjs'
import { resolve } from 'node:path'
import { isCliEntry } from './cli-entry.mjs'

import { search } from './eval-client.mjs'
import { contextRecall } from './evidence-recall.mjs'
export { contextRecall }

async function main() {
  const args = evaluationArgs()
  const input = args.file
  if (!input) throw new Error('Usage: node scripts/eval-rag.mjs --file rag-set.json [--base <baseId>]')
  const setPath = resolve(input)
  if (!existsSync(setPath)) {
    console.error(`eval set not found: ${setPath}\nUsage: node scripts/eval-rag.mjs --file rag-set.json --base <baseId>`)
    process.exit(1)
  }
  const { questions, topK: defaultTopK } = readEvaluationSet(setPath, args)
  const forceBase = args.base

  const rows = []
  for (const question of questions) {
    const baseId = forceBase ?? question.baseId
    const result = await search(question.query, baseId, defaultTopK)
    const hits = result.hits ?? []
    const { firstRank, hit, mrr } = titleMetrics(hits, question.expect)
    const recall = question.groundTruth !== undefined && question.groundTruth.trim() !== ''
      ? contextRecall(question.groundTruth, hits)
      : undefined
    rows.push({
      query: question.query.slice(0, 40),
      mode: evaluatedMode(result),
      hitAtK: Number(hit),
      mrr,
      firstRank,
      contextRecall: recall,
    })
  }

  const hitRate = rows.reduce((sum, row) => sum + row.hitAtK, 0) / rows.length
  const meanRecall = rows.filter(row => row.contextRecall !== undefined)
  const avgRecall = meanRecall.length > 0
    ? meanRecall.reduce((sum, row) => sum + row.contextRecall, 0) / meanRecall.length
    : undefined
  const mrr = rows.reduce((sum, row) => sum + row.mrr, 0) / rows.length

  console.log(`\nRAG evaluation — ${rows.length} question(s), topK ${defaultTopK}\n`)
  for (const row of rows) {
    console.log(
      `  ${row.hitAtK ? '✓' : '✗'} ${row.query}`
      + `  mode=${row.mode} rank=${row.firstRank || '—'}`
      + (row.contextRecall !== undefined ? `  contextRecall=${row.contextRecall.toFixed(2)}` : ''),
    )
  }
  console.log(`\n  Hit@k:        ${(hitRate * 100).toFixed(1)}%`)
  if (avgRecall !== undefined) console.log(`  Context Recall: ${(avgRecall * 100).toFixed(1)}% (sentence coverage)`)
  console.log(`  MRR (expect): ${mrr.toFixed(3)}`)
}

if (isCliEntry(import.meta)) main().catch(error => {
  console.error(error instanceof Error ? error.message : String(error))
  process.exit(1)
})
