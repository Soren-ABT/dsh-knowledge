// Installed per snapshot on the private in-memory handle or the
// read-only SQLite worker. A query keeps its normalized float32 input.
export function registerVectorScore(db, query) {
  let sum = 0
  for (const x of query) sum += x * x
  const magnitude = Math.sqrt(sum)
  db.function('knowledge_vector_score', bytes => {
    if (!bytes || bytes.byteLength !== query.byteLength) return 0
    const aligned = bytes.byteOffset % 4 ? Uint8Array.from(bytes) : bytes
    const vector = new Float32Array(aligned.buffer, aligned.byteOffset, query.length)
    let dot = 0, squares = 0
    for (let i = 0; i < query.length; i++) { dot += query[i] * vector[i]; squares += vector[i] * vector[i] }
    const score = dot / (magnitude * Math.sqrt(squares))
    return Number.isFinite(score) ? Math.max(0, Math.min(1, score)) : 0
  })
}
