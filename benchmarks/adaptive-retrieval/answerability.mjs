import { createInterface } from 'node:readline'
import { openSync, writeSync, closeSync } from 'node:fs'
import { supportFeatures } from './support-features.ts'
const out = openSync('examples.bin','wx')
let width
for await(const line of createInterface({input:process.stdin,crlfDelay:Infinity})) {
  const [lang,part,ok,q,p] = JSON.parse(line)
  const row = new Float32Array([lang,part,ok,...supportFeatures(q,p)])
  width ??= row.length
  if(row.length !== width) throw Error('unstable width')
  writeSync(out,row)
}
closeSync(out)
console.log(width)
