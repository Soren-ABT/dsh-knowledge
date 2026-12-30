/** Content-free overlap and proximity statistics for a question/passage pair.
 * The estimator sees counts and ratios, never words, IDs or dataset metadata. */
const ignore = new Set(('a an and are as at be been by can did do does for from had has have he her his how i in is it its of on or that the their these they this to was were what when where which who whom whose why will with would should could you your there we they them much many long').split(' '))
const hanNoise = new Set('的了是吗呢啊呀多少几个在要有都给和或我你他她它怎样是什么为谁哪里些这那会个请问如何')
const ratio = (n:number,d:number) => n/Math.max(d,1)
const stem = (w:string) => w.length < 5 ? w : w.replace(/(?:ies|ied)$/u,'y').replace(/(?:ing|ed|s)$/u,'')
function spans(seq:string[],n:number) {
  return seq.slice(n-1).map((_,i)=>seq.slice(i,i+n).join(' '))
}
function parse(s:string) {
  const raw = s.normalize('NFKC').match(/[\p{Script=Han}]|[\p{Script=Latin}]+|\p{N}+/gu) ?? []
  const seq = raw.map(t=>t.toLowerCase())
  const terms = seq.filter(t=>!ignore.has(t)&&!hanNoise.has(t)).map(stem)
  const names = raw.filter((w,i)=>/^[A-Z]/u.test(w)&&!ignore.has(seq[i])).map(t=>t.toLowerCase())
  const numbers = seq.filter(w=>/\d/.test(w))
  return {seq,terms,names,numbers}
}
function coverage(seq:string[],body:string[]) {
  const seen = new Set(body)
  let match=0, run=0, missing=0, longest=0, gap=0
  for (const t of seq) {
    if (seen.has(t)) { match++; run++; missing=0 }
    else { run=0; missing++ }
    longest=Math.max(longest,run)
    gap=Math.max(gap,missing)
  }
  return [match,seq.length-match,ratio(match,seq.length),longest,gap,ratio(gap,seq.length)]
}
function concentration(q:string[],b:string[]) {
  const target=new Set(q)
  const hit=new Map<string,number>()
  const span=Math.min(36,Math.max(6,q.length*2))
  let best=0, total=0, width=0
  for (let i=0;i<b.length;i++) {
    if(i>=span) {
      const t=b[i-span]
      const n=hit.get(t)
      if(n===1) hit.delete(t)
      else if(n) hit.set(t,n-1)
    }
    if(target.has(b[i])) {
      total++
      hit.set(b[i],(hit.get(b[i])??0)+1)
      best=Math.max(best,hit.size)
    }
  }
  // Longest ordered subsequence is bounded by the query and body limits.
  const state=new Uint16Array(q.length+1)
  for(const t of b) {
    if(!target.has(t)) continue
    let prev=0
    for(let j=0;j<q.length;j++) {
      const curr=state[j+1]
      state[j+1]=t===q[j]?prev+1:Math.max(state[j],curr)
      prev=curr
    }
    width=state[q.length]
  }
  return [best,ratio(best,target.size),total,ratio(total,b.length),width,ratio(width,q.length)]
}
const intents = [
  /何时|哪年|几时|多久|日期|年|时|\b(?:when|year|date|time|long)\b/iu,
  /多少|几|数量|金额|\b(?:how many|how much|number|amount)\b/iu,
  /谁|哪位|\b(?:who|whom|whose)\b/iu,
  /哪里|在哪|地点|何处|\bwhere\b/iu,
  /如何|怎么|为什么|\b(?:why|how)\b/iu,
  /未|无|不|除|否|没|\b(?:not|no|without|except|never|neither|none|cannot)\b/iu,
  /比|最|先|后|第|\b(?:first|last|next|most|least|more|before|after|only|earliest)\b/iu,
]
export function supportFeatures(query:string,text:string) {
  const question=query.slice(0,512)
  const body=text.slice(0,6000)
  const q=parse(question), b=parse(body)
  const a=q.terms.slice(0,96), d=b.terms.slice(0,1500)
  const x=[a.length,d.length,q.seq.length,b.seq.length,q.names.length,b.names.length,q.numbers.length,b.numbers.length]
  for(const re of intents) x.push(Number(re.test(question)), Number(re.test(body)))
  for(const [u,v] of [[a,d],[q.seq,b.seq],[q.names,b.names],[q.numbers,b.numbers],
    [a.slice(0,3),d],[a.slice(-3),d],[spans(a,2),spans(d,2)],
    [spans(q.seq,2),spans(b.seq,2)],[spans(q.seq,3),spans(b.seq,3)]]) x.push(...coverage(u,v))
  x.push(...concentration(a,d))
  const sentences=body.split(/(?:[。！？\n]+|[.!?]\s+)/u).filter(Boolean).slice(0,48)
  const active=new Set(a)
  let best=0, score=0, count=0, withNumber=0
  for (const sentence of sentences) {
    const found=new Set(parse(sentence).terms.filter(w=>active.has(w))).size
    if(found>0) count++
    if(found>=best) {
      best=found
      score=ratio(best,active.size)
      withNumber=Number(/\d|[零〇一二三四五六七八九十]/u.test(sentence))
    }
  }
  x.push(best,score,active.size-best,count,withNumber,ratio(count,sentences.length))
  return x
}
