import { type CSSProperties, useEffect, useState } from 'react'
import type { ResearchPage, ResearchRun, ResearchTotals } from '../../knowledge/research-work.js'
import type { KnowledgeApi } from './api.js'
import type { Translate } from './locales.js'
import { C, style } from './theme.js'
import { usageTableHead, usageTableHeadRight, usageTableCell, usageTableCellRight } from './usage-table.js'

type Props = { api: KnowledgeApi; t: Translate }
const labels = ['workMinutes', 'workSteps', 'workQueue', 'workBusy', 'workCalls',
  'workInput', 'workOutput', 'workTotal', 'workToken', 'workRate'] as const
const outcomes = { complete: 'workComplete', partial: 'workPartial',
  cancelled: 'workCancelled', unavailable: 'workUnavailable' } as const
const minutes = (ms?: number | null) => ms == null ? '—' : (ms / 60_000).toFixed(2)
const table: CSSProperties = { width: '100%', borderCollapse: 'collapse', fontSize: 12, whiteSpace: 'nowrap', marginBottom: 12 }

function headings(t: Translate) {
  return labels.map(key => <th scope="col" key={key} style={usageTableHeadRight}>{t(key)}</th>)
}

function measurements(row: ResearchTotals | ResearchRun) {
  const cells = [
    minutes(row.elapsedMs), row.reservedSteps?.toLocaleString(), minutes(row.queueMs), minutes(row.inferenceMs),
    [row.meteredCalls, row.calls].join(' / '), row.inputTokens?.toLocaleString(), row.outputTokens?.toLocaleString(),
    row.totalTokens?.toLocaleString(), row.minutesPerToken?.toPrecision(3), row.tokensPerSecond?.toFixed(2),
  ]
  return cells.map((value, i) => <td key={labels[i]} style={usageTableCellRight}>{value ?? '—'}</td>)
}

function RunHistory({ api, t, user, close }: Props & { user: string; close: () => void }) {
  const [cursors, setCursors] = useState<string[]>([])
  const [page, setPage] = useState<ResearchPage | 'error'>()
  const cursor = cursors.at(-1)
  useEffect(() => {
    const controller = new AbortController()
    void api.researchRuns(user, cursor, controller.signal).then(
      result => { if (!controller.signal.aborted) setPage(result) },
      () => { if (!controller.signal.aborted) setPage('error') },
    )
    return () => controller.abort()
  }, [api, user, cursor])

  function navigate(next: string[]) {
    setPage(undefined)
    setCursors(next)
  }
  const older = page && page !== 'error' ? page.next : undefined
  return <section style={{ marginBottom: 16 }}>
    <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 8 }}>
      <strong>{user}</strong>
      {cursor && <button type="button" style={style.ghostButton} onClick={() => navigate(cursors.slice(0, -1))}>{t('workNewer')}</button>}
      {older && <button type="button" style={style.ghostButton} onClick={() => navigate([...cursors, older])}>{t('workOlder')}</button>}
      <button type="button" style={style.ghostButton} onClick={close}>{t('close')}</button>
    </div>
    {!page ? <div role="status">{t('usageLoading')}</div> : page === 'error' ?
      <div role="alert">{t('usageLoadFailed')}</div> : !page.items.length ?
        <div>{t('usageEmpty')}</div> :
        <table style={table} aria-label={user}>
          <thead><tr>
            <th scope="col" style={usageTableHead}>{t('workStarted')}</th>
            <th scope="col" style={usageTableHead}>{t('status')}</th>
            <th scope="col" style={usageTableHeadRight}>{t('workCredits')}</th>
            {headings(t)}
          </tr></thead>
          <tbody>{page.items.map(run => <tr key={run.id}>
            <td style={usageTableCell}>{new Date(run.startedAt).toLocaleString()}</td>
            <td style={usageTableCell}>{t(outcomes[run.outcome])}</td>
            <td style={usageTableCellRight}>{run.outcome === 'complete' ? 1 : 0}</td>
            {measurements(run)}
          </tr>)}</tbody>
        </table>}
  </section>
}

export function ResearchUsage({ api, t, rows }: Props & { rows: ResearchTotals[] }) {
  const [selected, setSelected] = useState<string>()
  const current = rows.find(row => row.userId === selected)
  return <>
    <p style={{ color: C.muted, fontSize: 12 }}>{t('workHint')}</p>
    <table style={table}>
      <thead><tr>
        <th scope="col" style={usageTableHead}>{t('usageUser')}</th>
        <th scope="col" style={usageTableHeadRight}>{t('workOutcomes')}</th>
        <th scope="col" style={usageTableHeadRight}>{t('workCredit')}</th>
        {headings(t)}
      </tr></thead>
      <tbody>{rows.map(row => <tr key={row.userId}>
        <td style={usageTableCell}>
          {typeof api.researchRuns === 'function' ? <button type="button" style={{ ...style.ghostButton, color: C.accent }} title={t('workHistory')}
            aria-expanded={selected === row.userId}
            onClick={() => setSelected(selected === row.userId ? undefined : row.userId)}>{row.userId}</button> : row.userId}
        </td>
        <td style={usageTableCellRight}>{[row.completed, row.partial, row.cancelled, row.unavailable].join(' / ')}</td>
        <td style={usageTableCellRight}>{row.minutesPerCredit?.toFixed(2) ?? '—'}</td>
        {measurements(row)}
      </tr>)}</tbody>
    </table>
    {current && typeof api.researchRuns === 'function' &&
      <RunHistory key={current.userId + '/' + current.lastAt} user={current.userId} api={api} t={t} close={() => setSelected(undefined)} />}
  </>
}
