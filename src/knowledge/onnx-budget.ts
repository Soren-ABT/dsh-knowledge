import { availableParallelism } from 'node:os'
import { nativeState } from './native-scope.js'

// These processes may all run together. Divide the host budget before
// dispatch so each native session doesn't allocate a full CPU pool.
const pools = 3 // bulk embedding, query embedding and reranking
class CpuBudget { reserve = 4 }

export function setOnnxCpuReserve(reserve = 4): void {
  nativeState(CpuBudget).reserve = reserve
}

export function onnxPoolThreads(cores = availableParallelism()): number {
  const budget = cores - nativeState(CpuBudget).reserve
  return Math.max(1, Math.min(256, Math.floor(budget / pools)))
}
