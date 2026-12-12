import { build } from 'esbuild'
import { expect, it } from 'vitest'

it('keeps the service startup imports free of circular dependencies', async () => {
  const root = 'src/knowledge/index.ts'
  const { metafile: { inputs } } = await build({
    entryPoints: [root], bundle: true, format: 'esm', platform: 'node', packages: 'external', write: false, metafile: true,
  })
  const visited = new Set<string>()
  const path = new Set<string>()
  function visit(file: string): void {
    if (path.has(file)) throw new Error([...path, file].join(' -> '))
    if (visited.has(file)) return
    visited.add(file)
    path.add(file)
    for (const edge of inputs[file]!.imports) {
      if (!edge.external && edge.kind === 'import-statement') visit(edge.path)
    }
    path.delete(file)
  }
  visit(root)
  expect(visited.has('src/knowledge/http.ts')).toBe(true)
})
