/** Offline prototype, not used by live search. No token IDs, vocabulary,
 * identifiers or stored labels go into the scorer. */
interface Candidate {
  readonly text: string
  readonly context?: string
  readonly embedding?: ArrayLike<number>
}
interface Item { readonly id: string; readonly score: number }
type Lane = readonly Item[]
type Pool = ReadonlyMap<string,Candidate>
type Vector = ArrayLike<number>

function norm(v: Vector) {
  let n=0
  for(let i=0;i<v.length;i++) n+=v[i]*v[i]
  return Math.sqrt(n)
}

function cosine(a:Vector,b:Vector) {
  if(!a.length || a.length!==b.length) return 0
  let dot=0,aa=0,bb=0
  for(let i=0;i<a.length;i++) {
    dot+=a[i]*b[i]
    aa+=a[i]*a[i]
    bb+=b[i]*b[i]
  }
  return dot/(Math.sqrt(aa*bb)||1)
}

function centroid(lane: Lane, docs: Pool, dim: number) {
  const values=new Float64Array(dim)
  for(const {id} of lane) {
    const v=docs.get(id)?.embedding
    if(!v || v.length!==dim) continue
    const n=norm(v)
    if(n>0 && Number.isFinite(n)) for(let j=0;j<dim;j++) values[j]+=v[j]/n
  }
  return values
}

/** A Rocchio step in the original embedding space. Move towards the
 * consensus documents, away from generic directions shared by the tail.
 * Never copy any document text to a model. */
export function feedbackVector(
  original: Vector, prompt: Vector | undefined, dense: Lane, originalRanking: Lane, docs: Pool,
  weights: readonly number[] = [.25,.18,.08,-.24],
): number[] | undefined {
  if(original.length===0 || dense.length<16 || originalRanking.length<3) return
  const [mix,positive,leader,negative]=weights
  const v=new Float64Array(original.length)
  const add=(x:Vector,w:number) => {
    const n=norm(x)
    if(!n || !Number.isFinite(n) || x.length!==v.length) return false
    for(let j=0;j<v.length;j++) v[j]+=x[j]*(w/n)
    return true
  }
  const expanded=prompt && add(prompt,mix)
  if(!add(original,expanded?1-mix:1))return
  const head=centroid(originalRanking.slice(0,3),docs,v.length)
  const rest=centroid(dense.slice(15,40),docs,v.length)
  const adjusted=add(head,positive)
  if(adjusted) {
    add(centroid(originalRanking.slice(0,1),docs,v.length),leader)
    add(rest,negative)
  }
  if(!adjusted && !expanded) return
  const n=norm(v)
  if(!(n>0) || !Number.isFinite(n)) return
  return Array.from(v,x=>x/n)
}

function laneFeatures(lane:Lane) {
  const top=lane.slice(0,40)
  const first=top[0]?.score??0
  const last=top.at(-1)?.score??0
  const span=Math.max(1e-7,first-last)
  const rank=new Map(top.map((h,i)=>[h.id,i]))
  const s=(i:number)=>top[i]?.score??last
  const head=(first-s(1))/span
  const cutoff=(first-s(9))/span
  const avg=top.reduce((a,b)=>a+b.score,0)/(top.length||1)
  return (id:string)=>{
    const i=rank.get(id)??40
    const score=s(i)
    return [i,1/(2+i),score,(score-last)/span,(score-avg)/span,score-first,
      first,span,head,cutoff,(score-s(i+1))/span,i>0?(s(i-1)-score)/span:0]
  }
}

const ignore=new Set('a an and are as at be been by can did do does for from had has have he her his how i in is it its of on or that the their these they this to was were what when where which who whom whose why will with would should could you your there we they them much many long'.split(' '))
const stop=new Set('的了是吗呢啊呀多少几个在要有都给和或我你他她它怎样是什么为谁哪里些这那会个请问如何')
function parse(text:string) {
  const terms=text.toLowerCase().normalize('NFKC').match(/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]|[\p{L}]+|[\p{N}]+/gu)??[]
  return terms.filter(w=>!ignore.has(w)&&!stop.has(w)).map(w=>w.length<5?w:w.replace(/(?:ies|ied)$/u,'y').replace(/(?:ing|ed|s)$/u,''))
}
function count(values:string[]){
  const result=new Map<string,number>()
  for(const w of values) result.set(w,(result.get(w)??0)+1)
  return result
}
function proximity(terms:string[], doc:string[], freq:Map<string,number>, df:Map<string,number>, size:number) {
  let idf=0,seen=0,matched=0,tf=0,longest=0,missing=0,seq=0,run=0,miss=0,numeric=0,missedNumbers=0
  for(const w of terms) {
    const weight=Math.log((size+1)/((df.get(w)??0)+1))+.25
    idf+=weight
    const n=freq.get(w)??0
    if(/^\p{N}/u.test(w)) {
      numeric++
      if(!n) missedNumbers++
    }
    if(n) {
      seen+=weight
      matched++
      tf+=weight*Math.log1p(n)
      longest=Math.max(longest,++run)
      miss=0
    }else{
      missing=Math.max(missing,++miss)
      run=0
    }
  }
  const len=Math.max(terms.length,1)
  const set=new Set(terms)
  const state=new Uint16Array(len+1)
  const sub=new Uint16Array(len+1)
  let order=0,near=0
  let last=-1
  for(let i=0;i<doc.length;i++){
    if(!set.has(doc[i])) continue
    if(last!==i-1) sub.fill(0)
    if(last>=0 && i-last<=5) near++
    last=i
    let prev=0,common=0
    for(let j=0;j<terms.length;j++){
      const curr=state[j+1],prior=sub[j+1]
      const same=doc[i]===terms[j]
      state[j+1]=same?prev+1:Math.max(state[j],curr)
      sub[j+1]=same?common+1:0
      seq=Math.max(seq,sub[j+1])
      prev=curr
      common=prior
    }
    order=state[len]
  }
  return [terms.length,doc.length,matched,matched/len,terms.length-matched,seen,seen/(idf||1),tf,
    longest,missing,seq,seq/len,order,order/len,near,near/len,numeric,missedNumbers,matched/Math.max(1,doc.length)]
}

/** All features are bounded by the lane depth and input caps. */
export function feedbackFeatures(
  query:string, original:Vector, alternate:Vector, dense:Lane, lexical:Lane, second:Lane,
  base:Lane, docs:Pool,
) {
  const terms=parse(query.slice(0,512)).slice(0,64)
  const lanes=[dense,lexical,second,base]
  const scores=lanes.map(laneFeatures)
  const pool=new Set<string>()
  for(const hits of lanes.slice(0,3))for(const h of hits.slice(0,40))pool.add(h.id)
  const df=new Map<string,number>()
  const candidates=Array.from(pool,id=>{
    const d=docs.get(id)
    const header=parse((d?.context??'').slice(0,512))
    const doc=header.concat(parse((d?.text??'').slice(0,3000)))
    const freq=count(doc)
    for(const w of freq.keys())df.set(w,(df.get(w)??0)+1)
    return {id,doc,freq,header,v:d?.embedding}
  })
  const leaders=base.slice(0,10)
  const features=new Map<string,number[]>()
  const align=cosine(original,alternate)
  for(const {id,doc,freq,header,v} of candidates) {
    const [a,b,c,d]=scores.map(score=>score(id))
    const n=Number(a[0]<40)+Number(b[0]<40)+Number(c[0]<40)
    const x=[...a,...b,...c,...d,n,Math.min(a[0],b[0],c[0]),Math.max(a[0],b[0],c[0]),
      a[1]+b[1]+c[1],a[3]+c[3],a[3]+b[3]+c[3],c[0]-a[0],c[3]-a[3],b[3]-a[3],align]
    const u=v?cosine(original,v):0,z=v?cosine(alternate,v):0
    x.push(u,z,z-u,u+z,u-a[6],z-c[6])
    const peers=leaders.map(h=>{
      const other=docs.get(h.id)?.embedding
      return h.id!==id && other && v?cosine(v,other):0
    })
    const avg=peers.reduce((p,r)=>p+r,0)/Math.max(1,peers.length-Number(leaders.some(h=>h.id===id)))
    x.push(...Array.from({length:3},(_,i)=>peers[i]??0),Math.max(...peers,0),avg,u-avg,z-avg,u-avg*.5)
    x.push(...proximity(terms,doc,freq,df,candidates.length))
    const title=proximity(terms,header,count(header),df,candidates.length)
    x.push(title[1],title[3],title[6],title[11],title[13],title[18])
    features.set(id,x)
  }
  return features
}
