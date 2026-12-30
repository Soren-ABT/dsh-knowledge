import { describe, expect, it, vi } from 'vitest'
import { Config, resolveConfig } from '../src/knowledge/config.js'
import { linkFeatures } from '../src/knowledge/link-features.js'
import { pairMargin } from '../src/knowledge/link-ranking.js'
import { linkShortlist, linkTopology } from '../src/knowledge/link-topology.js'
import { MemoryStore } from '../src/knowledge/memory-store.js'
import { expandMultiHop, type MultiHopOptions } from '../src/knowledge/multi-hop.js'
import { KnowledgeSearch } from '../src/knowledge/search.js'
import type { KnowledgeDocument, SearchHit, SearchResult } from '../src/knowledge/types.js'

function hit(id: string, documentTitle: string, text: string, changes: Partial<SearchHit> = {}): SearchHit {
  return { baseId: 'b', docId: id, chunkId: 'chunk-' + id, documentTitle, index: 0, text, score: 0.3, ...changes }
}

function result(query: string, ...hits: SearchHit[]): SearchResult {
  return { query, hits, mode: 'lexical', total: hits.length, elapsedMs: 1, reranked: false }
}

const root = hit('root', 'Stock control', 'Before opening the store room consult “Pocket Manual”.')
const middle = hit('middle', 'Pocket Manual', 'Check the “Shift Ledger” before you unlock it.')
const leaf = hit('leaf', 'Shift Ledger', 'The night porter signs off at dawn. See “Further Reading”.')
const first = result('Who opens the store room?', root)

function setup(changes: Partial<MultiHopOptions> = {}) {
  const lexical = vi.fn<MultiHopOptions['lexical']>(async ({ query }) =>
    result(query, query === 'Pocket Manual' ? middle : leaf))
  const options: MultiHopOptions = {
    adaptive: true, groupByDocument: true, scope: ['b'], topK: 5, lexical, refresh: hits => [...hits], ...changes,
  }
  return { lexical, options }
}

describe('bounded adaptive references', () => {
  it('spends only the existing two local probe slots, with the same filters and source bindings', async () => {
    const signal = new AbortController().signal
    const deadlineAt = Date.now() + 20_000
    const filter = { docIds: ['root','middle','leaf'], titleExcludes: ['retired'] }
    const { options, lexical } = setup({ filter, signal, deadlineAt })
    const expanded = await expandMultiHop(first, options)
    expect(lexical.mock.calls.map(([request]) => request.query)).toEqual(['Pocket Manual','Shift Ledger'])
    for (const [request, execution] of lexical.mock.calls) {
      expect(request).toMatchObject({ filter, baseId: 'b', baseIds: ['b'], mode: 'lexical', mmr: false })
      expect(execution).toEqual({ signal, deadlineAt, rerank: 'skip' })
    }
    expect(expanded.hits).toEqual([root,
      { ...middle, hop: { viaChunkId: root.chunkId, focus: 'Pocket Manual', kind: 'quote', scoreKind: 'lexical_relevance' } },
      { ...leaf, hop: { viaChunkId: middle.chunkId, focus: 'Shift Ledger', kind: 'quote', scoreKind: 'lexical_relevance' } },
    ])
  })

  it.each([{ adaptive: false }, { topK: 2 }, { filter: { excludeDocIds: ['middle'] } }])(
    'does not follow a continuation when it is outside the request', async changes => {
      const { options, lexical } = setup(changes)
      const r = await expandMultiHop(first,options)
      expect(lexical).toHaveBeenCalledTimes(1)
      expect(r.hits).not.toContainEqual(expect.objectContaining({ docId: 'leaf' }))
    })

  it('honours explicit sibling references and does not deepen an unrelated mention', async () => {
    const parent = { ...root, text: 'Refer to “Pocket Manual” and “Shift Ledger”.' }
    const { options } = setup()
    const sibling = await expandMultiHop(result(first.query,parent),options)
    expect(sibling.hits.slice(1).map(h=>h.hop?.viaChunkId)).toEqual([parent.chunkId,parent.chunkId])
    const irrelevant = { ...middle, documentTitle: 'Directory', text: '“Pocket Manual” mentions “Shift Ledger”.' }
    const lexical = vi.fn<MultiHopOptions['lexical']>(async r=>result(r.query,irrelevant))
    await expandMultiHop(first,{ ...options, lexical })
    expect(lexical).toHaveBeenCalledTimes(1)
  })

  it.each(['root','middle','text','title','cropped'])('requires live ancestors after the second probe on %s', async change => {
    let second = false
    const { options } = setup({
      lexical: async r => {
        if (r.query === 'Pocket Manual') return result(r.query,middle)
        second = true
        return result(r.query,leaf)
      },
      refresh: hits => !second ? [...hits] : hits.filter(h => h.docId !== change).map(h => {
        if (h.docId !== middle.docId) return h
        if (change === 'text') return { ...h, text: 'See supervisor directly.' }
        if (change === 'title') return { ...h, documentTitle: 'Other notes' }
        if (change === 'cropped') {
          const excerpt = { chunkId: h.chunkId,index: 0,text: 'Check the',textStart: 0,textEnd: 9,
            truncatedStart: false,truncatedEnd: true }
          return { ...h, contextWindow: { anchorChunkId: h.chunkId, anchorIndex: 0, anchor: excerpt,
            before: [], after: [{...excerpt,index: 1,chunkId: 'neighbor',text: 'Shift Ledger'}],
            estimatedTokens: 6, hasMoreBefore: false, hasMoreAfter: false } }
        }
        return h
      }),
    })
    const r = await expandMultiHop(result(first.query,root,middle),options)
    expect(second).toBe(true)
    expect(r.hits.some(h=>h.docId==='leaf')).toBe(false)
  })

  it('rejects a back edge, unauthorized targets and unverified third-party mentions', async () => {
    const { options } = setup()
    const cycle = vi.fn<MultiHopOptions['lexical']>(async r=>result(r.query,{...middle,text:'Return to “Stock control”.'}))
    await expandMultiHop(first,{...options,lexical:cycle})
    expect(cycle).toHaveBeenCalledTimes(1)
    const lexical: MultiHopOptions['lexical'] = async r => r.query === 'Pocket Manual'
      ? result(r.query,middle)
      : result(r.query,{...leaf,baseId:'another'}, {...leaf,docId:root.docId},
        hit('other','Discussion','I do not have a copy of Shift Ledger.'))
    expect((await expandMultiHop(first,{ ...options, lexical })).hits.map(h=>h.docId)).toEqual(['root','middle'])
  })

  it('rechecks cancellation, deadlines and revocation before using intermediate text', async () => {
    for (const reason of ['abort','timeout','removed']) {
      const controller = new AbortController()
      const deadlineAt = Date.now()+30_000
      const now = vi.spyOn(Date,'now')
      try {
        const { lexical, options } = setup({
          signal: controller.signal, deadlineAt,
          refresh: hits => {
            if (reason==='abort') controller.abort()
            if (reason==='timeout') now.mockReturnValue(deadlineAt)
            return hits.filter(h=>h.docId!=='root')
          },
        })
        const response = expandMultiHop(first, options)
        if (reason==='removed') expect((await response).hits).toEqual([])
        else await expect(response).rejects.toMatchObject({ name: reason==='abort' ? 'AbortError' : 'TimeoutError' })
        expect(lexical).toHaveBeenCalledTimes(1)
      } finally { now.mockRestore() }
    }
  })
})

async function fixture() {
  const store = new MemoryStore()
  for (const id of ['b','private']) await store.putBase({ id, name:id, description:'', createdAt:1, updatedAt:1 })
  const config = resolveConfig(Config({} as Config), { searchMode:'lexical', embeddingProvider:'none', rerankModel:'',
    similarityThreshold:0, siblingChunks:0, mmrDiversity:0 })
  const service = new KnowledgeSearch(()=>store,()=>config,()=>{})
  async function add(h: SearchHit, changes: Partial<KnowledgeDocument> = {}) {
    await store.putDocument({ id:h.docId, baseId:h.baseId, title:h.documentTitle, sourceType:'text', chunkCount:1,
      charCount:h.text.length,createdAt:1,...changes })
    await store.putChunkBatch([{ id:h.chunkId, index:0, baseId:h.baseId, docId:h.docId,
      text:h.text, context:h.documentTitle }])
  }
  return { store,service,add }
}

describe('metadata-guided references', () => {
  it.each(['current','renamed','removed','rebuilding','revised'])(
    'binds a unique title and revision instead of following a stronger incidental mention (%s)', async change => {
      const { store,add } = await fixture()
      const source = hit('a','Returns','For refunds, refer to “Slate Manual”.')
      const dest = hit('b','Slate Manual','Requests close on Friday.',{processingRevision:'r1'})
      const decoy = hit('c','Miscellaneous','Slate Manual refund deadline notice.')
      const processing = { revision:'r1',artifactId:'p',sourceHash:'h',provider:'builtin' as const,
        optionsFingerprint:'o',parsedAt:1,completeness:'complete' as const,warnings:[] }
      await add(source)
      await add(dest,{processing})
      await add(decoy)
      const { options } = setup({
        metadata:{catalog:store.catalog},
        lexical: async r=>{
          const doc = store.getDocument('b')!
          if(change==='renamed')await store.putDocument({...doc,title:'Former Slate Manual'})
          if(change==='removed')await store.deleteDocument('b')
          if(change==='rebuilding')await store.putDocument({...doc,incomplete:true})
          if(change==='revised')await store.putDocument({...doc,processing:{...processing,revision:'r2'}})
          const candidate = change==='revised' ? {...dest,processingRevision:'r2'} : dest
          return result(r.query,decoy,candidate)
        },
      })
      const out = await expandMultiHop(result('What is the refund deadline?',source),options)
      expect(out.hits.map(h=>h.docId)).toEqual(change==='current' ? ['a','b'] : ['a'])
    })

  it('resolves a title inside unsegmented prose and respects current library and document filters', async () => {
    const { store,service,add } = await fixture()
    await add(hit('a','图纸流转','绘图原件归还按纸库收件手册办理。'))
    await add(hit('b','纸库收件手册','放置位置见《收纳箱对照表》。'))
    await add(hit('c','收纳箱对照表','使用二楼的灰箱。'))
    await add(hit('d','收纳箱对照表','只能放三楼。',{baseId:'private'}))
    const ask = { query:'绘图原件归还', baseId:'b', mode:'lexical' as const, topK:3, threshold:0,
      adaptive:true, multiHop:true, groupByDocument:true }
    const r = await service.search(ask)
    expect(r.hits.map(h=>[h.docId,h.hop?.focus])).toEqual([['a',undefined],['b','纸库收件手册'],['c','收纳箱对照表']])
    for (const filter of [{titleExcludes:['收件手册']},{docIds:['a','c']},{excludeDocIds:['b']}]) {
      expect((await service.search({...ask,filter})).hits.map(h=>h.docId)).toEqual(['a'])
    }
    await store.deleteDocument('b')
    expect((await service.search(ask)).hits.map(h=>h.docId)).toEqual(['a'])
  })

  it('never generates a title probe from duplicate, in-progress, excluded or hidden metadata', async () => {
    const { store,add } = await fixture()
    const parent = hit('p','规章','归还参照清风收件手册。')
    const target = hit('t','清风收件手册','放到柜子里。')
    await add(parent)
    await add(target)
    await add({...target,docId:'other',chunkId:'different'})
    const { lexical, options } = setup()
    const run = (params: Omit<NonNullable<MultiHopOptions['metadata']>,'catalog'>={}) =>
      expandMultiHop(result('归还',parent),{...options,metadata:{catalog:store.catalog,...params}})
    await run()
    await run({filter:{docIds:['p']}})
    await run({check:d=>d.id==='p'})
    await run({filter:{excludeDocIds:['t','other']}})
    await store.deleteDocument('other')
    await store.putDocument({...store.getDocument('t')!,incomplete:true})
    await run()
    await store.putDocument({...store.getDocument('t')!,incomplete:false,embeddingProgress:{completed:0,total:1}})
    await run()
    expect(lexical).not.toHaveBeenCalled()
    await store.putDocument({...store.getDocument('t')!,embeddingProgress:undefined})
    await run()
    expect(lexical.mock.calls.map(([r])=>r.query)).toEqual(['清风收件手册'])
  })

  it('does not list a large catalog, but can still use a narrow allow-list', async () => {
    const { store,add } = await fixture()
    const parent = hit('p','记录','归还使用竹林工具架登记簿。')
    await add(parent)
    await add(hit('t','竹林工具架登记簿','登记后上架。'))
    const summary = store.catalog.summary('b')
    vi.spyOn(store.catalog,'summary').mockReturnValue({...summary,documentCount:100_000})
    const list = vi.spyOn(store.catalog,'list')
    const { lexical, options } = setup()
    await expandMultiHop(result('归还',parent),{...options,metadata:{catalog:store.catalog}})
    expect(lexical).not.toHaveBeenCalled()
    await expandMultiHop(result('归还',parent),{...options,metadata:{catalog:store.catalog,filter:{docIds:['p','t']}}})
    expect(lexical.mock.calls.map(([r])=>r.query)).toEqual(['竹林工具架登记簿'])
    expect(list).not.toHaveBeenCalled()
  })
})

describe('candidate graph', () => {
  const query = 'Which city was the maker of the Willow Arch born in?'
  const docs = [hit('1','Report','Willow Arch was built by Lark Mills.'),
    hit('2','Report','Lark Mills was born in Toronto.'),
    hit('3','Report','City Archives has a scale model of Willow Arch.')]
  it('uses a literal subject for repeated titles without changing the original citation', async () => {
    const { service,add } = await fixture()
    for (const d of docs) await add(d)
    const r = await service.search({query,baseId:'b',groupByDocument:true,topK:2,adaptive:true,multiHop:true})
    expect(r.pairRanked).toBe(true)
    expect(r.hits.map(h=>h.docId).sort()).toEqual(['1','2'])
    expect(r.hits.every(h=>h.documentTitle==='Report')).toBe(true)
    expect(docs.every(h=>h.documentTitle==='Report')).toBe(true)
  })

  it('ignores duplicate names, partial identifiers and suffixes hidden by the text cap', () => {
    const source = hit('s','Guide','See AB-289-next and Gate Sheet.')
    const code = hit('c','AB-289','not that code')
    const title = hit('t','Gate Sheet','not unique')
    const duplicate = hit('d','Gate Sheet (old)','not unique')
    const truncated = hit('p','Page',' '.repeat(4096-6)+'AB-289-next')
    const { outgoing } = linkTopology(query,[source,code,title,duplicate,truncated])
    expect(outgoing[0]).toEqual([false,false,false,false,false])
    expect(outgoing[4][1]).toBe(false)
  })

  it('keeps a referenced source in a bounded shortlist and scores pairs symmetrically', () => {
    const all = [...docs,...Array.from({length:20},(_,i)=>hit('d'+i,'Other '+i,'City map.'))]
    const graph = linkTopology(query,all)
    const ids = linkShortlist(graph, all.map((_,i)=>i===0 ? ['willow','arch'] : i===1 ? [] : ['city']),16)
    expect(ids).toHaveLength(16)
    expect(ids).toContain(1)
    const five = graph.documents.slice(0,5)
    const shuffled = [2,3,0,4,1]
    const original = linkFeatures(query,five)
    for (const {i,j,x} of linkFeatures(query,shuffled.map(k=>five[k]))) {
      const [a,b] = [shuffled[i],shuffled[j]].sort((m,n)=>m-n)
      const y = original.find(e=>e.i===a&&e.j===b)!.x
      expect(x.every(Number.isFinite)).toBe(true)
      expect(x.map(Math.fround)).toEqual(y.map(Math.fround))
      expect(pairMargin(x)).toEqual(pairMargin(y))
    }
  })
})
