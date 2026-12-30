import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { createRequire } from 'node:module'
import { readFileSync } from 'node:fs'
import { resolve, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import JSZip from 'jszip'

export const sha = data => createHash('sha256').update(data).digest('hex')
function checked(file, hash) {
  const bytes = readFileSync(file)
  assert.equal(sha(bytes), hash, file)
  return bytes
}

const archives = {
  scifact: ['536e14446a0ba56ed1398ab1055f39fe852686ecad24a6306c80c490fa8e0165', 5183, 'train', 809, 300],
  nfcorpus: ['efe5be03f8c5b86a5870102d0599d227c8c6e2484328e68c6522560385671b0b', 3633, 'dev', 324, 323],
}
const models = {
  en: ['fa73f90bf92c8cace1fbcb709626306f2bdbc9ea3e5b5f94b440df9b6aa56350',
    'd241a60d5e8f04cc1b2b3e9ef7a4921b27bf526d9f6050ab90f9267a1f9e5c66',
    '9261e7d79b44c8195c1cada2b453e55b00aeb81e907a6664974b4d7776172ab3',
    '6c9c6101a956d62dfb5e7190c538226c0c5bb9cb27b651234b6df063ee7dbfe4'],
  zh: ['d4193ead3a810fd694fa8a31d7fc72fbaebc0668b603e398734bf2f6538ff42f',
    '48cea5d44424912a6fd1ea647bf4fe50b55ab8b1e5879c3275f80e339e8fae26',
    'e6f3b96db926a37d4039995fbf5ad17de158dfb8f6343d607e4dbaad18d75f5a',
    '15b717c382bcb518ba457b93ea6850ede7f4f1cd8937454aa06972366cd19bcc'],
}
export function checkModel(root, zh) {
  const files = ['config.json', 'tokenizer.json', 'tokenizer_config.json', 'onnx/model_quantized.onnx']
  const hashes = zh ? models.zh : models.en
  files.forEach((file, i) => checked(join(root, file), hashes[i]))
  return zh ? 'Xenova/bge-small-zh-v1.5' : 'Xenova/bge-small-en-v1.5'
}

function judgments(rows, queries, ids, expected) {
  const labels = new Map()
  for (const [qid, pid, grade] of rows) {
    if (grade <= 0) continue
    assert(Number.isFinite(grade) && ids.has(pid) && queries.has(qid))
    if (!labels.has(qid)) labels.set(qid, new Map())
    const grades = labels.get(qid)
    assert(!grades.has(pid) || grades.get(pid) === grade)
    grades.set(pid, grade)
  }
  assert.equal(labels.size, expected)
  return Array.from(labels, ([qid, grades]) => ({ qid, query: queries.get(qid).trim(), grades: [...grades] }))
}

async function beir(name, file) {
  const [hash, size, split, devSize, testSize] = archives[name]
  const zip = await JSZip.loadAsync(checked(file, hash))
  const lines = async file => (await zip.file(name + '/' + file).async('string')).trim().split(/\r?\n/)
  const json = async file => (await lines(file + '.jsonl')).map(line => JSON.parse(line))
  const docs = (await json('corpus')).map(({ _id, text, title }) =>
    ({ baseId: 'base', id: String(_id), docId: String(_id), index: 0, text, context: title }))
  const queries = new Map((await json('queries')).map(q => [String(q._id), q.text]))
  const ids = new Set(docs.map(d => d.id))
  assert.equal(docs.length, size)
  assert.equal(ids.size, size)
  async function read(split, count) {
    const data = (await lines('qrels/' + split + '.tsv')).slice(1).map(line => {
      const [qid, pid, gain] = line.split('\t')
      return [qid, pid, Number(gain)]
    })
    return judgments(data, queries, ids, count)
  }
  return { docs, dev: await read(split, devSize), test: await read('test', testSize) }
}

async function ecom(root) {
  const resolver = createRequire(resolve(root, 'package.json'))
  const { asyncBufferFromFile, parquetReadObjects } = await import(pathToFileURL(resolver.resolve('hyparquet')))
  async function read(name, hash) {
    const file = join(root, name + '.parquet')
    checked(file, hash)
    return parquetReadObjects({ file: await asyncBufferFromFile(file) })
  }
  const docs = await read('corpus', 'ad50bc86e74f45ac57ad5b2f475e564a6baef4b286d0af803ac673e26ba0e059')
  const queries = await read('queries', 'ddf99eba426a21182755979e5c8f3b0afe93808096437779a7ab2d6a316df686')
  const labels = await read('qrels', '189c199c2a3c615f8ec476549039e00f8e49f18905ede786d4003237d71d2933')
  const q = new Map(queries.map(r => [r.id, r.text]))
  const ids = new Map(docs.map(({ id }, i) => [id, 'chunk-' + i]))
  assert.equal(ids.size, 100902)
  assert.equal(q.size, 1000)
  const pairs = judgments(labels.map(r => [r.qid, ids.get(r.pid), Number(r.score)]), q, new Set(ids.values()), 1000)
  return {
    docs: docs.map(({ id, text }) => ({ baseId: 'base', docId: String(id), id: ids.get(id), index: 0, text })),
    dev: pairs.slice(0, 500), test: pairs.slice(500),
  }
}

export async function load(name, file) {
  assert(name === 'ecom' || Object.hasOwn(archives, name))
  const { docs, dev, test } = await (name === 'ecom' ? ecom(file) : beir(name, file))
  const canonical = row => row.query.normalize('NFKC').toLowerCase().replace(/[\s\p{P}]/gu, '')
  const reserved = new Set(test.map(canonical))
  const ids = new Set(test.map(r => r.qid))
  const training = dev.filter(r => !reserved.has(canonical(r)) && !ids.has(r.qid))
  const shared = new Set(test.flatMap(r => r.grades.map(g => g[0])))
  const overlap = training.filter(r => r.grades.some(g => shared.has(g[0]))).length
  console.log({ name, documents: docs.length, dev: training.length, excluded: dev.length - training.length,
    evaluation: test.length, sharedPositiveDevQueries: overlap })
  const clean = name === 'nfcorpus' ? [] : training.filter(r => !r.grades.some(g => shared.has(g[0])))
  return { docs, dev: clean, test }
}

