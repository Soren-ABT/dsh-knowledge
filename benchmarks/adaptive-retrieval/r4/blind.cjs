const fs=require('node:fs'),p=require('node:path'),{execFileSync}=require('node:child_process'),assert=require('node:assert/strict')
process.chdir(__dirname)
require('./freeze.cjs')
const lock=require('./lock.json')
const python='D:/Miniconda3/python.exe'
const options={encoding:'utf8',cwd:'frozen',maxBuffer:16*1024*1024,env:{...process.env,PYTHONPATH:p.resolve('../semantic-r2/pylibs')}}
const reports=[]
for (const stage of ['before','frozen','reader']) {
 const path=stage+'-blind.json'
 assert(!fs.existsSync(path))
 const report=JSON.parse(execFileSync(process.execPath,['scripts/benchmark-adaptive.mjs','--root',stage==='before'?'../../semantic-r3/frozen':'.',
  ...(stage==='reader'?['--reader-only','../qa']:[]),'--records','../sealed/records.mjs','--sha256',lock.files['sealed/records.mjs'],
  '--local-models','../../scale-20261215/scale-bench/ecom-vector','--tokenizer','../../rag-efficiency-20261226/v4-tokenizer','--python',python],options))
 fs.writeFileSync(path,JSON.stringify(report,null,2)+'\n',{flag:'wx'})
 reports.push(report)
 console.log(stage,report.displays,report.recount)
}
for(const key of ['hash','documents','chunks','model','files','tokenizer','tokenizerConfig','idDigest','uuidCalls'])for(const report of reports.slice(1))assert.deepEqual(reports[0][key],report[key])
execFileSync(process.execPath,['freeze.cjs'])
console.log('Locked pair verified')
