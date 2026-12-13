import type { KnowledgeService } from '../knowledge/index.js'
import { requireBaseEnabled } from './tool-access.js'

export const pageParameters = {
  offset: { type: 'number' as const, description: 'Zero-based position. Use nextOffset to continue.' },
  limit: { type: 'number' as const, description: 'Maximum entries, 1–100. Defaults to 40.' },
}

interface PageOptions { offset?: number; limit?: number }
function paging(args: PageOptions) {
  const offset = args.offset ?? 0, limit = args.limit ?? 40
  if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(limit) || limit < 1 || limit > 100) throw new Error('Invalid offset or limit (1–100)')
  return { offset, limit }
}
function label(value: string) { return value.length > 280 ? value.slice(0, 278).replace(/[\uD800-\uDBFF]$/, '') + '…' : value }
function inventoryPage<T>(rows: T[], totalItems: number, offset: number) {
  let used = 0
  const page: T[] = []
  for (const row of rows) {
    const size = JSON.stringify(row).length
    if (page.length && used + size > 12_000) break
    page.push(row)
    used += size
  }
  const next = offset + page.length
  return { page, totalItems, ...(page.length && next < totalItems ? { nextOffset: next } : {}) }
}

export function libraryPage(knowledge: KnowledgeService, args: PageOptions & { baseId?: string }) {
  const { offset, limit } = paging(args)
  if (args.baseId !== undefined) {
    requireBaseEnabled(knowledge, args.baseId)
    const { rows, totalItems } = knowledge.modelInventory(args.baseId, offset, limit, true)
    const { page: nodes, ...meta } = inventoryPage(rows.map(r => ({ depth: r.depth, docId: r.id, title: label(r.title), type: r.sourceType, status: r.status })), totalItems, offset)
    return { baseId: args.baseId, nodes, ...meta }
  }
  const visible = knowledge.resolveInvocationScope().enabled.filter(base => knowledge.baseVisibleToService(base.id))
  const summaries = knowledge.listBases(visible.slice(offset, offset + limit).map(base => base.id), true)
  const { page: bases, ...meta } = inventoryPage(summaries.map(base => ({
    id: base.id, name: label(base.name), description: label(base.description), documentCount: base.documentCount, chunkCount: base.chunkCount,
  })), visible.length, offset)
  return { bases, ...meta }
}

export function documentPage(knowledge: KnowledgeService, args: PageOptions & { baseId: string }, includePaths: boolean) {
  requireBaseEnabled(knowledge, args.baseId)
  const { offset, limit } = paging(args)
  const { rows, totalItems } = knowledge.modelInventory(args.baseId, offset, limit, false)
  const { page: documents, ...meta } = inventoryPage(rows.map(({ id, title, chunkCount, charCount, sourceType, sourcePath }) => ({
    id, title: label(title), chunkCount, charCount, sourceType, ...(includePaths && sourcePath && { sourcePath: label(sourcePath) }),
  })), totalItems, offset)
  return { documents, ...meta }
}
