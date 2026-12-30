import { supportFeatures } from './support-features.js'
import { treeMargin } from './tree-model.js'
import en from './reader-en.json' with { type: 'json' }
import zh from './reader-zh.json' with { type: 'json' }

const SPAN_FEATURES = 23

/** The Han calibration sample mostly contains short field lookups.
 * Beyond three training standard deviations, keep the ordinary evidence
 * result instead of letting an extrapolated score veto a longer request.
 * Use the same unfiltered term count as supportFeatures, before stemming. */
export function readerInRange(query: string) {
  if (!/\p{Script=Han}/u.test(query)) return true
  const index = SPAN_FEATURES + 2
  const terms = query.normalize('NFKC').match(/[\p{Script=Han}]|[\p{Script=Latin}]+|\p{N}+/gu)
  return (terms?.length ?? 0) <= zh.xlm.mean[index] + 3 * zh.xlm.std[index]
}

/** Summaries of start/end margins against CLS. Use a stable log sum and
 * entropy, even if a local model assigns a near-zero mass to most tokens. */
function distribution(v:number[]) {
  let first=-Infinity,second=-Infinity,sum=0,positive=0
  for(const x of v) {
    if(x>first) {second=first;first=x}
    else if(x>second) second=x
    sum+=x
    if(x>0)positive++
  }
  const mean=sum/v.length
  let mass=0,variance=0,weighted=0
  for(const x of v) {
    const weight=Math.exp(x-first)
    mass+=weight
    weighted+=weight*(x-first)
    variance+=(x-mean)**2
  }
  return [first,v.length>1?first-second:0,first+Math.log(mass),mean,
    Math.sqrt(variance/v.length),positive/v.length,Math.log(mass)-weighted/mass]
}

export function readerFeatures(start:ArrayLike<number>,end:ArrayLike<number>,from:number,to:number,total:number) {
  if(![from,to,total].every(Number.isSafeInteger) || from<1 || from>=to || to>start.length
    || to>end.length || total<to-from) throw new Error('Empty or malformed reader window')
  const a:number[]=[],b:number[]=[]
  for(let i=from;i<to;i++){
    a.push(start[i]-start[0])
    b.push(end[i]-end[0])
  }
  let best=-Infinity,length=0,where=0
  for(let i=0;i<a.length;i++) {
    let j=i
    for(let k=i+1;k<Math.min(i+48,a.length);k++) if(b[k]>b[j])j=k
    const value=a[i]+b[j]
    if(value>=best){best=value;length=j-i;where=i}
  }
  const x=[best,length,where/a.length,a.length,from,total,Number(a.length<total),
    ...distribution(a),...distribution(b),start[0],end[0]]
  if(!x.every(Number.isFinite)) throw new Error('Invalid reader logits')
  return x
}

/** Average evidence in odds space. Unlike max pooling, a second weak
 * window moderates a lone borderline match. Duplicating an identical
 * window never changes the decision. Subtract the peak before exp. */
export function pooledMargin(scores: readonly number[]): number {
  if (!scores.length || scores.length > 2 || !scores.every(Number.isFinite)) throw new Error('Invalid reader scores')
  const peak = Math.max(...scores)
  return peak + Math.log(scores.reduce((sum, value) => sum + Math.exp(value - peak), 0) / scores.length)
}

function contribution(model: typeof zh.xlm, index: number, value: number): number {
  const z = (value - model.mean[index]) / model.std[index]
  return model.coef[index] * Math.max(-4, Math.min(4, z))
}

/** Equal-class training with one target per source. The span reader and
 * optional cross-encoder use different tokenizers, so their windows need
 * not line up. Pool each model separately. No cross-source pooling. */
export function readerScore(query: string, passage: string, windows: number[][], rerank?: number[]) {
  if (windows.some(x => x.length !== SPAN_FEATURES || !x.every(Number.isFinite)) || rerank?.some(x => !Number.isFinite(x))) {
    throw new Error('Invalid reader features')
  }
  const profile = supportFeatures(query, passage)
  const han = /\p{Script=Han}/u.test(query)
  const model = rerank ? zh.combined : zh.xlm
  const values = windows.map(x => {
    const features = x.concat(profile)
    if (!han) return .75 * treeMargin(en, features) + (x[0] - 1) / 12 + .2
    if (features.length + Number(!!rerank) !== model.coef.length) throw new Error('Invalid reader calibration')
    return model.bias + features.reduce((score, value, i) => score + contribution(model, i, value), 0)
  })
  let margin = pooledMargin(values)
  if (han && rerank) {
    margin += pooledMargin(rerank.map(value => contribution(model, model.coef.length - 1, value)))
  }
  const winner = values.indexOf(Math.max(...values))
  return { raw: windows[winner][0], margin }
}

export function readerMargin(query: string, passage: string, x: number[]) {
  return readerScore(query, passage, [x]).margin
}

/** Choose at most two real token windows. Do not let boilerplate at the
 * start hide a late answer. Preserve the whole question in each window. */
export function readerWindows(question:readonly number[],passage:readonly number[],size:number) {
  if(size<1 || !Number.isInteger(size))throw new RangeError('Invalid reader window')
  if(passage.length<=size)return [0]
  const target=new Set(question)
  const frequency=new Map<number,number>()
  for (const token of passage) if (target.has(token)) frequency.set(token,(frequency.get(token)??0)+1)
  const values:{offset:number;weight:number;present:Set<number>}[]=[]
  const last=passage.length-size
  const step=Math.max(1,Math.floor(size/2))
  const edge=Math.max(1,Math.floor(size/8))
  for(let i=0;;i+=step) {
    const offset=Math.min(i,last)
    const present=new Set<number>()
    const interior=new Set<number>()
    for(let j=offset;j<offset+size;j++)if(target.has(passage[j])){
      present.add(passage[j])
      if ((offset===0 || j>=offset+edge) && (offset===last || j<offset+size-edge)) interior.add(passage[j])
    }
    // Repeated function words should not outvote a rarer entity. Leave
    // room on either side of matching tokens for a neighbouring answer.
    let weight=0
    for (const token of present) weight+=(interior.has(token)?1:.7)/Math.sqrt(frequency.get(token)!)
    values.push({offset,weight,present})
    if(offset===last)break
  }
  values.sort((a,b)=>b.weight-a.weight || a.offset-b.offset)
  const best=values[0]
  // Prefer another aspect of the question to duplicate boilerplate.
  let second=best, top=-1
  for(const v of values) {
    if(Math.abs(v.offset-best.offset)<Math.min(step,last))continue
    // A shared overlap is useful for intact sentences, but a match at
    // precisely the same location is not a new source of support.
    const fresh=new Set<number>()
    for(let i=v.offset;i<v.offset+size;i++) {
      if ((i<best.offset || i>=best.offset+size) && target.has(passage[i])) fresh.add(passage[i])
    }
    let score=0
    for(const token of fresh)score+=(best.present.has(token)?1:2)/Math.sqrt(frequency.get(token)!)
    if(score>top){top=score;second=v}
  }
  return second===best?[best.offset]:[best.offset,second.offset]
}
