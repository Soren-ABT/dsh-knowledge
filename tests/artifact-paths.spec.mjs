import { describe, expect, it } from 'vitest'
import { absoluteSource, disallowedArtifact, portableBundle, portableSource } from '../scripts/artifact-paths.mjs'

describe('package source names and runtime allowlist', () => {
  it.each(['/srv/checkout/private/pkg.js', 'file:///opt/other/pkg.js', 'D:\\repo\\lib\\pkg.js', 'file:///D:/repo/pkg.js',
    '\\\\windows\\share\\pkg.js', '/Users/Some Dev/checkout/pkg.js'])('scrubs source names, bundle comments and CommonJS module names for %s', source => {
    const result = portableSource(source)
    expect(result).toMatch(/^external\/[\da-f]{12}\/pkg\.js$/)
    expect(absoluteSource(result)).toBe(false)
    const bundle = '  // ' + source + '\n  ' + JSON.stringify(source) + '(exports, module) {\n'
    const scrubbed = '  // ' + result + '\n  ' + JSON.stringify(result) + '(exports, module) {\n'
    expect(portableBundle(bundle)).toBe(scrubbed)
    expect(portableBundle(scrubbed)).toBe(scrubbed)
  })
  it('leaves real module-relative sources and string literals alone', () => {
    expect(portableSource('../../src/tool/index.ts')).toBe('../../src/tool/index.ts')
    const js = '// src/tool/index.ts\nconst url = "/api/hello"\nconst text = "file:///var/data"'
    expect(portableBundle(js)).toBe(js)
  })
  it('excludes private benchmark copies and credentials even beside shipped scripts', () => {
    const allowed = new Set(['scripts/compare-hardware.py', 'scripts/eval-rag.example.json',
      'benchmarks/corpus/en-api.md', 'benchmarks/questions.json', 'scripts/secret.json', 'benchmarks/report.sqlite'])
    for (const file of ['benchmarks/report.sqlite', 'benchmarks/questions-copy.json', 'benchmarks/raw.md',
      'scripts/secret.json', 'scripts/raw.db-shm', 'scripts/profile.jsonl', 'scripts/private.mjs', 'shared/private.mjs']) {
      expect(disallowedArtifact(file, allowed)).toBe(true)
    }
    for (const file of [...allowed].slice(0, 4)) expect(disallowedArtifact(file, allowed)).toBe(false)
  })
  it('ships the declared embedding manifest and rejects lookalike files', () => {
    const file = 'scripts/embedding-generation.json'
    const local = 'scripts/embedding-generation.local.json'
    const allowed = new Set([file, local])
    expect(disallowedArtifact(file, allowed)).toBe(false)
    expect(disallowedArtifact(file, new Set())).toBe(true)
    expect(disallowedArtifact(local, allowed)).toBe(true)
  })
  it('ships only the individual public documents and screenshots', () => {
    const allowed = new Set(['docs/USAGE.md', 'docs/screenshots/settings.png'])
    for (const file of allowed) expect(disallowedArtifact(file, allowed)).toBe(false)
    for (const file of ['docs/private.md', 'docs/releases/draft.md', 'docs/screenshots/local.png', 'docs/screenshots/local.jpeg']) {
      expect(disallowedArtifact(file, allowed)).toBe(true)
    }
  })
  it('rejects stale runtimes and interpreter caches in both scripts and bundles', () => {
    const allowed = new Set(['lib/index.js', 'lib/runtime/embed/cuda_embed.py'])
    for (const path of ['lib/runtime/abandoned.js', 'lib/knowledge/old.mjs', 'scripts/__pycache__/dump', 'scripts/demo.pyc', 'lib/old.js.map']) {
      expect(disallowedArtifact(path, allowed)).toBe(true)
    }
    for (const path of [...allowed, 'lib/types/knowledge/test.d.ts', 'lib/types/test.d.ts.map']) {
      expect(disallowedArtifact(path, allowed)).toBe(false)
    }
  })
})
