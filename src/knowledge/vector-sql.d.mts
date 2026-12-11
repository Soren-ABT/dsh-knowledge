import type { DatabaseSync } from 'node:sqlite'
export function registerVectorScore(db: DatabaseSync, query: Float32Array): void
