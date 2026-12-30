import { estimateContextTokens } from '../knowledge/context-protocol.js'
import { snapSliceEnd, snapSliceStart } from '../knowledge/text-safety.js'

export const INVENTORY_TOKENS = 2048
export const offsetParameter = {
  type: 'number', description: 'Zero-based row offset for native display only. Structured results stay complete.',
} as const

export function inventoryOffset(offset = 0): number {
  if (!Number.isSafeInteger(offset) || offset < 0) throw new Error('offset must be a non-negative safe integer')
  return offset
}

/** Keep filenames and path suffixes. Slice before normalizing so a malformed
 * title cannot make rendering one row proportional to the entire import. */
export function inventoryLabel(value: string, limit = 240): string {
  const tail = Math.floor(limit / 3)
  const text = value.length <= limit ? value
    : value.slice(0, snapSliceEnd(value, limit - tail - 1)) + '…' + value.slice(snapSliceStart(value, value.length - tail))
  return text.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069]+/g, ' ')
    .replace(/\[(?=id=|source=|depth=|continue with offset=|end of list)/gi, '［')
}

export function outlineIndent(depth: number): string {
  return Number.isInteger(depth) && depth >= 0 && depth <= 8 ? '  '.repeat(depth) : '[depth=' + depth + '] '
}

/** Render only the requested page, never mapping earlier or remaining rows.
 * Separate rounded estimates overcount by at most one token per addition.
 * Reserve the exact continuation on every step so no displayed row is lost. */
export function inventoryPage<T>(
  rows: readonly T[], offset: number | undefined, empty: string,
  describe: (row: T) => { label: string; id: string },
): string {
  const start = inventoryOffset(offset)
  if (rows.length === 0) return empty
  if (start >= rows.length) return '[end of list, ' + rows.length + ' total]'
  const lines: string[] = []
  let used = 0
  let continuation = ''
  for (let index = start; index < rows.length; index++) {
    const { label, id } = describe(rows[index])
    const next = index + 1
    const more = next < rows.length ? '\n[continue with offset=' + next + ' of ' + rows.length + ']' : ''
    const available = INVENTORY_TOKENS - estimateContextTokens(more)
    const prefix = index === start ? '' : '\n'
    // Normal IDs are UUIDs. Never present a partial imported identifier as
    // a valid locator, even if the ID alone exceeds the entire page budget.
    const locator = id.length > INVENTORY_TOKENS * 4 ? '' : '[id=' + id + ']'
    let line = prefix + label + ' ' + locator
    if (locator && /[\u0000-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069\[\]]/.test(id)) {
      line = prefix + '[row ' + index + ' unsafe ID, see structured result]'
    }
    let cost = estimateContextTokens(line)
    if (!locator || cost > available) {
      line = locator && estimateContextTokens('… ' + locator) <= available ? prefix + '… ' + locator
        : prefix + '[row ' + index + ' ID too long to display, see structured result]'
      cost = estimateContextTokens(line)
    }
    if (used + cost > available) break
    lines.push(line)
    used += cost
    continuation = more
  }
  return lines.join('') + continuation
}
