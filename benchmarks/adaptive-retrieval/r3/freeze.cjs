const fs=require('node:fs'),{createHash}=require('node:crypto')
const hash=b=>createHash('sha256').update(b).digest('hex')
const file=f=>hash(fs.readFileSync(f))
const report={node:process.version,files:{}}
for(const stage of ['before','frozen']){
 const {digest,hashes}=require('./'+stage+'.hashes.json')
 if(hash(JSON.stringify(hashes))!==digest||Object.entries(hashes).some(([rel,h])=>file(stage+'/src/'+rel)!==h))throw Error('source drift')
 report[stage]=digest
 for(const lib of ['lib/knowledge/index.js','lib/tool-knowledge/index.js','lib/client.js'])report.files[stage+'/'+lib]=file(stage+'/'+lib)
}
if(report.frozen!==require('./candidate.hashes.json').digest)throw Error('source differs from preflight')
for(const f of ['sealed/records.mjs','sealed/validate.mjs','frozen/scripts/benchmark-adaptive.mjs',
  'frozen/scripts/benchmark-fixture.mjs','frozen/benchmarks/adaptive-retrieval/protocol.md',
  'frozen/benchmarks/adaptive-retrieval/examples.mjs','frozen/benchmarks/adaptive-retrieval/fit.py',
  'rank/public.mjs','rank/metrics.mjs','rank/public-data.mjs','before/scripts/benchmark-ranking.mjs','frozen/scripts/benchmark-ranking.mjs',
  'english/evaluate.mjs','english/engine.mjs','english/metrics.mjs','hop/PROTOCOL.md','hop/build.mjs','hop/run.mjs','hop/score.mjs',
  'snapshot.cjs','blind.cjs','freeze.cjs'])report.files[f]=file(f)
if(report.before!=='7c1ea34d6ed9b85c9a56eb22107a5f4dbf6cc7b1842019a240e0d4e21e99f5e4')throw Error('reference drift')
if(report.files['sealed/validate.mjs']!=='1f871bc6f6b746bb6360832285648318df3edf94468fdeb72990a60e9441129f')throw Error('seal drift')
if(report.files['sealed/records.mjs']!=='fceed8beeea64cb27379f6fc0eacd6b77d355f765539c969967ead79e34bd1e9')throw Error('fixture drift')
if(report.files['frozen/benchmarks/adaptive-retrieval/protocol.md']!=='a54ae47dfd2f5ca2157d7fba9f9e1dca3f67cd3e5a1d63eb0b7c69b1433ecf14')throw Error('protocol drift')
const bytes=JSON.stringify(report,null,2)
if(fs.existsSync('lock.json')){if(fs.readFileSync('lock.json','utf8')!==bytes)throw Error('changed inputs')}
else fs.writeFileSync('lock.json',bytes,{flag:'wx'})
console.log(report.before,report.frozen,hash(bytes))
