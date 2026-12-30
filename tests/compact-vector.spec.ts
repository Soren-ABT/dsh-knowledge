import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { describe, expect, it, onTestFinished, vi } from 'vitest'
import { ChunkDatabase, type RetrievalDocumentFilter } from '../src/knowledge/chunkdb.js'
import { compactKernel, CompactMatrix } from '../src/knowledge/compact-vector.js'
import { VectorScores } from '../src/knowledge/vector-score.js'
import type { KnowledgeChunk } from '../src/knowledge/types.js'

function item(i: number, embedding: number[]): KnowledgeChunk {
  return { id: 'c' + i, index: i, text: 'entry ' + i, baseId: i % 3 ? 'a' : 'b',
    docId: 'd' + (i % 7), embedding, embeddingModel: i % 13 ? 'new' : 'old' }
}

async function fixture() {
  const dir = await mkdtemp(join(tmpdir(), 'knowledge-compact-'))
  const file = join(dir, 'test.sqlite')
  const db = new ChunkDatabase(file)
  const writer = new DatabaseSync(file)
  vi.stubEnv('DSH_KNOWLEDGE_VECTOR_CACHE', '')
  vi.stubEnv('DSH_KNOWLEDGE_NATIVE_VECTOR', '')
  onTestFinished(async () => {
    vi.restoreAllMocks()
    vi.unstubAllEnvs()
    writer.close()
    await db.close()
    await rm(dir, { recursive: true, force: true, maxRetries: 3 })
  })
  const search = (qs: number[][], options: RetrievalDocumentFilter = {}, k = 23) =>
    db.vectorMany(qs, ['b', 'a'], k, { includeEmbeddings: false, vectorMode:'compact', ...options })
  return { db, writer, search }
}

describe('loss-bounded compact scan', () => {
  it('matches the streaming ranking and all score bits for uneven widths, extreme magnitudes and malformed rows', async () => {
    expect(compactKernel()).toBeTruthy()
    const { db, writer, search } = await fixture()
    let seed = 413
    const draw = () => ((seed = Math.imul(seed, 1664525) + 1013904223 >>> 0) / 2147483648 - 1)
    const dims = [1, 13, 32, 95, 128, 511, 1792, 8192]
    for (const d of dims) {
      const vector = () => Array.from({ length: d }, draw)
      const q = vector()
      const unit = q.map(() => 1)
      const subnormal = q.map((_,i) => i ? 0 : 2 ** -149)
      const near = q.map((x,i) => i === 0 ? x + 2e-6 : x)
      const samples = [unit, q, near, subnormal, q.map(x => x * 2 ** 125), unit.map(() => 0)]
      writer.exec('DELETE FROM chunk')
      db.putChunkBatch(Array.from({ length: 75 }, (_, i) => item(i, samples[i] ?? vector())))
      writer.prepare('UPDATE chunk SET embedding=? WHERE chunk_id=?')
        .run(new Uint8Array(Float32Array.from(q, () => NaN).buffer),'c40')
      writer.exec("UPDATE chunk SET embedding=X'99' WHERE chunk_id='c41'; UPDATE chunk SET rowid=4294967297 WHERE chunk_id='c52'")
      const queries = [unit, q, subnormal, near]
      const expected = await search(queries,{vectorMode:'exact'})
      expect(await search(queries)).toEqual(expected)
      expect(await search(queries)).toEqual(expected)
      expect(db.nativeVectorStatus()).toMatchObject({ready:true,compact:true,hits:1+dims.indexOf(d)})
    }
  })

  it('keeps zero ties, scope order, model and document predicates, including after invalidation', async () => {
    const { db, writer, search } = await fixture()
    const vec = (i:number) => [Math.sin(i),Math.cos(i),i%2,0,0]
    db.putChunkBatch(Array.from({length:4100},(_,i) => item(i,i%17===0?[1,0]:vec(i))))
    const queries = [vec(27), [0,0,0,0,0], [-1,0,0,0,0], [NaN,0,0,0,0]]
    for(const filter of [{},{embeddingModel:'new'},{excludeDocIds:['d2']},{embeddingModel:'missing'}]) {
      const expected = await search(queries,{...filter,vectorMode:'exact'})
      expect(await search(queries,filter)).toEqual(expected)
      expect(await search(queries,filter)).toEqual(expected)
    }
    const before = db.nativeVectorStatus()
    const restricted = await search([vec(1)],{docIds:['d3']})
    expect(restricted[0].hits.every(hit => hit.docId==='d3')).toBe(true)
    expect(db.nativeVectorStatus()).toEqual(before)
    const old = await search([vec(2)])
    const id = old[0].hits[0].id
    let clock = 0
    vi.spyOn(performance,'now').mockImplementation(() => clock += 8)
    const snapshot = search([vec(2)])
    writer.prepare('DELETE FROM chunk WHERE chunk_id=?').run(id)
    expect(await snapshot).toEqual(old)
    expect((await search([vec(2)]))[0].hits[0].id).not.toBe(id)
    db.putChunkBatch([item(5001,vec(2))])
    expect((await search([vec(2)]))[0].total).toBe(old[0].total)
    db.dropVectorIndex()
    expect(db.nativeVectorStatus()).toMatchObject({bytes:0,ready:false})
  })

  it('falls back atomically after a completed first query and a dense band in a second', async () => {
    const { db, search } = await fixture()
    for(let i=0;i<8400;i+=300)db.putChunkBatch(Array.from({length:300},(_,j)=>item(i+j,[1,1,0])))
    const queries = [[-1,-1,0],[1,1,0]]
    const expected = await search(queries,{vectorMode:'exact'},5)
    expect(await search(queries,{},5)).toEqual(expected)
    expect(await search(queries,{},5)).toEqual(expected)
    expect(db.nativeVectorStatus()).toMatchObject({fallbacks:1,hits:0,ready:true})
    expect(await search([queries[0]],{},5)).toEqual([expected[0]])
    expect(db.nativeVectorStatus()).toMatchObject({fallbacks:1,hits:1})
  })

  it('releases aborted builds and does not let a queued scan rebuild after disabling the cache',async()=>{
    const { db, search } = await fixture()
    db.putChunkBatch(Array.from({length:300},(_,i)=>item(i,[1,i])))
    let clock=0
    vi.spyOn(performance,'now').mockImplementation(()=>clock+=12)
    const abort = new AbortController()
    const pending = db.vector([1,0],['a','b'],5,{vectorMode:'compact'},undefined,abort.signal)
    abort.abort()
    await expect(pending).rejects.toMatchObject({name:'AbortError'})
    expect(db.nativeVectorStatus()).toMatchObject({bytes:0,ready:false})
    const one=search([[1,0]])
    const two=search([[1,0]])
    db.dropVectorIndex()
    expect(await one).toEqual(await two)
    expect(db.nativeVectorStatus()).toMatchObject({bytes:0,ready:false})
  })

  it('gives up the whole reservation on quota pressure and safely reports an empty population',()=>{
    let held=0
    const cache=new CompactMatrix('key',32,n=>{
      if(held)return false
      held+=n
      return true
    },n=>{held-=n})
    const db=new DatabaseSync(':memory:')
    try {
      const scores=new VectorScores([[1,...Array(31).fill(0)]],1)
      expect(cache.search(scores,db).next().value).toBe(true)
      cache.append(Array.from({length:2049},(_,i)=>i),new Uint8Array(2049*32*4),0)
      expect(cache.full).toBe(true)
      expect(held).toBe(0)
      cache.release()
      expect(held).toBe(0)
    } finally { db.close() }
  })
})
