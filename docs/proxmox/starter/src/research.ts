export type Job = {
  run: string
  placement: 'indexer' | 'harness'
  phase: 'pending' | 'active' | 'suspended' | 'cancelled' | 'complete' | 'partial' | 'failed'
  steps: number
}
export type Action =
  'confirm' | 'cancel' | 'step' | 'graceExpired' | 'resume' | 'complete' | 'deadline' | 'fail'
export const maxSteps = 16
export const deadlineMs = 300_000

// Pure transition example. The adapter owns authentication, clock, idempotency,
// transactional usage writes and delivery. Never run a model in this reducer.
export function advance(job: Job, action: Action): { job: Job; credit: 0 | 1; ordinary: boolean } {
  const result = (phase: Job['phase'], steps = job.steps, ordinary = false) => ({
    job: { ...job, phase, steps },
    credit: (phase === 'complete' && job.phase !== 'complete' ? 1 : 0) as 0 | 1,
    ordinary,
  })
  if (job.phase === 'pending') {
    if (action === 'confirm') return result('active')
    if (action === 'cancel') return result('cancelled', 0, true)
    if (action === 'fail' || action === 'deadline') return result('failed')
    return result('pending')
  }
  if (job.phase !== 'active' && job.phase !== 'suspended') return result(job.phase)
  if (action === 'cancel') return result('cancelled')
  if (action === 'fail') return result('failed')
  if (action === 'deadline') return result('partial')
  if (job.phase === 'suspended') return result(action === 'resume' ? 'active' : 'suspended')
  if (action === 'graceExpired' && job.placement === 'harness') return result('suspended')
  if (action === 'step')
    return job.steps >= maxSteps ? result('partial') : result('active', job.steps + 1)
  return result(action === 'complete' ? 'complete' : 'active')
}
