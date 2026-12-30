// Post-freeze cost diagnostic on retired fixtures. No retrieval or ranking.
// Emit only aggregate token costs. Never use gold spans in a live selector.
import { createRequire } from 'node:module'
import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import assert from 'node:assert/strict'
const sha = v => createHash('sha256').update(v).digest('hex')
const require = createRequire(import.meta.url)
const { Tokenizer } = createRequire(require.resolve('@huggingface/transformers'))('@huggingface/tokenizers')
const load = name => readFile(new URL(name, import.meta.url))
const json = await readFile(join(process.argv[2], 'tokenizer.json'))
const config = await readFile(join(process.argv[2], 'tokenizer_config.json'))
const tokenizer = new Tokenizer({ ...JSON.parse(json), padding: null, truncation: null }, JSON.parse(config))
const count = text => tokenizer.encode(text, { add_special_tokens:false }).ids.length
const output = {}
for (const round of ['r3','r4']) {
  const report = JSON.parse(await load(round + '/frozen-blind.json'))
  const path = './' + round + '/sealed/records.mjs'
  assert.equal(report.hash,sha(await load(path)))
  assert.equal(report.tokenizer,sha(json))
  assert.equal(report.tokenizerConfig,sha(config))
  const {questions} = await import(path)
  const uuid = n => {
    const h = sha('adaptive-fixture-v1/' + n)
    return [h.slice(0,8),h.slice(8,12),'4'+h.slice(13,16),'a'+h.slice(17,20),h.slice(20,32)].join('-')
  }
  // A distribution of plausible UUID costs, without tying labels to synthetic
  // IDs or replaying an ingestion run. Each starting offset gets equal weight.
  const sources = Array.from({length:report.uuidCalls}, (_,i) => uuid(i+1))
  const entries = questions.map(q=>q[2]).filter(x=>x.length>1)
  const classes = Object.groupBy(entries,x=>x.length)
  output[round]={}
  for (const [size,list] of Object.entries(classes)) {
    const raw=[], cited=[]
    for (const labels of list) {
      raw.push(count(labels.map(([,q])=>q).join('\n')))
      for (let start=0;start<sources.length;start++) {
        cited.push(count(labels.map(([,q],j)=>
          (j+1)+' docId='+sources[(start+j)%sources.length]+' anchorIndex=0\n'+q
        ).join('\n')+'\nknowledge_get_document'))
      }
    }
    function stats(values) {
      values.sort((a,b)=>a-b)
      return {n:values.length, min:values[0], median:values[Math.floor(values.length/2)], max:values.at(-1),
        within128:values.filter(x=>x<=128).length, within256:values.filter(x=>x<=256).length}
    }
    output[round][size] = {raw:stats(raw),cited:stats(cited)}
  }
}
console.log(JSON.stringify(output,null,2))
