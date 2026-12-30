import { useEffect, useRef, useState } from 'react'
import { watchSession } from '../src/ui/client/session-events.ts'

const DOCUMENT_LINK_RE = /^\/knowledge\/documents\/([^/]+)\/(raw|chunks|text-window|citation-view)$/

function parseDocumentSourceUrl(href, origin) {
  let url
  try {
    url = new URL(href, origin)
  } catch {
    return null
  }
  if (url.origin !== origin) return null
  const match = DOCUMENT_LINK_RE.exec(url.pathname)
  if (!match) return null
  const docId = decodeURIComponent(match[1])
  const chunkId = url.searchParams.get('chunkId') ?? url.searchParams.get('chunk') ?? undefined
  return { docId, chunkId, href: url.href }
}

// The standalone panel has no Harness sidebar host. Display document passages
// and original raw sources inside a native dialog, leaving modified clicks to the browser.
export function SourcePanel({ t }) {
  const dialog = useRef(null)
  const [target, setTarget] = useState(null)
  const [original, showOriginal] = useState(false)
  const [chunks, setChunks] = useState([])
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState(null)

  useEffect(() => {
    const click = (event) => {
      if (
        event.defaultPrevented ||
        event.button !== 0 ||
        event.ctrlKey ||
        event.metaKey ||
        event.altKey ||
        event.shiftKey
      )
        return
      const link = event.target?.closest?.('a[href]')
      if (!link || link.hasAttribute('data-knowledge-source-external')) return
      const parsed = parseDocumentSourceUrl(link.href, location.origin)
      if (!parsed) return
      event.preventDefault()
      showOriginal(false)
      setTarget({ ...parsed, title: link.textContent?.trim() || parsed.docId })
      if (!dialog.current?.open) dialog.current?.showModal()
    }
    document.addEventListener('click', click, true)
    const stop = watchSession(() => {
      if (dialog.current?.open) dialog.current.close()
    })
    return () => {
      document.removeEventListener('click', click, true)
      stop()
    }
  }, [])

  useEffect(() => {
    if (!target) {
      setChunks([])
      setError(null)
      return
    }
    const controller = new AbortController()
    setLoading(true)
    setError(null)
    fetch(`/knowledge/documents/${encodeURIComponent(target.docId)}/chunks`, {
      credentials: 'same-origin',
      signal: controller.signal,
    })
      .then((res) => (res.ok ? res.json() : Promise.reject(new Error('HTTP ' + res.status))))
      .then((data) => {
        const list = Array.isArray(data?.value) ? data.value : Array.isArray(data) ? data : []
        setChunks(list)
      })
      .catch((err) => {
        if (!controller.signal.aborted) setError(err.message || 'Unable to load source')
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false)
      })
    return () => controller.abort()
  }, [target])

  const labelSource = t('viewerSource') === 'viewerSource' ? 'Source' : t('viewerSource')
  const labelOriginal = t('viewerOriginal') === 'viewerOriginal' ? 'Original' : t('viewerOriginal')
  const rawUrl = target ? `/knowledge/documents/${encodeURIComponent(target.docId)}/raw?inline=1` : ''

  return (
    <dialog
      ref={dialog}
      aria-label={labelSource}
      onClose={() => setTarget(null)}
      className="knowledge-reader"
    >
      <header>
        <button type="button" aria-pressed={!original} onClick={() => showOriginal(false)}>
          {labelSource}
        </button>
        <button type="button" aria-pressed={original} onClick={() => showOriginal(true)}>
          {labelOriginal}
        </button>
        <button
          type="button"
          style={{ marginInlineStart: 'auto' }}
          onClick={() => dialog.current?.close()}
        >
          {t('close')}
        </button>
      </header>
      {target && (
        <section>
          <h3>{target.title}</h3>
          {original ? (
            <iframe
              title={target.title}
              src={rawUrl}
              sandbox=""
              style={{ width: '100%', height: '75vh', border: '1px solid #8884', borderRadius: 6 }}
            />
          ) : loading ? (
            <p>Loading…</p>
          ) : error ? (
            <p role="alert">{error}</p>
          ) : (
            chunks.map((chunk) => (
              <article
                key={chunk.id ?? chunk.index}
                data-highlighted={target.chunkId && chunk.id === target.chunkId ? 'true' : undefined}
                style={{
                  padding: '8px 10px',
                  marginBottom: 8,
                  borderRadius: 6,
                  border: '1px solid #8884',
                  background: target.chunkId && chunk.id === target.chunkId ? '#245ccd22' : undefined,
                }}
              >
                <pre style={{ whiteSpace: 'pre-wrap', margin: 0, fontFamily: 'inherit' }}>{chunk.text}</pre>
              </article>
            ))
          )}
        </section>
      )}
    </dialog>
  )
}
