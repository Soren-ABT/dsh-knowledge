import { createHash } from 'node:crypto'

/** esbuild source names may belong to a different OS or checkout. */
export function absoluteSource(source) {
  return /^(?:file:\/+|(?:[A-Za-z]:)?[\\/])/i.test(source)
}

export function portableSource(source) {
  if (!absoluteSource(source)) return source
  const leaf = source.split(/[\\/]/).at(-1)?.split(/[?#]/)[0] || 'module'
  const id = createHash('sha256').update(source).digest('hex').slice(0, 12)
  return `external/${id}/${leaf}`
}

// Touch esbuild's module markers only. Ordinary code, regexes and URL
// literals can contain slashes, including legitimate absolute URL paths.
export function portableBundle(bundle) {
  return bundle
    .replace(/^([ \t]*\/\/[ \t]+)([^\r\n]+)$/gm, (line, prefix, path) => absoluteSource(path) ? prefix + portableSource(path) : line)
    .replace(/^([ \t]*)("(?:[^"\\\r\n]|\\.)+")(?=\([^\r\n]*\) \{)/gm, (line, indent, quoted) => {
      const name = JSON.parse(quoted)
      return absoluteSource(name) ? indent + JSON.stringify(portableSource(name)) : line
    })
}

export function disallowedArtifact(path, allowed) {
  if (/(?:^|\/)__pycache__(?:\/|$)|\.py[co]$/i.test(path)) return true
  if (/(?:^|\/)\.{1,2}(?:\/|$)|\.(?:sqlite3?|db)(?:-wal|-shm|-journal)?$/i.test(path)) return true
  if (path.startsWith('docs/') || path.startsWith('shared/')) return !allowed.has(path)
  if (path.startsWith('benchmarks/') || path.startsWith('scripts/')) {
    if (!allowed.has(path)) return true
    if (/\.json$/i.test(path)) return !/^(?:benchmarks\/(?:baseline|questions|corpus\/manifest)|scripts\/(?:embedding-generation|eval-(?:questions|rag)\.example))\.json$/.test(path)
  }
  return path.startsWith('lib/') && !allowed.has(path) &&
    !/^lib\/types\/(?:[\w.-]+\/)*[\w.-]+\.d\.ts(?:\.map)?$/.test(path)
}
