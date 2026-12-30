import { describe, expect, it, vi, afterEach } from 'vitest'
import { Config, resolveConfig } from '../src/knowledge/config.js'
import { KnowledgeSearch } from '../src/knowledge/search.js'
import { MemoryStore } from '../src/knowledge/memory-store.js'
import * as embed from '../src/knowledge/embed.js'
import { evidenceDecision, screenEvidence } from '../src/knowledge/evidence-support.js'
import { linkFeatures } from '../src/knowledge/link-features.js'
import { pairMargin } from '../src/knowledge/link-ranking.js'
import { spanMargin, readerInputs, readSupport } from '../src/knowledge/answerability.js'
import type { SearchResult } from '../src/knowledge/types.js'

afterEach(() => { vi.restoreAllMocks() })

async function fixture(local = false) {
  const db = new MemoryStore()
  const config = resolveConfig(Config({} as Config), { searchMode: local ? 'hybrid' : 'lexical',
    embeddingModel: 'Xenova/bge-small-zh-v1.5', embeddingProvider: local ? 'local' : 'none',
    rerankModel: '', rerankBaseUrl: '', similarityThreshold: 0, embeddingBatchSize: 8, mmrDiversity: 0 })
  const service = new KnowledgeSearch(() => db, () => config, () => {})
  for (const id of ['b','private']) await db.putBase({ id, name: id, description: '', createdAt: 0, updatedAt: 0 })
  const add = async (id:string,title:string,text:string,baseId='b') => {
    await db.putDocument({ id,title,baseId,sourceType:'text',createdAt:1,chunkCount:1,charCount:text.length })
    await db.putChunkBatch([{ id:'chunk'+id,docId:id,baseId,text,context:title,index:0,embedding:[1,0] }])
  }
  return { service,db,add }
}

describe('selective evidence screening', () => {
  it('compares valid spans to the null without credit for padding, inverted ranges, or question text',()=>{
    expect(spanMargin([1,100,1,2,8,300],[1,100,3,1,-1,300],2,5)).toBe(5)
    expect(spanMargin([2,0,0],[2,0,0],1,3)).toBe(-4)
  })
  it('keeps the reader local and bounds how many sources are submitted',async()=>{
    const hit={docId:'d',chunkId:'c',baseId:'b',text:'Eastern office opening date',index:0,documentTitle:'Eastern office',score:1}
    const result:SearchResult={query:'What is the Eastern office opening date?',hits:[hit,hit,hit],mode:'lexical',reranked:false,total:3,elapsedMs:0}
    expect(readerInputs(result)).toHaveLength(2)
    expect(readerInputs({...result,pairRanked:true})).toHaveLength(0)
    expect(readerInputs({...result,query:'Why was it changed?'})).toHaveLength(0)
    await expect(readSupport('relative-model','date',['test'])).rejects.toThrow('absolute directory')
  })
  const decide = (query:string,text:string,title='Reference') => evidenceDecision({
    query,hits:[{docId:'d',chunkId:'c',baseId:'b',text,index:0,documentTitle:title,score:1,vectorScore:0.9}],
    mode:'hybrid',total:1,elapsedMs:1,reranked:false })
  it('checks explicit measurements in the evidence itself', () => {
    expect(decide('切割台有多少公斤？','切割台有 12 个支脚。','切割台 18 kg')).toBe('insufficient')
    expect(decide('切割台有多少公斤？','切割台净重 18 kg。')).toBe('candidate')
    expect(decide('What is the price of the seed kit?', 'The seed kit weighs 10 g.')).toBe('insufficient')
    expect(decide('What is the price of the seed kit?', 'The seed kit costs $8.')).toBe('candidate')
    expect(decide('How many warehouses does "Orion" have?', 'Orion warehouses support safety inspections.')).toBe('insufficient')
  })
  it('does not replace a missing key with a dense neighbour', () => {
    expect(decide('如何修理 AB-17?', 'AB-170 的修理方法如下。')).toBe('insufficient')
    expect(decide('如何修理 AB-17?', 'AB-17 的修理方法如下。')).toBe('candidate')
    expect(decide('“Stone” 指什么？','Stale report.')).toBe('insufficient')
  })
  it('retains a statement about availability but not an undisclosed value', () => {
    const text='The award recipient for the oak sculpture is not yet announced.'
    expect(decide('Who is the award recipient for the oak sculpture?',text)).toBe('insufficient')
    expect(decide('Has the award recipient for the oak sculpture been announced?',text)).toBe('candidate')
    expect(decide('“浮桥”承载重量是多少公斤？','浮桥长三米，负载暂未公开。')).toBe('insufficient')
  })
  it('screens each source and keeps comparison evidence together within a library',()=>{
    const first = {docId:'d',chunkId:'c',baseId:'b',text:'The costs for TB-27 are $15.',index:0,documentTitle:'Guide',score:1}
    const other = {...first,docId:'e',chunkId:'f',text:'The costs for CL-19 are $9.'}
    const r:SearchResult = {query:'What is the price of CL-19?',hits:[first,other],mode:'lexical',total:2,elapsedMs:0,reranked:false}
    expect(screenEvidence(r).hits).toEqual([other])
    const compare = {...r,query:'Compare TB-27 and CL-19 prices'}
    expect(screenEvidence(compare).hits).toHaveLength(2)
    expect(screenEvidence({...compare,hits:[first,{...other,baseId:'x'}]}).hits).toHaveLength(0)
    expect(decide('Who designed the Oriel extension?', 'Summer clocks and gardens.')).toBe('insufficient')
  })
  it('guards against conflicting years and weekdays', () => {
    expect(decide('What time does the courthouse open on Fridays?', 'On Monday the courthouse opens at 8:00.')).toBe('insufficient')
    expect(decide('2026年货物申报截止时间？','2025年货物申报截止时间是五月。')).toBe('insufficient')
  })
  it('distinguishes failed lanes and empty scopes', async () => {
    const retrieval = {lexical:{attempted:true,succeeded:false},vector:{attempted:false,succeeded:false}}
    expect(evidenceDecision({query:'anything',hits:[],retrieval} as unknown as SearchResult)).toBe('unavailable')
    const { service } = await fixture()
    expect((await service.search({query:'one',baseIds:[],requireEvidence:true})).evidenceStatus).toBe('insufficient')
  })
  it('withholds hits only by explicit request', async () => {
    const { service,add } = await fixture()
    await add('d','Polar exhibit','The polar exhibit opens daily at noon.')
    const query = 'What is the price of the polar exhibit?'
    expect((await service.search({query})).hits).toHaveLength(1)
    expect(await service.search({query,requireEvidence:true})).toMatchObject({hits:[],evidenceStatus:'insufficient'})
  })
})

describe('adaptive semantic routing', () => {
  const query = '东西借走后交到哪个地方'
  const text = '第一层摆放的是报纸与期刊。寄还物品请前往服务台。'.repeat(12)
  it('preserves original rank and query vector with at most one local microbatch', async () => {
    const {service,add}=await fixture(true)
    await add('d','资料归还',text)
    await add('e','借阅目录','目录属于管理员。')
    const calls=vi.spyOn(embed,'embedTexts').mockResolvedValue([[1,0]])
    const warm=vi.spyOn(embed,'embedWarmLocal').mockImplementation(async (_,batch)=>batch.map(()=>[1,0]))
    const plain=await service.search({query,baseId:'b'})
    const focused=await service.search({query,baseId:'b',adaptive:true,semantic:true})
    expect(focused.semanticRoute).toBe('focus')
    expect(focused.hits.map(h=>[h.chunkId,h.score])).toEqual(plain.hits.map(h=>[h.chunkId,h.score]))
    expect(calls.mock.calls[1][4]).toEqual([query])
    expect(warm).toHaveBeenCalledTimes(1)
    expect(warm.mock.calls[0][1].length).toBeLessThanOrEqual(5)
    expect(warm.mock.calls[0][1][0]).toContain(query)
  })
  it('skips identifiers, deadlines and incompatible monolingual focus',async()=>{
    const {service,add}=await fixture(true)
    await add('d','设备','AB-190 操作。'+text)
    vi.spyOn(embed,'embedTexts').mockResolvedValue([[1,0]])
    const warm=vi.spyOn(embed,'embedWarmLocal')
    for(const q of ['AB-190 怎么用','How do I file a form?']) {
      expect((await service.search({query:q,adaptive:true})).semanticRoute).toBe('base')
    }
    await service.search({query,adaptive:true},{deadlineAt:Date.now()+10000})
    await service.search({query,adaptive:true},{skipAdaptiveFocus:true})
    expect(warm).not.toHaveBeenCalled()
  })
  it('rechecks the live anchor after a failed auxiliary pass',async()=>{
    const {service,db,add}=await fixture(true)
    await add('d','归还',text)
    vi.spyOn(embed,'embedTexts').mockResolvedValue([[1,0]])
    vi.spyOn(embed,'embedWarmLocal').mockImplementationOnce(async()=>{await db.deleteDocument('d');return undefined})
    expect((await service.search({query,baseId:'b',adaptive:true})).hits).toHaveLength(0)
  })
})

describe('joint lexical ranking',()=>{
  const query='Which city was the architect of the Ember Library born in?'
  const docs=[
    {title:'Ember Library',text:'The Ember Library was designed by Ruth Meadow.'},
    {title:'Ruth Meadow',text:'Ruth Meadow was born in Geelong.'},
    {title:'City Library',text:'The City Library has an opening week in April.'}]
  it('does not learn order or database identities',()=>{
    const original=linkFeatures(query,docs)
    const reverse=linkFeatures(query,[...docs].reverse())
    expect(original).toHaveLength(3)
    expect(original.map(e=>pairMargin(e.x))).toEqual(reverse.map(e=>pairMargin(e.x)).reverse())
    expect(original.every(e=>e.x.every(Number.isFinite))).toBe(true)
  })
  it('recovers a supporting title and never crosses filters or scope',async()=>{
    const {service,add}=await fixture()
    for (const [i,d] of docs.entries()) await add(String(i),d.title,d.text)
    await add('secret',docs[1].title,docs[1].text,'private')
    const req={query,baseId:'b',topK:2,groupByDocument:true,adaptive:true,multiHop:true}
    const r=await service.search(req)
    expect(r.pairRanked).toBe(true)
    expect(r.hits.map(h=>h.docId).sort()).toEqual(['0','1'])
    for (const filter of [{excludeDocIds:['1']},{docIds:['0','2','secret']},{titleExcludes:['Meadow']}]) {
      const result=await service.search({...req,filter})
      expect(result.hits.every(h=>h.baseId==='b'&&h.docId!=='1')).toBe(true)
    }
    expect((await service.search({...req,topK:1})).pairRanked).toBeUndefined()
    expect((await service.search({...req,multiHop:false})).pairRanked).toBeUndefined()
  })
  it('does not pad a small library with a disconnected source',async()=>{
    const {service,add}=await fixture()
    await add('1','Ember library','Architect of Ember Library produced a partial map.')
    await add('2','Art','Exhibition hours.')
    const result=await service.search({query,baseId:'b',topK:2,groupByDocument:true,adaptive:true,multiHop:true})
    expect(result.hits.map(h=>h.docId)).toEqual(['1'])
  })
})
