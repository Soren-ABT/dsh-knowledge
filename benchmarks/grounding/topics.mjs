// A separate development library for unprompted, everyday questions.
// Only the approved Markdown files are imported. All grading stays offline.
import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'

async function rows(file) {
  return (await readFile(new URL(file, import.meta.url), 'utf8')).trim().split(/\r?\n/).slice(1).map(row => row.split('\t'))
}

export async function topicInventory() {
  const [manifest, questions] = await Promise.all([rows('articles.tsv'), rows('topics.tsv')])
  const files = new Map()
  for (const [title, file, sha256] of manifest) {
    if (!title || files.has(title) || /[\\/:]/.test(title) || !file.startsWith(title + ' — ') ||
        !/^ — \d+\.md$/.test(file.slice(title.length)) || !/^[\da-f]{64}$/.test(sha256))
      throw Error('Invalid article in the topic inventory')
    files.set(title, { file, sha256 })
  }
  const cases = questions.map(([id, question, expected, ...pairs]) => {
    if (!question || !expected || !pairs.length || pairs.length % 2) throw Error('Incomplete rubric for ' + id)
    const sources = []
    for (let i = 0; i < pairs.length; i += 2) {
      const item = files.get(pairs[i])
      if (!item || !pairs[i + 1]) throw Error('Unknown reference for ' + id)
      sources.push({ file: item.file, locator: pairs[i + 1] })
    }
    return { id, question, expected, sources }
  })
  return { articles: [...files.values()], cases }
}

export async function verifyArticles(path) {
  const { articles, cases } = await topicInventory()
  for (const { file, sha256 } of articles) {
    const bytes = await readFile(join(path, file))
    if (createHash('sha256').update(bytes).digest('hex') !== sha256)
      throw Error('Article changed. Check the edition before scoring ' + file)
    const text = bytes.toString('utf8').replace(/\s+/gu, ' ')
    for (const { id, sources } of cases) {
      for (const source of sources) {
        if (source.file === file && !text.includes(source.locator)) throw Error('Missing reference for ' + id)
      }
    }
  }
  return { articles, cases }
}
