import { SourcePanel } from './SourcePanel.jsx'
import { useState, useEffect, useRef } from 'react'
import { createRoot } from 'react-dom/client'
import { watchSession } from '../src/ui/client/session-events.ts'
import { KnowledgePanel } from '../src/ui/client/KnowledgeSection.tsx'
import { KnowledgeApi } from '../src/ui/client/api.ts'
import { createKnowledgePanelStore } from '../src/ui/client/panel-store.ts'
import { en, zh } from '../src/ui/client/locales.ts'

const DEFAULT_SOURCE_URL = 'https://github.com/Soren-ABT/dsh-knowledge'

const store = createKnowledgePanelStore()
const api = new KnowledgeApi()
const labels = navigator.language.startsWith('zh') ? zh : en
const t = (key) => labels[key] ?? key

async function fetchAuthStatus() {
  if (typeof api.authStatus === 'function') return api.authStatus()
  const response = await fetch('/knowledge/auth/status', {
    credentials: 'same-origin',
    cache: 'no-store',
  }).catch(() => null)
  if (!response?.ok) return null
  const data = await response.json().catch(() => null)
  return data?.value ?? null
}

function resolveSourceUrl(rootEl) {
  const configured = rootEl?.dataset?.sourceUrl?.trim()
  if (configured && /^https?:\/\//i.test(configured)) return configured
  return DEFAULT_SOURCE_URL
}

function SourceFooter({ sourceUrl }) {
  return (
    <footer className="agpl-source-footer" role="contentinfo" data-agpl-footer="portal">
      <span>Licensed under GNU AGPL-3.0.</span>
      <a href={sourceUrl} target="_blank" rel="noopener noreferrer">
        Corresponding Source
      </a>
    </footer>
  )
}

function Infrastructure() {
  const generation = useRef(0)
  const [allowed, setAllowed] = useState(false)
  const [info, setInfo] = useState(null)
  const [error, setError] = useState(false)
  useEffect(() => {
    let active = true
    async function load() {
      const revision = ++generation.current
      const status = await fetchAuthStatus().catch(() => null)
      if (!active || revision !== generation.current) return
      const canView = Boolean(status?.signedIn && status.mode !== 'none' && status.canConfigure)
      setAllowed(canView)
      if (!canView) setInfo(null)
    }
    const stop = store.subscribe(() => void load())
    const stopSession = watchSession(() => {
      setAllowed(false)
      setInfo(null)
      void load()
    })
    void load()
    return () => {
      active = false
      stop()
      stopSession()
    }
  }, [])
  async function refresh() {
    setError(false)
    const revision = ++generation.current
    const response = await fetch('/knowledge/infrastructure').catch(() => null)
    const data = response?.ok ? await response.json().catch(() => null) : null
    if (revision !== generation.current) return
    setInfo(data)
    setError(!data)
  }
  if (!allowed) return null
  return (
    <>
      <button onClick={refresh}>{info ? 'Refresh infrastructure' : 'Infrastructure'}</button>
      {error && (
        <p role="alert">Infrastructure status unavailable. Check your sign-in and server settings.</p>
      )}
      {info && (
        <section>
          <h2>Infrastructure</h2>
          <p>Change service addresses and trust settings with the deployment CLI.</p>
          <dl>
            {Object.entries(info)
              .filter(([key]) => key !== 'workers')
              .map(([key, value]) => (
                <div
                  key={key}
                  style={{
                    display: 'flex',
                    justifyContent: 'space-between',
                    borderBottom: '1px solid #8884',
                    padding: '6px 0',
                  }}
                >
                  <dt>
                    {{ kb: 'Knowledge', readyWorkers: 'Ready workers' }[key] ??
                      key[0].toUpperCase() + key.slice(1)}
                  </dt>
                  <dd>{String(value)}</dd>
                </div>
              ))}
          </dl>
          {info.workers?.map((w, i) => (
            <p key={i}>
              {w.model} · {w.state} · {w.active} of {w.slots} slots busy
            </p>
          ))}
        </section>
      )}
    </>
  )
}

const rootEl = document.getElementById('root')
const sourceUrl = resolveSourceUrl(rootEl)
// Replace static fallback footer once React mounts so the footer stays single and always visible.
document.querySelector('footer[data-agpl-footer="static"]')?.remove()

store.open()
createRoot(rootEl).render(
  <>
    <main>
      <h1>{t('nav')}</h1>
      <p>Manage libraries, indexing and source documents.</p>
      <button type="button" onClick={() => store.open()}>
        Open Knowledge
      </button>
      <Infrastructure />
    </main>
    <KnowledgePanel api={api} store={store} t={t} />
    <SourcePanel t={t} />
    <SourceFooter sourceUrl={sourceUrl} />
  </>,
)

// A top-level visit from the employee gateway returns to chat only after
// a real KB login. Avoid a redirect loop when the operator has not mapped
// this reader to a workspace.
if (location.search === '?next=chat') {
  const openChat = async () => {
    const status = await fetchAuthStatus()
    if (!status?.signedIn) return window.setTimeout(() => void openChat().catch(showFailure), 1500)
    const workspace = await fetch('/knowledge/workspace', {
      method: 'POST',
      headers: { 'x-dsh-knowledge-management': '1' },
    })
    if (!workspace.ok || !(await fetch('/_workspace', { redirect: 'error' })).ok) return showFailure()
    location.replace('/')
  }
  function showFailure() {
    const notice = document.createElement('div')
    notice.setAttribute('role', 'alert')
    notice.style.cssText =
      'position:fixed;bottom:48px;left:12px;z-index:2147483647;background:Canvas;color:CanvasText;padding:12px;border:1px solid;border-radius:8px'
    notice.textContent = 'Chat workspace unavailable. Check your session or contact your administrator.'
    document.body.append(notice)
  }
  void openChat().catch(showFailure)
}
