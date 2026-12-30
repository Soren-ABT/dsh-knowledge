// Offline verification of archived aggregates and fixture digests.
// Does not import the cases, run models or overwrite archived results.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
const read = path => readFileSync(new URL(path,import.meta.url))
const json = path => JSON.parse(read(path))
const sha = bytes => createHash('sha256').update(bytes).digest('hex')
const digest = path => sha(read(path))
const manifests = json('checksums.json')
for (const [path, hash] of Object.entries(manifests)) assert.equal(digest(path),hash,path)
const before = json('r3/before.hashes.json')
assert.equal(before.digest,sha(JSON.stringify(before.hashes)))
let previous = before.digest
let displays=0
const budgets=[128,256,640]
const table=['# 两次独立出题的全部结果','',
 '每组共 64 题，含 48 道有答案题和 16 道无答案题。各预算列均按 128 / 256 / 640 token 排列。完整命中要求所有指定原文均在正确来源的显示块内，并且整个输出未超限。时间单位为毫秒。','']
for(const round of ['r3','r4']){
  const load = name=>json(round+'/'+name+'.json')
  const lock = load('lock')
  const source = load('frozen.hashes')
  assert.equal(source.digest,sha(JSON.stringify(source.hashes)))
  assert.equal(source.digest,lock.frozen)
  assert.equal(previous,lock.before)
  previous=lock.frozen
  for(const f of ['sealed/records.mjs','sealed/validate.mjs','freeze.cjs','blind.cjs','snapshot.cjs','hop/PROTOCOL.md']){
    assert.equal(digest(round+'/'+f),lock.files[f],f)
  }
  const reports=round==='r3'?['before','frozen']:['before','frozen','reader']
  const ref=load('before-blind')
  table.push('## '+round.toUpperCase()+' · '+ref.documents+' 篇文档，'+ref.chunks+' 个分块','',
    '|版本|配置|来源命中|全部文档 /48|首条相关 /48|正确拒答 /16|误拒 /48|聚焦 /64|阅读器 /64|均值|P50|P95|',
    '|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|')
  const details=[]
  for (const stage of reports) {
    const report=load(stage+'-blind')
    assert.equal(report.hash,lock.files['sealed/records.mjs'])
    for(const field of ['hash','documents','chunks','idDigest','uuidCalls','files','tokenizer','tokenizerConfig','repeats']) {
      assert.deepEqual(report[field],ref[field],field)
    }
    assert.equal(report.recount.mismatches,0)
    assert.equal(report.displays,Object.keys(report.arms).length*64*budgets.length)
    displays+=report.displays
    for (const [arm,{all:a,groups:g,language}] of Object.entries(report.arms)) {
      assert.equal(a.n,64)
      assert.equal(a.negatives,16)
      assert.equal(a.positives,48)
      assert.equal(a.samples,192)
      for(const group of Object.values(g)) assert.equal(group.n,16)
      for(const b of budgets){
        assert.equal(a[b].over,0)
        assert.ok(a[b].max<=b)
        assert.equal(a[b].complete,a[b].compliantComplete)
        for(const k of ['complete','visible','over','tokens']){
          for(const data of [g,language]) assert.equal(Object.values(data).reduce((n,v)=>n+v[b][k],0),a[b][k])
        }
      }
      const row=values=>'|'+values.join('|')+'|'
      table.push(row([stage,arm,a.retrieved+'/'+a.required,a.allDocs,a.first,a.withheld,a.falseRefusals,
        a.triggered,a.reader??0,a.meanMs,a.medianMs,a.p95Ms]))
      const triplet=(v,key='complete')=>budgets.map(b=>v[b][key]).join(' / ')
      details.push(row([stage,arm,triplet(a),triplet(g.semantic),triplet(g.multi),triplet(g.single),
        triplet(g.multi,'visible'),triplet(a,'renderMeanMs')]))
    }
  }
  table.push('','|版本|配置|全部完整 /48|改写 /16|多跳 /16|普通 /16|多跳所见原文 /'+ref.arms.linked.groups.multi.required+'|渲染均值|',
     '|---|---|---:|---:|---:|---:|---:|---:|',...details,'')
}
assert.equal(displays,4224)
table.push('before 为各轮基线，frozen 为当轮冻结版，reader 是 R4 的同题附加诊断。hybrid 为普通混合检索，linked 增加多跳，forced 在 linked 上强制语义改写，adaptive 仅打开自适应，chain 同时打开自适应和多跳，screened 再增加证据筛选。','')
if (process.argv.includes('--package')) {
  const lock=json('r4/lock.json')
  for(const [key,expected] of Object.entries(lock.files)) if (key.startsWith('frozen/')) {
    const relative=key.slice('frozen/'.length)
    assert.equal(digest('../../'+relative),expected,relative)
  }
}
const md=table.join('\n')
if(process.argv.includes('--table')) process.stdout.write(md)
else {
  assert.equal(md,read('results.md').toString().replaceAll('\r',''))
  console.log('Verified',Object.keys(manifests).length,'archived files and',displays,'displays. No benchmark was run.')
}
