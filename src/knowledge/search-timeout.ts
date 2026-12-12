/** Client budgets allow the indexer to return ranked hits and status even
 * when an optional provider uses its entire inference budget. */
export const SEARCH_TIMEOUT_MS = 60_000
export const SEARCH_RESPONSE_MS = SEARCH_TIMEOUT_MS + 5_000
