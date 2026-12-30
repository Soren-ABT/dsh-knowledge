import { type JSX, useState } from 'react'
import type { BaseSourceInfo, DirectoryScanProgress } from './api.js'
import { DirectorySyncControls } from './DirectorySyncControls.js'
import { IconDoc, IconFolderOpen, IconLink, IconPencil } from './icons.js'
import type { Translate } from './locales.js'

const glyphs = { directory: IconFolderOpen, file: IconDoc, url: IconLink, text: IconPencil, sharepoint: IconLink }

/** The host supplies a sample of root sources, not a complete inventory. */
export function SourceSummary({ sources, scans, busy, canBind = true, canSync = true, t, onBind, onScan, onInterval }: {
  sources: BaseSourceInfo[]
  scans: DirectoryScanProgress[]
  busy: boolean
  canBind?: boolean
  canSync?: boolean
  t: Translate
  onBind: (source: BaseSourceInfo) => void
  onScan: (id: string) => void
  onInterval: (id: string, minutes: number) => void
}): JSX.Element | null {
  const [expanded, setExpanded] = useState(false)
  if (!sources.length) return null
  const primary = sources.find(source => source.kind === 'directory') ?? sources[0]
  const other = sources.filter(source => source !== primary && (expanded ||
    source.lastDirectorySync?.failed || source.lastDirectorySync?.error))
  return (
    <div className="kb-sources">
      {[primary, ...other].map(source => {
        const Icon = glyphs[source.kind]
        const text = source.kind === 'text' && source.text === 'node' ? t('tabText') : source.text
        const bound = Boolean(source.bound ?? source.sourcePath !== undefined)
        const name = !expanded && source.sourcePath ? text.split(/[\\/]/).filter(Boolean).pop() || text : text
        const details = sources.length > 1 || source.kind === 'directory' || bound || text.length > 32
        return (
          <div className="kb-source" key={source.sourceId}>
            {source === primary && details ? (
              <button type="button" className="kb-row kb-source-toggle" aria-expanded={expanded}
                aria-label={`${t('sourceDetails')} · ${text}`} title={text} onClick={() => setExpanded(value => !value)}>
                <Icon size={14} />
                <span>{name}</span>
                <svg width="12" height="12" viewBox="0 0 12 12" fill="none" aria-hidden="true">
                  <path d="m3 4.5 3 3 3-3" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" />
                </svg>
              </button>
            ) : (
              <span className="kb-source-label"><Icon size={14} /><span>{text}</span></span>
            )}
            {source.kind === 'directory' ? (
              <DirectorySyncControls source={source} busy={busy} expanded={expanded}
                canBind={canBind} canSchedule={canBind} canSync={canSync} t={t}
                scanning={scans.some(scan => scan.sourceId === source.sourceId)}
                onScan={() => onScan(source.sourceId)} onBind={() => onBind(source)}
                onInterval={minutes => onInterval(source.sourceId, minutes)} />
            ) : canBind && bound && (
              <button type="button" className="kb-row kb-source-action" disabled={busy}
                aria-label={`${t('sourcePathEdit')}: ${text}`} onClick={() => onBind(source)}>{t('sourcePathEdit')}</button>
            )}
          </div>
        )
      })}
    </div>
  )
}
