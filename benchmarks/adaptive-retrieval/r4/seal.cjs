const fs=require('node:fs'),p=require('node:path')
process.chdir(__dirname)
if(fs.existsSync('frozen'))throw Error('frozen stage already exists')
fs.mkdirSync('frozen')
for(const entry of fs.readdirSync('review')){
 if(['lib','node_modules','.git'].includes(entry))continue
 fs.cpSync(p.join('review',entry),p.join('frozen',entry),{recursive:true})
}
fs.symlinkSync(fs.realpathSync('review/node_modules'),'frozen/node_modules','junction')
fs.copyFileSync('review.hashes.json','frozen.hashes.json')
