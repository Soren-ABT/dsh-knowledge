import { pathToFileURL } from 'node:url'
import { resolve } from 'node:path'
import { createHash } from 'node:crypto'
import {readFileSync} from 'node:fs'
const results = []
for(const [root,hash] of [['../semantic-r3','fceed8beeea64cb27379f6fc0eacd6b77d355f765539c969967ead79e34bd1e9'],
    ['.','2ac1a90ed31c41bce1302186f3f7aef731370d52a536ca49f1f763d015664eb4']]) {
  const path=resolve(root,'sealed/records.mjs')
  if(createHash('sha256').update(readFileSync(path)).digest('hex')!==hash) throw Error('Broken seal')
  const {documents,questions}=await import(pathToFileURL(path))
  const checks={hash,repeatedSource:0,missing:0,inAnyTitle:0,multipleBodies:0,short:0,collisions:0}
  const corpus=Object.values(documents)
  for (const [, ,labels] of questions) {
    if(new Set(labels.map(([d])=>d)).size!==labels.length) checks.repeatedSource++
    for (const [d,quote] of labels) {
      if(!documents[d][1].includes(quote))checks.missing++
      if(corpus.some(([title])=>title.includes(quote)))checks.inAnyTitle++
      if(corpus.filter(([,body])=>body.includes(quote)).length>1)checks.multipleBodies++
      if(quote.length<3)checks.short++
    }
  }
  for(const pair of corpus)if(pair.some(s=>/docId=|chunkId=/.test(s)))checks.collisions++
  results.push(checks)
}
console.log(JSON.stringify(results,null,2))
