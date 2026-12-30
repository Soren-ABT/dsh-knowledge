// Node 24 built-in type stripping. Input is a private pipe from fit.py.
import { createInterface } from 'node:readline'
import { openSync, writeSync, closeSync } from 'node:fs'
import { linkFeatures } from '../../src/knowledge/link-features.ts'
const fd = openSync(process.argv[2], 'wx')
let rows = 0, count = 0, width = 0
for await (const line of createInterface({input:process.stdin, crlfDelay: Infinity})) {
  const [q,docs,titles] = JSON.parse(line)
  const labels = new Set(titles)
  if(labels.size !== 2 || docs.length < 2 || new Set(docs.map(d=>d.title)).size !== docs.length
    || docs.filter(d=>labels.has(d.title)).length !== 2) continue
  const edges = linkFeatures(q,docs)
  width = edges[0].x.length+2
  const data = new Float32Array(width * edges.length)
  edges.forEach(({i,j,x},k) => {
    data[k*width] = Number(labels.has(docs[i].title) && labels.has(docs[j].title))
    data[k*width+1] = edges.length
    data.set(x,k*width+2)
  })
  writeSync(fd,data)
  rows += edges.length
  if (++count%5000===0) console.error({rows,count,width})
}
closeSync(fd)
console.log(JSON.stringify({rows,count,width}))
