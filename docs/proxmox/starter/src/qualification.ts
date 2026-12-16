// Offline completeness check only. Passing this check cannot validate the underlying observations.
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

export function cases(matrix: string, tasks: string) {
  const rows = [
    ...matrix.matchAll(
      /^\| (D\d\d) \| (lab|hardware|tenant|review|browser|deferred) \| (.+?) \| (.+?) \|$/gm,
    ),
  ]
  const ids = [...tasks.matchAll(/^- \[[ x]\] \*\*(D\d\d)\*\*/gm)].map((m) => m[1])
  if (
    rows.length !== 30 ||
    ids.length !== 30 ||
    rows.some((m, i) => m[1] !== ids[i] || ids[i] !== 'D' + String(i + 1).padStart(2, '0'))
  )
    throw new Error('Expected one ordered case and task per ID D01 through D30')
  return rows.map((m) => ({ id: m[1]!, environment: m[2]!, exercise: m[3]!, pass: m[4]! }))
}

export function missing(
  matrix: ReturnType<typeof cases>,
  revision: string,
  receipts: unknown,
): string[] {
  if (!/^[0-9a-f]{40}$/.test(revision) || !Array.isArray(receipts))
    throw new Error('Invalid revision or receipts')
  const required = new Map(
    matrix.filter((r) => r.environment !== 'deferred').map((r) => [r.id, r.environment]),
  )
  const seen = new Set<string>()
  for (const row of receipts) {
    if (!row || typeof row.id !== 'string' || seen.has(row.id) || !required.has(row.id))
      throw new Error('Duplicate or unknown ID')
    seen.add(row.id)
    if (row.result !== 'pass' || row.revision !== revision || row.environment !== required.get(row.id))
      continue
    if (
      [row.observed, row.reviewer, row.artifact].every(
        (v) => typeof v === 'string' && v.trim().length > 0,
      )
    )
      required.delete(row.id)
  }
  return [...required.keys()]
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const read = (name: string) => readFileSync(new URL('../../' + name, import.meta.url), 'utf8')
  const matrix = cases(read('ACCEPTANCE.md'), read('TODO.md'))
  const [revision, path] = process.argv.slice(2)
  if (!revision && !path) {
    for (const row of matrix) console.log(row.id, row.environment, row.exercise)
  } else {
    if (!revision || !path) throw new Error('Supply both full revision SHA and local receipts.json')
    const gap = missing(matrix, revision, JSON.parse(readFileSync(path, 'utf8')))
    console.log('Missing or non-passing evidence:', gap.join(', ') || 'none')
    console.log(
      'Completeness only. Verify observations and artifacts manually. D28 and D29 are deferred.',
    )
    if (gap.length) process.exitCode = 1
  }
}
