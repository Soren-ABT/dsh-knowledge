const fs=require('node:fs'),{createHash}=require('node:crypto')
const hash=b=>createHash('sha256').update(b).digest('hex')
const file=f=>hash(fs.readFileSync(f))
const report={node:process.version,files:{}}
for(const stage of ['before','frozen']){
 const dir=stage==='before'?'../semantic-r3/frozen':'frozen'
 const {digest,hashes}=require('./'+dir+'.hashes.json')
 if(hash(JSON.stringify(hashes))!==digest||Object.entries(hashes).some(([rel,h])=>file(dir+'/src/'+rel)!==h))throw Error('source drift')
 report[stage]=digest
 for(const lib of ['lib/knowledge/index.js','lib/tool-knowledge/index.js','lib/client.js'])report.files[stage+'/'+lib]=file(dir+'/'+lib)
}
if(report.frozen!==require('./review.hashes.json').digest)throw Error('source differs from preflight')
for(const f of ['sealed/records.mjs','sealed/validate.mjs','frozen/scripts/benchmark-adaptive.mjs',
  'frozen/scripts/benchmark-fixture.mjs','frozen/benchmarks/adaptive-retrieval/protocol.md',
  'frozen/benchmarks/adaptive-retrieval/examples.mjs','frozen/benchmarks/adaptive-retrieval/fit.py',
  'seal.cjs','input-audit.mjs','frozen/scripts/local-yuan.py','smoke-yuan.mjs',
  'frozen/benchmarks/adaptive-retrieval/verification-protocol.md','frozen/benchmarks/adaptive-retrieval/reader-protocol.md',
  'qa/tokenizer.json','qa/tokenizer_config.json','qa/onnx/model_quantized.onnx',
  'hop/PROTOCOL.md','hop/build.mjs','hop/run.mjs','hop/score.mjs',
  'snapshot.cjs','blind.cjs','freeze.cjs'])report.files[f]=file(f)
if(report.before!=='bcd3d0ff199e4bc34e9be7036154d8df4176ff9ec5f278f545030234b0eaecb8')throw Error('reference drift')
if(report.files['sealed/validate.mjs']!=='025dec13206b8ee635f874c6f54e0555f4f12fc5c995a0538ed24c6737c8b765')throw Error('seal drift')
if(report.files['sealed/records.mjs']!=='2ac1a90ed31c41bce1302186f3f7aef731370d52a536ca49f1f763d015664eb4')throw Error('fixture drift')
if(report.files['frozen/benchmarks/adaptive-retrieval/protocol.md']!=='a54ae47dfd2f5ca2157d7fba9f9e1dca3f67cd3e5a1d63eb0b7c69b1433ecf14')throw Error('protocol drift')
if(report.files['frozen/benchmarks/adaptive-retrieval/verification-protocol.md']!=='611cd8958182430ffbb12f40d27f4187df73b8812e8c9185d5a07199ac30a5f2')throw Error('primary drift')
if(report.files['frozen/benchmarks/adaptive-retrieval/reader-protocol.md']!=='7844680a1af531ad35eb8e114200711735c9db3a7eefda7d69453e363817b7de')throw Error('reader drift')
const bytes=JSON.stringify(report,null,2)
if(fs.existsSync('lock.json')){if(fs.readFileSync('lock.json','utf8')!==bytes)throw Error('changed inputs')}
else fs.writeFileSync('lock.json',bytes,{flag:'wx'})
console.log(report.before,report.frozen,hash(bytes))

