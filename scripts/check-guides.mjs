#!/usr/bin/env node
/** Check the routes, scripts, links and section targets referenced by the task guides. */
import assert from 'node:assert/strict'
import { readFile, stat } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { dirname, resolve } from 'node:path'
const root = fileURLToPath(new URL('../', import.meta.url))
const docs = ['architecture.md', 'search-guide.md', 'it-runbook.md']
function references(body) {
  return [...body.matchAll(/`(GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS) (\/knowledge\/[^`?\s#]+)/g)]
    .map(([, method, path]) => method + ' ' + path.replace(/\/(?:\{[\w-]+\}|:[\w-]+)(?=\/|$)/g, '/:param'))
}
const routes = new Set(references(await readFile(resolve(root, 'docs/FEATURES.md'), 'utf8')))
function anchors(body) {
  return new Set([...body.matchAll(/^#{1,6} (.+)$/gm)].map(m => m[1].toLowerCase().replace(/[^\p{L}\p{N}_ -]/gu, '').trim().replace(/ +/g, '-')))
}
let links = 0, api = 0
for (const doc of docs) {
  const path = resolve(root, 'docs', doc)
  const body = await readFile(path, 'utf8')
  for (const [, address] of body.matchAll(/\[[^\]]+\]\(([^) ]+)\)/g)) {
    if (/^(?:https?:|mailto:)/.test(address)) continue
    const [file, target] = address.split('#'), pointed = file ? resolve(dirname(path), file) : path
    assert((await stat(pointed)).isFile(), address)
    if (target) assert(anchors(await readFile(pointed, 'utf8')).has(target), address)
    links++
  }
  for (const reference of references(body)) {
    assert(routes.has(reference), 'Undocumented API ' + reference)
    api++
  }
}
console.log('Verified ' + links + ' local guide links and ' + api + ' API references')
