import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { documents, questions, titleRequired } from './records.mjs'

const fold = text => text.normalize('NFKC').replace(/\s+/gu, '').toLowerCase()
const language = text => /\p{Script=Han}/u.test(text) ? 'zh' : 'en'
const nonempty = value => typeof value === 'string' && !!value.trim()
const distinct = values => new Set(values.map(fold)).size === values.length
assert.equal(Object.getPrototypeOf(documents), Object.prototype)
assert.ok(Array.isArray(questions))
assert.deepEqual(titleRequired, [])
const entries = Object.entries(documents)
const titles = []
const bodies = new Map()
for (const [key, pair] of entries) {
  assert.match(key, /^[a-zA-Z0-9_-]+$/)
  assert.ok(Array.isArray(pair) && pair.length === 2 && pair.every(nonempty), key)
  titles.push(pair[0])
  bodies.set(key, fold(pair[1]))
}
assert.ok(distinct(titles) && distinct([...bodies.values()]), 'duplicate documents')
const counts = Object.fromEntries(
  ['semantic','multi','single','absent'].map(group => [group, { zh: 0, en: 0 }])
)
for (const row of questions) {
  assert.ok(Array.isArray(row) && row.length === 3)
  const [id, text, refs] = row
  assert.ok(nonempty(id) && nonempty(text) && Array.isArray(refs))
}
assert.ok(distinct(questions.map(q => q[0])) && distinct(questions.map(q => q[1])), 'duplicate question')
const excluded = [...titles, ...questions.map(q => q[1])].map(fold)
const sources = new Set()
let spans = 0
for (const [id, text, refs] of questions) {
  const group = id.split('-')[0]
  assert.match(id, /^(semantic|multi|single|absent)-[a-zA-Z0-9_-]+$/)
  const lang = language(text)
  counts[group][lang]++
  const keys = new Set()
  for (const ref of refs) {
    assert.ok(Array.isArray(ref) && ref.length === 2 && ref.every(nonempty), id)
    const [key, quote] = ref
    assert.ok(Object.hasOwn(documents, key), id)
    const [, body] = documents[key]
    assert.equal(language(body), lang, id)
    assert.ok(quote === quote.trim() && quote.length >= 5 && fold(quote).length >= 5, id)
    assert.ok(body.includes(quote), id + ' span missing in ' + key)
    const needle = fold(quote)
    assert.ok(!excluded.some(line => line.includes(needle)), id + ' label appears outside body')
    for (const [owner, content] of bodies) {
      if (owner === key) assert.equal(content.split(needle).length, 2, id + ' ambiguous span')
      else assert.ok(!content.includes(needle), id + ' span overlaps ' + owner)
    }
    keys.add(key)
    sources.add(key)
    spans++
  }
  if (group === 'absent') assert.equal(refs.length, 0, id)
  else if (group === 'multi') {
    assert.ok(keys.size >= 2, id)
    assert.ok([...keys].some(key => bodies.get(key).length >= (lang === 'zh' ? 480 : 1200)), id + ' needs a long source')
  } else assert.equal(keys.size, 1, id)
}
for (const {zh, en} of Object.values(counts)) {
  assert.equal(zh, en)
  assert.ok(zh >= 6)
}
assert.deepEqual(counts.semantic, counts.multi)
assert.deepEqual(counts.semantic, counts.single)
const sha256 = Object.fromEntries(['records.mjs','validate.mjs'].map(file =>
  [file, createHash('sha256').update(readFileSync(new URL(file, import.meta.url))).digest('hex')]
))
console.log(JSON.stringify({
  documents: entries.length, questions: questions.length, counts, spans, sources: sources.size,
  unlabelled: entries.length - sources.size, sha256
}, null, 2))
