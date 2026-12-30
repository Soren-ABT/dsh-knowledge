import { strict as assert } from 'node:assert';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { documents, questions } from './records.mjs';

const values = Object.values(documents);
const unique = arr => new Set(arr).size === arr.length;
const language = s => /\p{Script=Han}/u.test(s) ? 'zh' : 'en';
const types = ['semantic', 'multi', 'single', 'absent'];
const buckets = Object.fromEntries(types.map(t => [t, {zh: 0, en: 0}]));
const hops = {zh: {2: 0, 3: 0}, en: {2: 0, 3: 0}};
const expected = new Set();
for (const t of types) for (const lang of ['zh','en']) {
  for (let n = 1; n <= 8; n++) expected.add(t + '-' + lang + '-0' + n);
}
assert.equal(values.length, 64);
assert.equal(questions.length, 64);
assert(unique(values.map(d => d[0])));
assert(unique(values.map(d => d[1])));
assert(unique(questions.map(q => q[1])));
const counts = {zh: 0, en: 0};
for (const [key, d] of Object.entries(documents)) {
  assert(/^r\d{3}$/.test(key));
  assert.equal(d.length,2);
  const [title, body] = d;
  const lang = language(title);
  assert.equal(language(body),lang);
  assert(body.split('\n\n').length >= 3);
  assert(!/[\uFFFD\u0000]/.test(title+body));
  assert((lang === 'en' ? body.split(/\s+/).length >= 75 : body.length >= 145), key);
  counts[lang]++;
}
assert.deepEqual(counts,{zh:32,en:32});
let quotes = 0;
for (const q of questions) {
  assert.equal(q.length,3);
  const [id, query, refs] = q;
  assert(expected.delete(id),id);
  const [type, lang] = id.split('-');
  assert.equal(language(query),lang,id);
  assert(query.endsWith(lang === 'zh' ? '？' : '?'),id);
  assert(Array.isArray(refs));
  assert(unique(refs.map(pair=>pair[0])),id);
  if (type === 'multi') {
    assert([2,3].includes(refs.length), id);
    hops[lang][refs.length]++;
  } else {
    assert.equal(refs.length,type === 'absent' ? 0 : 1,id);
  }
  buckets[type][lang]++;
  for (const [i,pair] of refs.entries()) {
    assert.equal(pair.length,2);
    const [key,quote] = pair;
    assert(Object.hasOwn(documents,key),id);
    const [title,body] = documents[key];
    assert.equal(language(title),lang,id);
    assert(typeof quote === 'string' && quote.trim() === quote && quote.length > 6,id);
    assert(lang === 'zh' ? quote.length <= 82 : quote.split(/\s+/).length <= 32,id);
    assert(body.includes(quote),id);
    let matches = 0;
    for (const d of values) for (const s of d) {
      for (let pos = s.indexOf(quote); pos !== -1; pos = s.indexOf(quote,pos+1)) matches++;
    }
    assert.equal(matches,1,id);
    if(i+1 < refs.length) {
      const nextTitle = documents[refs[i+1][0]][0];
      assert(quote.includes(nextTitle),id);
      assert(!query.includes(nextTitle),id);
    }
    quotes++;
  }
}
assert.equal(expected.size,0);
for (const t of types) assert.deepEqual(buckets[t],{zh:8,en:8});
for (const lang of ['zh','en']) assert.deepEqual(hops[lang],{2:4,3:4});
assert.equal(quotes,72);
const sha256 = {};
for (const f of ['records.mjs','validate.mjs']) {
  sha256[f] = createHash('sha256').update(readFileSync(new URL(f,import.meta.url))).digest('hex');
}
console.log(JSON.stringify({ok:true, documents:counts, total:questions.length,buckets,hops,quotes,sha256}));
