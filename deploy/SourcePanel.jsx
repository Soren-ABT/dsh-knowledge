import { useEffect, useRef, useState } from 'react'
import { parseOriginalSourceUrl } from '../src/knowledge/citations.ts'
import {
  KnowledgeOriginal,
  KnowledgeSource,
  SOURCE_CSS,
  ViewerLocale,
} from '../src/ui/client/source-viewer.tsx'
import { watchSession } from '../src/ui/client/session-events.ts'

// The standalone panel has no Harness sidebar host. Use the same two viewers
// in a native dialog and leave modified clicks to the browser.
export function SourcePanel({ t }) {
  const dialog = useRef(null)
  const [params, open] = useState(null)
  const [original, showOriginal] = useState(false)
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
      const link = event.target.closest?.('a[href]')
      if (!link || link.hasAttribute('data-knowledge-source-external')) return
      const target = parseOriginalSourceUrl(link.href, location.origin)
      if (!target?.chunkId) return
      event.preventDefault()
      showOriginal(false)
      open({ href: link.href, title: link.textContent.trim() })
      if (!dialog.current.open) dialog.current.showModal()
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
  const View = original ? KnowledgeOriginal : KnowledgeSource
  return (
    <dialog
      ref={dialog}
      aria-label={t('viewerSource')}
      onClose={() => open(null)}
      className="knowledge-reader"
    >
      <style>{SOURCE_CSS}</style>
      <header>
        <button aria-pressed={!original} onClick={() => showOriginal(false)}>
          {t('viewerSource')}
        </button>
        <button aria-pressed={original} onClick={() => showOriginal(true)}>
          {t('viewerOriginal')}
        </button>
        <button style={{ marginInlineStart: 'auto' }} onClick={() => dialog.current.close()}>
          {t('close')}
        </button>
      </header>
      {params && (
        <section>
          <ViewerLocale.Provider value={t}>
            <View useTabInfo={() => ({ tab: { navigation: { params } } })} />
          </ViewerLocale.Provider>
        </section>
      )}
    </dialog>
  )
}
