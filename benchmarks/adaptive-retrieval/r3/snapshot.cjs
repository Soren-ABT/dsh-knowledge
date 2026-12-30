const fs=require('node:fs'),p=require('node:path'),{createHash}=require('node:crypto')
process.chdir(__dirname)
const root=p.resolve('../../dsh-knowledge')
const link=(path,target)=>{if(!fs.existsSync(target))fs.symlinkSync(fs.realpathSync(path),target,'junction')}
const hash=b=>createHash('sha256').update(b).digest('hex')
link('../semantic-r2/dsh','dsh')
for(const stage of process.argv.slice(2)){
 if(!/^(before|candidate|frozen|review)$/.test(stage))throw Error(stage)
 if(!['candidate','review'].includes(stage)&&fs.existsSync(stage))throw Error('snapshot exists')
 fs.mkdirSync(stage,{recursive:true})
 for(const entry of fs.readdirSync(root)){
   if(['node_modules','.git','lib'].includes(entry))continue
   fs.cpSync(p.join(root,entry),p.join(stage,entry),{recursive:true})
 }
 link('../semantic-r2/before/node_modules',p.join(stage,'node_modules'))
 const hashes={}
 for(const name of fs.readdirSync(p.join(stage,'src'),{recursive:true}).sort()){
  const file=p.join(stage,'src',name)
  if(fs.statSync(file).isFile())hashes[name]=hash(fs.readFileSync(file))
 }
 const digest=hash(JSON.stringify(hashes))
 console.log(stage,digest)
 fs.writeFileSync(stage+'.hashes.json',JSON.stringify({digest,hashes},null,2))
}
