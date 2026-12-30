import { useRef, useState } from 'react'
import { Button } from '@deepseek-ai/dsh-client-ui-primitives'
import type { Translate } from './locales.js'

interface Pending {
  kind: string
  key: string
  review?: unknown
  questions?: Array<{
    id: string; question: string; detail?: string
    intent?: { kind: string; approve: string; reject: string }
  }>
  answer(value: { answers: Array<{ id: string; selected: string[] }> }): Promise<void>
}

// Keep the normal Harness question composer for every other interaction.
export function selectCredit({ pendingInteraction: card }: { pendingInteraction?: Pending }) {
  const item = card?.questions?.[0]
  if (card?.kind !== 'question' || card.review || card.questions?.length !== 1 ||
      item?.id !== 'knowledge.research.credit' || item.intent?.kind !== 'approval' ||
      item.intent.approve !== 'Confirm' || item.intent.reject !== 'Cancel') return null
  return { card, item }
}

type Props = { matched: NonNullable<ReturnType<typeof selectCredit>>; t: Translate }

export function ResearchConfirmation(props: Props) {
  return <Decision key={props.matched.card.key} {...props} />
}

function Decision({ matched: { card, item }, t }: Props) {
  const pending = useRef(false)
  const [busy, setBusy] = useState(false)
  const [failed, setFailed] = useState(false)
  async function choose(label: 'Confirm' | 'Cancel') {
    if (pending.current) return
    pending.current = true
    setBusy(true)
    setFailed(false)
    try {
      await card.answer({ answers: [{ id: item.id, selected: [label] }] })
    } catch {
      pending.current = false
      setBusy(false)
      setFailed(true)
    }
  }
  return <section aria-label={t('researchCredit')} className="kb-credit">
    <strong>{t('researchCredit')}</strong>
    <div className="kb-credit-detail">{item.detail}</div>
    {failed && <div role="alert">{t('researchAnswerError')}</div>}
    <div className="kb-credit-actions">
      <Button variant="outline" disabled={busy} onClick={() => void choose('Cancel')}>{t('cancel')}</Button>
      <Button variant="primary" disabled={busy} onClick={() => void choose('Confirm')}>{t('researchConfirm')}</Button>
    </div>
  </section>
}
