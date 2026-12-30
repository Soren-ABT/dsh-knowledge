import { useEffect, useRef, useState } from 'react'
import type { JSX } from 'react'
import type { KnowledgeApi, KnowledgeNotification } from './api.js'
import type { Translate } from './locales.js'
import { listenForEscape } from './panel-escape.js'
import { C, style } from './theme.js'

/** Personal notices stay accessible even after an upload row disappears. */
export function NotificationInbox({ api, t, revision }: { api: KnowledgeApi; t: Translate; revision: unknown }): JSX.Element {
  const root = useRef<HTMLDivElement>(null)
  const popup = useRef<HTMLDivElement>(null)
  const [open, setOpen] = useState(false)
  const [notes, setNotes] = useState<KnowledgeNotification[]>([])
  const [error, setError] = useState('')
  const [loading, setLoading] = useState(false)
  const generation = useRef(0)
  useEffect(() => {
    const current = ++generation.current
    setLoading(true)
    void api.notifications().then(list => {
      if (current !== generation.current) return
      setNotes(list)
      setError('')
    }).catch(e => {
      if (current === generation.current) setError(String(e))
    }).finally(() => {
      if (current === generation.current) setLoading(false)
    })
    return () => { generation.current++ }
  }, [api, revision, open])
  useEffect(() => {
    if (!open) return
    const close = () => setOpen(false)
    const escape = listenForEscape(popup.current, close)
    const outside = (e: MouseEvent) => { if (!root.current?.contains(e.target as Node)) close() }
    document.addEventListener('mousedown', outside)
    return () => { escape?.(); document.removeEventListener('mousedown', outside) }
  }, [open])
  const read = async (id: string) => {
    try {
      await api.markNotificationRead(id)
      setNotes(list => list.map(n => n.id === id ? { ...n, read: true } : n))
    } catch (e) { setError(String(e)) }
  }
  const count = notes.filter(n => !n.read).length
  return <div ref={root} style={{ position: 'relative' }}>
    <button type="button" aria-expanded={open} onClick={() => setOpen(v => !v)} style={{ ...style.button, fontSize: 12 }}>
      {t('personalNotices')}{count > 0 ? ` (${count})` : ''}
    </button>
    {open && <div ref={popup} data-kb-popup="" style={{ position: 'absolute', right: 0, top: '100%', zIndex: 300,
      background: C.overlay, color: C.text, maxHeight: '50vh', overflow: 'auto', width: 'min(330px, 64vw)',
      borderRadius: 10, border: `1px solid ${C.border}`, padding: 10, fontSize: 12 }}>
      {error && <div role="alert">{error}</div>}
      {!notes.length && !error && (loading ? t('processing') : t('emptyNotices'))}
      {notes.map(note => <button key={note.id} type="button" disabled={note.read || loading}
        onClick={() => void read(note.id)} style={{ display: 'block', width: '100%', padding: 8,
          whiteSpace: 'normal', overflowWrap: 'anywhere', textAlign: 'left', color: C.text, border: 0,
          background: note.read ? 'transparent' : 'rgba(37,99,235,.08)' }}>
        <strong>{note.title}</strong><br />{note.body}<br />
        <small style={{ color: C.muted }}>{new Date(note.at).toLocaleString()}</small>
      </button>)}
    </div>}
  </div>
}
