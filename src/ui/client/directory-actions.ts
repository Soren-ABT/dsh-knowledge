/** Optional directory capabilities of the DSH desktop and web clients. */
export interface DirectoryActions {
  pickDirectory?: () => Promise<string | null>
  openPath?: (path: string) => Promise<void>
  canOpenPath?: () => Promise<boolean>
}

interface DirectoryServices {
  nativePicker?: unknown
  uiWorkspace?: unknown
  desktopFiles?: unknown
}

type Method = (...args: unknown[]) => unknown

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && (typeof value === 'object' || typeof value === 'function')
    ? value as Record<string, unknown>
    : undefined
}

function method(owner: unknown, name: string): Method | undefined {
  const value = record(owner)?.[name]
  return typeof value === 'function' ? (value as Method).bind(owner) : undefined
}

/** DSH RemoteResult uses ok/value/error directly. */
function remoteValue(response: unknown): unknown {
  const result = record(response)
  if (result?.ok === true) return result.value
  if (result?.ok === false) {
    const message = record(result.error)?.message
    throw new Error(typeof message === 'string' ? message : typeof result.error === 'string' ? result.error : 'DSH directory operation failed')
  }
  throw new Error('DSH returned an invalid directory operation response')
}

/** Root slot props are cached by the DSH renderer. Keep capability reads and
 * retained callbacks (including the picker passed to MinerU) current without
 * invoking a service until the user actually performs the operation. */
function liveDirectoryActions(resolve: () => DirectoryServices): DirectoryActions {
  const current = () => createDirectoryActions(resolve())
  const pickDirectory = async (): Promise<string | null> => {
    const pick = current().pickDirectory
    if (pick === undefined) throw new Error('DSH directory picker is unavailable')
    return pick()
  }
  const openPath = async (path: string): Promise<void> => {
    const open = current().openPath
    if (open === undefined) throw new Error('DSH directory opener is unavailable')
    await open(path)
  }
  const canOpenPath = async (): Promise<boolean> => {
    const canOpen = current().canOpenPath
    return canOpen === undefined ? false : canOpen()
  }
  const actions: DirectoryActions = {}
  Object.defineProperties(actions, {
    pickDirectory: {
      enumerable: true,
      get: () => current().pickDirectory === undefined ? undefined : pickDirectory,
    },
    openPath: {
      enumerable: true,
      get: () => current().openPath === undefined ? undefined : openPath,
    },
    canOpenPath: {
      enumerable: true,
      get: () => current().canOpenPath === undefined ? undefined : canOpenPath,
    },
  })
  return actions
}

/** Preserve the desktop picker window owner and the receiving service's this.
 * A resolver additionally follows service registration and replacement after
 * slot props have been cached; static service snapshots retain their behavior. */
export function createDirectoryActions(services: DirectoryServices | (() => DirectoryServices)): DirectoryActions {
  if (typeof services === 'function') return liveDirectoryActions(services)
  const actions: DirectoryActions = {}
  const pick = method(services.nativePicker, 'pick')
    ?? method(services.uiWorkspace, 'pickDirectory')
  if (pick !== undefined) {
    actions.pickDirectory = async () => {
      const path = await pick()
      if (path === null || path === '') return null
      if (typeof path === 'string') return path
      throw new Error('DSH directory picker returned an invalid path')
    }
  }

  const open = method(services.desktopFiles, 'open')
  const canOpen = method(services.desktopFiles, 'canOpen')
  if (open !== undefined && canOpen !== undefined) {
    actions.canOpenPath = async () => {
      const available = remoteValue(await canOpen())
      if (typeof available !== 'boolean') throw new Error('DSH returned an invalid directory capability response')
      return available
    }
    actions.openPath = async (path) => {
      const result = record(remoteValue(await open({ path })))
      if (result?.opened !== true) throw new Error('DSH did not open the directory')
    }
  }
  return actions
}
