import { describe, expect, it, vi } from 'vitest'
import { createDirectoryActions } from '../src/ui/client/directory-actions.js'

describe('host directory actions (#42)', () => {
  it('uses the native picker before uiWorkspace and preserves its receiver', async () => {
    const nativePicker = { path: 'C:\\native', pick: vi.fn(async function (this: { path: string }) { return this.path }) }
    const uiWorkspace = { pickDirectory: vi.fn(async () => 'C:\\ui') }
    const actions = createDirectoryActions({ nativePicker, uiWorkspace })

    await expect(actions.pickDirectory?.()).resolves.toBe('C:\\native')
    expect(nativePicker.pick).toHaveBeenCalledOnce()
    expect(uiWorkspace.pickDirectory).not.toHaveBeenCalled()
  })

  it('uses uiWorkspace on DSH 0.4', async () => {
    const uiWorkspace = { path: 'D:\\models', pickDirectory: vi.fn(async function (this: { path: string }) { return this.path }) }
    const actions = createDirectoryActions({ nativePicker: { pick: true }, uiWorkspace })

    await expect(actions.pickDirectory?.()).resolves.toBe('D:\\models')
    expect(actions.openPath).toBeUndefined()
    expect(actions.canOpenPath).toBeUndefined()
  })

  it.each([null, ''])('keeps a canceled picker result (%j) and does not invoke another picker', async value => {
    const nativePicker = { pick: vi.fn(async () => value) }
    const uiWorkspace = { pickDirectory: vi.fn(async () => 'C:\\unexpected') }
    const actions = createDirectoryActions({ nativePicker, uiWorkspace })

    await expect(actions.pickDirectory?.()).resolves.toBeNull()
    expect(uiWorkspace.pickDirectory).not.toHaveBeenCalled()
  })

  it('propagates picker errors without retrying a lower priority service', async () => {
    const nativePicker = { pick: vi.fn(async () => { throw new Error('native dialog failed') }) }
    const uiWorkspace = { pickDirectory: vi.fn() }
    const actions = createDirectoryActions({ nativePicker, uiWorkspace })

    await expect(actions.pickDirectory?.()).rejects.toThrow('native dialog failed')
    expect(uiWorkspace.pickDirectory).not.toHaveBeenCalled()
  })

  it.each([undefined, {}, [], 42, true])('rejects an invalid picker response: %j', async value => {
    const actions = createDirectoryActions({ uiWorkspace: { pickDirectory: async () => value } })

    await expect(actions.pickDirectory?.()).rejects.toThrow(/directory|picker|path|目录/i)
  })

  it('opens paths through the desktopFiles contract and preserves its receiver', async () => {
    const desktopFiles = {
      available: true,
      requests: [] as Array<{ path: string }>,
      async canOpen(this: { available: boolean }) { return { ok: true, value: this.available } },
      async open(this: { requests: Array<{ path: string }> }, request: { path: string }) {
        this.requests.push(request)
        return { ok: true, value: { opened: true } }
      },
    }
    const actions = createDirectoryActions({ desktopFiles })

    await expect(actions.canOpenPath?.()).resolves.toBe(true)
    await expect(actions.openPath?.('E:\\cache with spaces')).resolves.toBeUndefined()
    expect(desktopFiles.requests).toEqual([{ path: 'E:\\cache with spaces' }])
    desktopFiles.available = false
    await expect(actions.canOpenPath?.()).resolves.toBe(false)
  })

  it('reports host errors from the desktopFiles response', async () => {
    const actions = createDirectoryActions({
      desktopFiles: {
        open: async () => ({ ok: false, error: { code: 'permission_denied', message: 'directory is not accessible' } }),
        canOpen: async () => ({ ok: false, error: { code: 'unavailable', message: 'shell is unavailable' } }),
      },
    })

    await expect(actions.openPath?.('C:\\cache')).rejects.toThrow('directory is not accessible')
    await expect(actions.canOpenPath?.()).rejects.toThrow('shell is unavailable')
  })

  it('requires the capability check as well as the opener', () => {
    const actions = createDirectoryActions({ desktopFiles: { open: vi.fn() } })
    expect(actions.canOpenPath).toBeUndefined()
    expect(actions.openPath).toBeUndefined()
  })

  it.each([{}, { desktopFiles: {} }, { uiWorkspace: { pickDirectory: 'not callable' }, desktopFiles: { open: false } }, { nativePicker: [], uiWorkspace: null, desktopFiles: null }])('does not expose nonexistent methods for incomplete services: %j', services => {
    const actions = createDirectoryActions(services)

    expect(actions.pickDirectory).toBeUndefined()
    expect(actions.openPath).toBeUndefined()
    expect(actions.canOpenPath).toBeUndefined()
  })

  it('keeps picker-only and opener-only environments usable independently', async () => {
    const pickOnly = createDirectoryActions({ uiWorkspace: { pickDirectory: async () => 'C:\\picked' } })
    const openOnly = createDirectoryActions({ desktopFiles: {
      open: async () => ({ ok: true, value: { opened: true } }),
      canOpen: async () => ({ ok: true, value: true }),
    } })

    await expect(pickOnly.pickDirectory?.()).resolves.toBe('C:\\picked')
    expect(pickOnly.openPath).toBeUndefined()
    expect(openOnly.pickDirectory).toBeUndefined()
    await expect(openOnly.canOpenPath?.()).resolves.toBe(true)
    await expect(openOnly.openPath?.('C:\\cache')).resolves.toBeUndefined()
  })

  it('discovers later capabilities on the same actions object supplied by a service resolver', async () => {
    const services: Record<string, unknown> = {}
    const actions = createDirectoryActions(() => services)
    expect(actions.pickDirectory).toBeUndefined()
    expect(actions.openPath).toBeUndefined()
    expect(actions.canOpenPath).toBeUndefined()

    services.uiWorkspace = { pickDirectory: async () => 'D:\\late-models' }
    services.desktopFiles = {
      canOpen: async () => ({ ok: true, value: true }),
      open: vi.fn(async () => ({ ok: true, value: { opened: true } })),
    }
    await expect(actions.pickDirectory?.()).resolves.toBe('D:\\late-models')
    await expect(actions.canOpenPath?.()).resolves.toBe(true)
    await expect(actions.openPath?.('D:\\late-cache')).resolves.toBeUndefined()
  })

  it('keeps retained picker callbacks current across withdrawal, replacement and cancellation', async () => {
    const firstPicker = { pick: vi.fn(async () => 'C:\\first') }
    const workspacePicker = { pickDirectory: vi.fn(async () => 'C:\\workspace') }
    const services: Record<string, unknown> = { nativePicker: firstPicker, uiWorkspace: workspacePicker }
    const actions = createDirectoryActions(() => services)
    const retainedPicker = actions.pickDirectory!
    expect(actions.pickDirectory).toBe(retainedPicker)
    await expect(retainedPicker()).resolves.toBe('C:\\first')

    const replacement = { pick: vi.fn(async (): Promise<string | null> => null) }
    services.nativePicker = replacement
    await expect(retainedPicker()).resolves.toBeNull()
    expect(firstPicker.pick).toHaveBeenCalledOnce()
    expect(workspacePicker.pickDirectory).not.toHaveBeenCalled()

    replacement.pick.mockRejectedValueOnce(new Error('current picker failed'))
    await expect(retainedPicker()).rejects.toThrow('current picker failed')
    expect(workspacePicker.pickDirectory).not.toHaveBeenCalled()
    delete services.nativePicker
    await expect(retainedPicker()).resolves.toBe('C:\\workspace')
    delete services.uiWorkspace
    expect(actions.pickDirectory).toBeUndefined()
    await expect(retainedPicker()).rejects.toThrow(/picker.*unavailable/i)
  })

  it('updates retained opener callbacks without retrying a failed current Remote operation', async () => {
    const original = { canOpen: vi.fn(), open: vi.fn() }
    const services: Record<string, unknown> = { desktopFiles: original }
    const actions = createDirectoryActions(() => services)
    const retainedOpen = actions.openPath!
    const retainedCanOpen = actions.canOpenPath!
    expect(actions.openPath).toBe(retainedOpen)
    expect(actions.canOpenPath).toBe(retainedCanOpen)

    const replacement = {
      canOpen: vi.fn(async () => ({ ok: true, value: false })),
      open: vi.fn(async () => ({ ok: false, error: { message: 'current host refused the path' } })),
    }
    services.desktopFiles = replacement
    await expect(retainedCanOpen()).resolves.toBe(false)
    await expect(retainedOpen('D:\\cache')).rejects.toThrow('current host refused the path')
    expect(original.open).not.toHaveBeenCalled()

    delete services.desktopFiles
    expect(actions.openPath).toBeUndefined()
    expect(actions.canOpenPath).toBeUndefined()
    await expect(retainedCanOpen()).resolves.toBe(false)
    await expect(retainedOpen('C:\\gone')).rejects.toThrow(/opener.*unavailable/i)
  })

  it('ignores removed namespaces even when they expose similarly named methods', () => {
    const open = vi.fn()
    const services = { uiWorkspace: {}, remote: { session: { openWorkspacePath: open } }, workspaces: { openPath: open } }
    const actions = createDirectoryActions(services)
    expect(actions.openPath).toBeUndefined()
    expect(actions.canOpenPath).toBeUndefined()
    expect(open).not.toHaveBeenCalled()
  })

  it('does not accept a wrapped result, malformed capability, or an unopened path as success', async () => {
    const desktopFiles = {
      open: vi.fn(async (): Promise<unknown> => ({ result: { ok: true, value: { opened: true } } })),
      canOpen: vi.fn(async (): Promise<unknown> => ({ ok: true, value: 'true' })),
    }
    const actions = createDirectoryActions({ desktopFiles })
    await expect(actions.openPath?.('C:\\cache')).rejects.toThrow(/invalid.*response/i)
    await expect(actions.canOpenPath?.()).rejects.toThrow(/invalid.*capability/i)
    desktopFiles.open.mockResolvedValueOnce({ ok: true, value: { opened: false } })
    await expect(actions.openPath?.('C:\\cache')).rejects.toThrow(/did not open/i)
  })
})
