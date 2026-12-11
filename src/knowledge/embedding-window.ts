/**
 * Keep several bounded dispatches available to a pull-based worker pool.
 * Completing an independent dispatch can release another without waiting for
 * the slowest device. Each slice has exactly one owner, even after a provider
 * lowers its request cap. A failed dispatch stops new claims and drains peers
 * before the caller can publish or discard a candidate generation.
 */
export async function runEmbeddingWindow(
  total: number,
  size: number,
  concurrency: number,
  dispatch: (start: number, end: number) => Promise<void>,
  reduce: (error: unknown, count: number) => number,
): Promise<void> {
  let next = 0
  let limit = size
  let stopped = false
  const worker = async (): Promise<void> => {
    try {
      while (!stopped && next < total) {
        let start = next
        const stop = next = Math.min(total, start + limit)
        while (!stopped && start < stop) {
          const end = Math.min(stop, start + limit)
          try {
            await dispatch(start, end)
            start = end
          } catch (error) {
            const smaller = reduce(error, end - start)
            if (smaller < 1 || smaller >= end - start) throw error
            limit = Math.min(limit, smaller)
          }
        }
      }
    } catch (error) { stopped = true; throw error }
  }
  const workers = Math.min(concurrency, Math.ceil(total / size))
  const settled = await Promise.allSettled(Array.from({ length: workers }, worker))
  const failure = settled.find(result => result.status === 'rejected')
  if (failure !== undefined) throw failure.reason
}
