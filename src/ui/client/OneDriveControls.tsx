import type React from 'react'
import { useEffect, useRef, useState } from 'react'
import type { OneDriveStatus, OneDriveSyncResult } from '../../knowledge/onedrive.js'
import type { KnowledgeApi } from './api.js'
import type { KnowledgeKey, Translate } from './locales.js'
import { C, style } from './theme.js'

const labels = {
  created: 'oneDriveCreated', updated: 'oneDriveUpdated', unchanged: 'oneDriveUnchanged',
  removed: 'oneDriveRemoved', skipped: 'oneDriveSkipped', failed: 'oneDriveFailed',
} as const satisfies Record<Exclude<keyof OneDriveSyncResult, 'elapsedMs'>, KnowledgeKey>

export function OneDriveControls({ api, t, paused, refresh, select }: {
  api: KnowledgeApi
  t: Translate
  paused: boolean
  refresh(): Promise<void>
  select(baseId: string): Promise<void>
}): React.JSX.Element | null {
  const [status, setStatus] = useState<OneDriveStatus>()
  const [signInUrl, setSignInUrl] = useState('')
  const [path, setPath] = useState('')
  const [busy, setBusy] = useState(false)
  const [disconnecting, setDisconnecting] = useState(false)
  const [error, setError] = useState('')
  const [result, setResult] = useState<OneDriveSyncResult>()
  // Ignore stale polling while a command changes the connection.
  const command = useRef(0)
  const lastBase = useRef<string | undefined>(undefined)
  const run = async (work: () => Promise<void>) => {
    const current = ++command.current
    setBusy(true)
    setError('')
    try { await work() } catch (failure) {
      if (command.current === current) setError(failure instanceof Error ? failure.message : String(failure))
    } finally {
      if (command.current === current) setBusy(false)
    }
  }

  useEffect(() => {
    if (typeof api.oneDriveStatus !== 'function') return
    const controller = new AbortController()
    let timer: ReturnType<typeof setTimeout> | undefined
    const poll = async (): Promise<void> => {
      const current = command.current
      try {
        const next = await api.oneDriveStatus(controller.signal)
        if (controller.signal.aborted || current !== command.current) return
        setStatus(next)
        if (next.phase !== 'authorizing') setSignInUrl('')
        if (lastBase.current && !next.baseId) await refresh()
        lastBase.current = next.baseId
      } catch {
        // Regular panel authentication and reconnect behavior owns session errors.
      } finally {
        if (!controller.signal.aborted) timer = setTimeout(() => { void poll() }, 3000)
      }
    }
    void poll()
    return () => { controller.abort(); if (timer !== undefined) clearTimeout(timer) }
  }, [api, refresh])

  if (!status?.enabled) return null
  const waiting = status.phase === 'authorizing'
  const accountLabel = t(status.kind === 'personal' ? 'oneDrivePersonal' : 'oneDriveBusiness')
  return (
    <details style={{ margin: '4px 0 10px', color: C.text }}>
      <summary style={{ cursor: 'pointer', marginBottom: 6 }}>{t('oneDriveFolder')}</summary>
      <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'flex-start', gap: 6 }}>
        {status.phase === 'idle' && (
          <button type="button" disabled={busy} onClick={() => void run(async () => {
            const current = command.current
            const start = await api.oneDriveStart()
            if (current !== command.current) return
            const target = new URL(start.url)
            if (target.protocol !== 'https:' || target.username || target.password || target.hash) {
              throw new Error('Invalid OneDrive sign-in URL')
            }
            setStatus({ enabled: true, phase: 'authorizing' })
            setSignInUrl(target.href)
          })}>{t('oneDriveConnect')}</button>
        )}
        {waiting && (signInUrl
          ? <a href={signInUrl} target="_blank" rel="noopener noreferrer">{t('oneDriveAuthorize')}</a>
          : <span role="status">{t('oneDriveWaiting')}</span>)}
        {status.kind && <span>{status.account ? `${status.account} · ${accountLabel}` : accountLabel}</span>}
        {status.phase === 'connected' && (
          <form style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }} onSubmit={event => {
            event.preventDefault()
            void run(async () => {
              const current = command.current
              const next = await api.oneDrivePreview(path)
              if (current !== command.current) return
              setStatus(next)
            })
          }}>
            <input aria-label={t('oneDrivePath')} placeholder={t('oneDrivePath')} style={style.input} value={path}
              maxLength={1024} onChange={event => setPath(event.target.value)} disabled={busy} />
            <button type="submit" disabled={busy || !path.trim()}>{t('oneDrivePreview')}</button>
          </form>
        )}
        {status.folder && <span style={{ overflowWrap: 'anywhere' }}>{status.folder}</span>}
        {status.phase === 'connected' && status.folder && (
          <button type="button" disabled={busy} onClick={() => void run(async () => {
            const current = command.current
            const next = await api.oneDriveBind()
            if (current !== command.current) return
            setStatus(next)
            lastBase.current = next.baseId
            await refresh()
            if (current !== command.current) return
            if (next.baseId) await select(next.baseId)
          })}>{t('oneDriveConfirm')}</button>
        )}
        {status.phase === 'bound' && (
          <button type="button" disabled={busy || status.syncing || paused} onClick={() => void run(async () => {
            const current = command.current
            setResult(undefined)
            const next = await api.oneDriveSync()
            if (current !== command.current) return
            setResult(next)
            await refresh()
            if (current !== command.current) return
            if (status.baseId) await select(status.baseId)
          })}>{t(status.syncing || busy ? 'oneDriveSyncing' : 'oneDriveSync')}</button>
        )}
        {status.phase !== 'idle' && (
          <button type="button" disabled={disconnecting} onClick={() => {
            setDisconnecting(true)
            void run(async () => {
              const current = command.current
              try {
                await api.oneDriveDisconnect()
                if (current !== command.current) return
                setStatus({ enabled: true, phase: 'idle' })
                setSignInUrl('')
                setResult(undefined)
                lastBase.current = undefined
                await refresh()
              } finally {
                setDisconnecting(false)
              }
            })
          }}>{t('oneDriveDisconnect')}</button>
        )}
        {result && <span role="status">{Object.entries(labels).map(([name, label]) =>
          `${result[name as keyof typeof labels]} ${t(label)}`).join(' · ')} · ${(result.elapsedMs / 1000).toFixed(1)} s</span>}
        {error && <span role="alert" style={{ color: C.danger }}>{error}</span>}
      </div>
    </details>
  )
}
