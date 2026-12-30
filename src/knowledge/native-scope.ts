import { AsyncLocalStorage } from 'node:async_hooks'

/** Cordis can hand callers different proxies for the same service. The
 * symbol field on the service keeps its worker identity stable through them. */
export const nativeOwner = Symbol('knowledge.nativeOwner')
export type NativeOwner = Map<object, unknown>
const current = new AsyncLocalStorage<NativeOwner>()
const standalone: NativeOwner = new Map()

/** Bare module clients have a standalone runtime. Service mounts own theirs. */
export function nativeState<T>(factory: new () => T): T {
  const scope = current.getStore() ?? standalone
  if (!scope.has(factory)) scope.set(factory, new factory())
  return scope.get(factory) as T
}

export function withNativeOwner<T>(owner: NativeOwner, work: () => T): T {
  return owner === current.getStore() ? work() : current.run(owner, work)
}

/** EventEmitter and AbortSignal listeners execute in the emitter's context.
 * Capture only this plugin's worker owner when installing a callback. */
export function keepNativeOwner<A extends unknown[], R>(callback: (...args: A) => R): (...args: A) => R {
  const owner = current.getStore() ?? standalone
  return (...args) => withNativeOwner(owner, () => callback(...args))
}

/** Wrap public entry points as well as the host's symbol-keyed startup hook.
 * Internal calls take the fast path. Promises, timers and spawned worker
 * callbacks inherit the calling mount across the asynchronous pipeline. */
export function scopeNativeMethods(prototype: object): void {
  for (const key of Reflect.ownKeys(prototype)) {
    if (key === 'constructor') continue
    const descriptor = Object.getOwnPropertyDescriptor(prototype, key)!
    const wrap = (fn: (...args: unknown[]) => unknown) => function(this: { [nativeOwner]?: NativeOwner }, ...args: unknown[]) {
      const owner = this?.[nativeOwner]
      return !owner || owner === current.getStore()
        ? Reflect.apply(fn, this, args)
        : current.run(owner, () => Reflect.apply(fn, this, args))
    }
    if (typeof descriptor.value === 'function') descriptor.value = wrap(descriptor.value)
    if (descriptor.get) descriptor.get = wrap(descriptor.get)
    if (descriptor.set) descriptor.set = wrap(descriptor.set)
    Object.defineProperty(prototype, key, descriptor)
  }
}
