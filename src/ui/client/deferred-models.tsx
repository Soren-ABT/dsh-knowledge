import { useEffect, useState, type JSX } from 'react'
import type { LocalModelsSectionProps } from './LocalModelsSection.js'
import { style } from './theme.js'

// The build supplies the package-local require.async binding inside the
// DSH factory. Do not construct a URL, prefetch, or retain any slot props.
type Models = typeof import('./LocalModelsSection.js')
declare function loadKnowledgeModels(): Promise<Models>

let ready: Models | undefined
let pending: Promise<Models> | undefined
function models(): Promise<Models> {
  if (ready) return Promise.resolve(ready)
  return pending ??= Promise.resolve().then(() => loadKnowledgeModels()).then(value => {
    if (typeof value?.LocalModelsSection !== 'function') throw new Error('Missing local model settings')
    return ready = value
  }).finally(() => { pending = undefined })
}

export function LocalModelsSection(props: LocalModelsSectionProps): JSX.Element {
  const [module, setModule] = useState(ready)
  const [failed, setFailed] = useState(false)
  const [attempt, setAttempt] = useState(0)
  useEffect(() => {
    if (module) return
    let live = true
    void models().then(value => { if (live) setModule(value) }, () => { if (live) setFailed(true) })
    return () => { live = false }
  }, [module, attempt])
  if (module) return <module.LocalModelsSection {...props} />
  return <div style={{ padding: 16 }}>
    {failed ? <>
      <p role="alert">{props.t('failedModelSettings')}</p>
      <button type="button" className="kb-btn" style={style.button}
        onClick={() => { setFailed(false); setAttempt(n => n + 1) }}>{props.t('localModelRetry')}</button>
    </> : <p role="status">{props.t('loadingModelSettings')}</p>}
  </div>
}
