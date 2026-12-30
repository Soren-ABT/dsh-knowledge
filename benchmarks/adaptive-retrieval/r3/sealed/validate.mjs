import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {readFileSync} from 'node:fs';
import {TextDecoder} from 'node:util';
import * as records from './records.mjs';

const {documents, questions} = records;
assert.deepEqual(Object.keys(records).sort(), ['documents', 'questions']);
const entries = Object.entries(documents);
const ids = new Set(), queries = new Set(), titles = new Set(), bodies = new Set();
const counts = {}, languages = {zh: 0, en: 0}, hops = {};
const sources = new Set(), evidence = new Set();
const hasHan = text => /\p{Script=Han}/u.test(text);
const category = /\b(?:semantic|multi|single|absent)\b/iu;
const checkText = x => {
  assert.equal(typeof x, 'string');
  assert(x.trim() && x === x.trim() && !x.includes('\uFFFD'));
};
const insert = (set, value) => {
  assert(!set.has(value), 'Duplicate value');
  set.add(value);
};

assert(entries.length >= 90);
for (const [key, doc] of entries) {
  assert(/^[a-z][a-z0-9]*$/.test(key));
  assert(Array.isArray(doc) && doc.length === 2);
  const [title, body] = doc;
  [key, title, body].forEach(s => {
    checkText(s);
    assert(!category.test(s), key);
  });
  insert(titles, title);
  insert(bodies, body);
  assert.equal(hasHan(body), hasHan(title), key);
  languages[hasHan(body) ? 'zh' : 'en']++;
}

assert(Array.isArray(questions) && questions.length >= 64);
for (const row of questions) {
  assert(Array.isArray(row) && row.length === 3);
  const [id, query, refs] = row;
  assert(/^(semantic|multi|single|absent)-(zh|en)-[0-9]{2}$/.test(id));
  const [kind, lang] = id.split('-');
  const label = kind + '-' + lang;
  counts[label] = (counts[label] ?? 0) + 1;
  insert(ids, id);
  insert(queries, query);
  checkText(query);
  assert.equal(hasHan(query), lang === 'zh', id);
  assert(Array.isArray(refs));
  assert(kind === 'multi' ? [2, 3].includes(refs.length) :
    refs.length === (kind === 'absent' ? 0 : 1), id);
  hops[refs.length] = (hops[refs.length] ?? 0) + 1;
  const keys = new Set();
  for (const pair of refs) {
    assert(Array.isArray(pair) && pair.length === 2, id);
    const [key, quote] = pair;
    insert(keys, key);
    insert(evidence, quote);
    sources.add(key);
    checkText(quote);
    assert(Object.hasOwn(documents, key), id);
    const body = documents[key][1];
    assert.equal(hasHan(body), lang === 'zh', id);
    assert.equal(hasHan(quote), lang === 'zh', id);
    assert(!quote.includes('\n') && [...quote].length <= (lang === 'zh' ? 25 : 80), id);
    assert.equal(body.split(quote).length, 2, id);
    for (const [other, [title, text]] of entries) {
      assert(!title.includes(quote), id);
      if (key !== other) assert(!text.includes(quote), id);
    }
    for (const [, question] of questions) assert(!question.includes(quote), id);
  }
}
for (const kind of ['semantic', 'multi', 'single', 'absent']) {
  const zh = counts[kind + '-zh'];
  assert(zh >= 8);
  assert.equal(zh, counts[kind + '-en']);
}

const sha256 = {};
for (const file of ['records.mjs', 'validate.mjs']) {
  const bytes = readFileSync(new URL(file, import.meta.url));
  new TextDecoder('utf-8', {fatal: true}).decode(bytes);
  sha256[file] = createHash('sha256').update(bytes).digest('hex');
}
console.log(JSON.stringify({
  documents: entries.length, languages, questions: questions.length, counts, hops,
  citedDocuments: sources.size, quotes: evidence.size, sha256
}, null, 2));
