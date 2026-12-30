export function claimForOcr(path: string, signal: AbortSignal): Promise<() => void>
export function ocrRequested(path: string): boolean
export function tryInference(path: string): (() => void) | undefined
