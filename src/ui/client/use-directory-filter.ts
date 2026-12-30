import { useDeferredValue, useEffect, useMemo } from 'react'
import type { DocumentSummary } from './api.js'
import { lastPage, PAGE_SIZE } from './PageControls.js'
import { DOCUMENT_ROW_HEIGHT } from './theme.js'

const EMPTY: DocumentSummary[] = []
const GROUP_SIZE = 10

/** One immutable directory snapshot owns its folded fields. Keep the three
 * fields separate so a match can never straddle a title and a file name. */
function directoryFilter(rows: DocumentSummary[]) {
  const titles: string[] = []
  const files: string[] = []
  const urls: string[] = []
  function prepare(end: number): void {
    for (let i = titles.length; i < end; i++) {
      const row = rows[i]
      titles.push(row.title.toLowerCase())
      files.push(row.fileName?.toLowerCase() ?? '')
      urls.push(row.url?.toLowerCase() ?? '')
    }
  }
  return {
    warm(): () => void {
      if (rows.length < 2000) return () => {}
      // Give paint, wheel and input events a turn even on a cold six-figure
      // directory. A new snapshot cancels the outstanding slice.
      const step = (): void => {
        const until = performance.now() + 3
        do {
          prepare(Math.min(rows.length, titles.length + 256))
        } while (titles.length < rows.length && performance.now() < until)
        if (titles.length < rows.length) timer = window.setTimeout(step, 0)
      }
      let timer = window.setTimeout(step, 0)
      return () => window.clearTimeout(timer)
    },
    match(term: string): DocumentSummary[] {
      if (!term) return rows
      // Even an input before the first slice sees complete, ordered results.
      const ready = titles.length
      return rows.filter((row, i) => i < ready
        ? titles[i].includes(term) || files[i].includes(term) || urls[i].includes(term)
        : row.title.toLowerCase().includes(term) || row.fileName?.toLowerCase().includes(term)
          || row.url?.toLowerCase().includes(term))
    },
  }
}

export function useDirectoryPage(directory: DocumentSummary[] | undefined, query: string, requestedPage: number,
  remote?: { page: number; count: number; query: string } | null) {
  const filter = useMemo(() => directoryFilter(directory ?? EMPTY), [directory])
  useEffect(() => filter.warm(), [filter])
  const term = (remote?.query ?? query).trim().toLowerCase()
  const paged = !!remote
  const matches = useMemo(() => filter.match(paged ? '' : term), [filter, paged, term])
  const page = remote?.page ?? Math.min(requestedPage, lastPage(matches.length))
  const view = useMemo(() => ({
    page, term, rows: paged ? matches : matches.slice(page * PAGE_SIZE, (page + 1) * PAGE_SIZE),
  }), [page, term, matches, paged])
  const previous = useDeferredValue(view)
  const rowGroups = useMemo(() => {
    // Only defer changed, offscreen DOM on explicit navigation. A poll
    // must never replace a row under the pointer with a spacer.
    const navigating = previous.page !== page || previous.term !== term
    const firstScreen = navigating ? Math.max(20, Math.ceil(window.innerHeight / DOCUMENT_ROW_HEIGHT) + 2) : PAGE_SIZE
    const blocks = []
    for (let i = 0; i < view.rows.length; i += GROUP_SIZE) {
      const rows = view.rows.slice(i, i + GROUP_SIZE)
      const defer = i >= firstScreen && rows.some((doc, j) => doc !== previous.rows[i + j])
      blocks.push({ height: rows.length * DOCUMENT_ROW_HEIGHT, rows: defer ? null : rows })
    }
    return blocks
  }, [page, term, view, previous])
  // Counts and bulk selection always describe the full current page.
  return { page, count: remote?.count ?? matches.length, renderedDocuments: view.rows, rowGroups }
}
