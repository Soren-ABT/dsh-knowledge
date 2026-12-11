import { constants } from 'node:fs'
import { copyFile, lstat, mkdir, readdir, realpath, rmdir, unlink } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join, relative, sep } from 'node:path'

const registry = '.dsh-rerank-models.json'
const sidecar = /^(?:(?:tokenizer(?:_config)?|config|generation_config|special_tokens_map|added_tokens|preprocessor_config|vocab|sentence_bert_config|modules|chat_template|\.dsh-(?:rerank|embedding)-ready)\.json|vocab\.txt|merges\.txt|(?:sentencepiece(?:\.bpe)?|spiece|tokenizer)\.model|chat_template\.jinja)$/
const weights = /^[\w.-]+\.onnx(?:_data(?:_\d+)?|\.data)?$/
const ocrFile = /^ppocrv\d+_[\w.-]+\.(?:txt|onnx)$/

async function info(path: string) {
  return lstat(path, { bigint: true }).catch(error => {
    if (error.code !== 'ENOENT') throw error
    return undefined
  })
}

function contains(root: string, path: string): boolean {
  const rel = relative(root, path)
  return rel !== '..' && !rel.startsWith('..' + sep) && !isAbsolute(rel)
}

async function stamp(path: string) {
  const file = await info(path)
  if (!file?.isFile()) throw new Error(`Unsafe model file: ${path}`)
  return [file.dev, file.ino, file.size, file.ctimeNs, file.mtimeNs].join('/')
}

async function modelFiles(source: string, ocr: boolean): Promise<string[]> {
  const entries = await readdir(source, { withFileTypes: true })
  const names = entries.filter(e => e.isFile()).map(e => e.name)
  if (ocr) return names.filter(name => ocrFile.test(name))
  const direct = names.filter(name => weights.test(name))
  const nested = entries.some(e => e.isDirectory() && e.name === 'onnx')
    ? (await readdir(join(source, 'onnx'), { withFileTypes: true }))
        .filter(e => e.isFile() && weights.test(e.name)).map(e => join('onnx', e.name))
    : []
  // Support the original flat model.onnx layout and namespaced transformers
  // caches. Never move a directory simply because it is below the cache root.
  if (!names.includes('model.onnx') && !(names.includes('config.json') && [...direct, ...nested].some(name => name.endsWith('.onnx')))) return []
  return [...names.filter(name => sidecar.test(name)), ...direct, ...nested]
}

/** Copy only recognized artifacts, switch the durable pointer, then remove
 * unchanged originals one file at a time. A crash can leave two good copies. */
export async function migrateModelFiles(from: string, to: string, commit: () => Promise<void>, warn: (message: string) => void): Promise<number> {
  for (const path of [from, to]) {
    if (dirname(path) === path || relative(homedir(), path) === '') throw new Error('Choose a dedicated model cache directory')
    const dir = await info(path)
    if (dir && !dir.isDirectory()) throw new Error('Cache roots must be real directories')
  }
  await mkdir(to, { recursive: true })
  if (!await info(from)) { await commit(); return 0 }
  const [root, target] = await Promise.all([realpath(from), realpath(to)])
  if (!relative(root, target)) { await commit(); return 0 }

  const files: Array<{ source: string; dest: string; signature: string }> = []
  const models: string[] = []
  async function visit(model: string, depth: number) {
    const path = join(root, model)
    if (contains(path, target)) return
    const entries = await modelFiles(path, model === 'ocr')
    if (entries.length) {
      const dest = join(target, model)
      if (contains(dest, root) || await info(dest)) throw new Error(`Model destination already exists or overlaps: ${model}`)
      models.push(model)
      for (const name of entries) {
        const source = join(path, name)
        files.push({ source, dest: join(dest, name), signature: await stamp(source) })
      }
    } else if (depth === 1) {
      for (const entry of await readdir(path, { withFileTypes: true })) {
        if (entry.isDirectory() && !entry.name.startsWith('.')) await visit(join(model, entry.name), 2)
      }
    }
  }
  for (const entry of await readdir(root, { withFileTypes: true })) {
    if (entry.isDirectory() && !entry.name.startsWith('.')) await visit(entry.name, 1)
    if (entry.name === registry) {
      const source = join(root, registry)
      files.push({ source, dest: join(target, registry), signature: await stamp(source) })
    }
  }
  const created: string[] = []
  const copied: string[] = []
  const parents = new Set<string>()
  try {
    for (const file of files) {
      let dir = target
      for (const segment of relative(target, dirname(file.dest)).split(sep).filter(Boolean)) {
        dir = join(dir, segment)
        const current = await info(dir)
        if (!current) { await mkdir(dir); created.push(dir) }
        else if (!current.isDirectory()) throw new Error('Unsafe directory in model destination')
      }
      if (await realpath(file.source) !== file.source || await stamp(file.source) !== file.signature) throw new Error('Model source changed during migration')
      await copyFile(file.source, file.dest, constants.COPYFILE_EXCL)
      copied.push(file.dest)
    }
    for (const file of files) if (await stamp(file.source) !== file.signature) throw new Error('Model changed during migration')
    await commit()
  } catch (error) {
    for (const dest of copied) await unlink(dest).catch(() => {})
    for (const dir of created.reverse()) await rmdir(dir).catch(() => {})
    throw error
  }
  for (const { source, signature } of files) {
    try {
      if (await realpath(source) !== source || await stamp(source) !== signature) throw new Error('changed')
      await unlink(source)
      for (let dir = dirname(source); dir !== root; dir = dirname(dir)) parents.add(dir)
    } catch { warn(`Retained source file after model migration: ${source}`) }
  }
  for (const dir of [...parents].sort((a, b) => b.length - a.length)) await rmdir(dir).catch(() => {})
  return models.length
}
