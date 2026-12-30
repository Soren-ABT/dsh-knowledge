import { useEffect, useState } from 'react'
import {
  DisclosureRow, IconBrowseOutlineRegular, IconSearchOutlineRegular, IconThinkOutlineRegular, TextShimmer,
} from '@deepseek-ai/dsh-client-ui-primitives'
import type { Activity } from '../../tool-knowledge/research-activity.js'
import type { ResearchStep } from '../../tool-knowledge/research.js'
import type { Translate } from './locales.js'

interface ResearchProps {
  callId: string
  phase: 'preparing' | 'start' | 'result'
  block: {
    isError?: boolean
    meta?: Partial<Activity> & { elapsedMs?: number; unconfirmed?: boolean; gaps?: string[] }
    content?: Array<{ type: string; text?: string }>
  }
  useProjection(key: string): Activity | null
  useDisclosure(): { expanded: boolean; toggle(): void }
  t: Translate
}

function duration(ms: number) {
  const seconds = Math.max(0, Math.floor(ms / 1000))
  return Math.floor(seconds / 60) + ':' + String(seconds % 60).padStart(2, '0')
}

function Timer({ started }: { started: number }) {
  const [now, setNow] = useState(Date.now)
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(timer)
  }, [])
  return <>{duration(now - started)}</>
}

const titleKey = {
  plan: 'researchPlan', search: 'researchSearch', read: 'researchRead',
  verify: 'researchVerify', review: 'researchReview', retry: 'researchRetry',
} as const

function safePassageHref(href: string | undefined): string | undefined {
  if (!href) return undefined
  try {
    const parsed = new URL(href, 'https://knowledge.local')
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return undefined
    return parsed.pathname.startsWith('/knowledge/documents/') && (parsed.searchParams.has('chunk') || parsed.searchParams.has('chunkId'))
      ? href : undefined
  } catch {
    return undefined
  }
}

function Passage({ passage }: { passage: ResearchStep['passages'][number] }) {
  const href = safePassageHref(passage.href)
  return <div className="kb-research-passage">
    {href ? <a href={href}>{passage.title}</a> : <strong>{passage.title}</strong>}
    <div>{passage.text}</div>
  </div>
}

function StepRow({ step, index, useDisclosure, t }: Pick<ResearchProps, 'useDisclosure' | 't'> & {
  step: ResearchStep; index: number
}) {
  const { expanded, toggle } = useDisclosure()
  const Icon = step.kind === 'search' ? IconSearchOutlineRegular
    : step.kind === 'read' || step.kind === 'verify' ? IconBrowseOutlineRegular : IconThinkOutlineRegular
  const summary = step.kind === 'verify' || step.kind === 'read' ? step.passages[0]?.title ?? step.response
    : step.kind === 'review' ? step.response : step.request
  return <DisclosureRow rowClassName="kb-research-row" titleClassName="kb-research-title" leadingClassName="kb-research-icon"
    title={`${index + 1}. ${t(titleKey[step.kind])}`} icon={<Icon size={14} />} running={false}
    open={expanded} expandable expandOnRowClick keepContentWhenOpen onToggle={toggle}
    collapsedContent={<><span className="kb-research-dot" aria-hidden />
      <span className="kb-research-summary">{summary}</span></>}>
    {expanded && <div className="kb-research-io">
      <div><span>{t('researchInput')}</span><div>{step.request}</div></div>
      <div><span>{t('researchOutput')}</span><div>{step.response}
        {step.passages.map((passage, i) => <Passage key={i} passage={passage} />)}
      </div></div>
    </div>}
  </DisclosureRow>
}

export function ResearchRow({ callId, phase, block, useProjection, useDisclosure, t }: ResearchProps) {
  const { expanded, toggle } = useDisclosure()
  const latest = useProjection('knowledgeResearch')
  const active = latest?.callId === callId ? latest : null
  const run = block.meta?.timeline || block.meta?.steps ? block.meta : active
  const running = phase !== 'result' && (!run || run.status === 'running')
  const pending = running && !active
  const timeline = run?.timeline ?? []
  const earlyReturn = block.meta?.unconfirmed === true
    || (!running && run?.status === 'unavailable' && !timeline.length && (block.meta?.elapsedMs ?? 0) === 0)
  const status = block.meta?.unconfirmed ? t('researchNoCredit') : pending ? t('researchConfirmation') : running ? t('researchRunning') : block.isError || run?.status === 'stopped'
    ? t('researchStopped') : run?.status === 'complete' ? t('researchComplete') : t('researchIncomplete')
  const elapsed = earlyReturn ? null
    : running && active ? <Timer started={active.started} />
    : block.meta?.elapsedMs !== undefined ? duration(block.meta.elapsedMs)
    : active?.ended ? duration(active.ended - active.started) : null
  const preview = <>
    {elapsed !== null && <>
      <span className="kb-research-dot" aria-hidden data-shimmer-decoration="" />
      <span className="kb-research-time">{elapsed}</span>
    </>}
    {running && <span className="kb-research-preview">
      <TextShimmer>{active?.preview ?? t('researchConfirmation')}</TextShimmer>
    </span>}
    {!running && run?.status !== 'complete' && <span className="kb-research-summary">{status}</span>}
  </>
  // Older sessions only persisted text summaries. Never invent a response for them.
  return <div className="kb-research" data-tool="knowledge_research" data-variant="think"
    data-state={running ? 'running' : block.isError ? 'error' : 'ok'} data-expanded={expanded || undefined}>
    <DisclosureRow rowClassName="kb-research-row" titleClassName="kb-research-title" leadingClassName="kb-research-icon"
      title={t('researchMode')} icon={<IconThinkOutlineRegular size={14} />} running={running}
      open={expanded} expandable expandOnRowClick onToggle={toggle} collapsedContent={expanded ? null : preview}>
      {expanded && <div className="kb-research-body">
        <div>{status}{elapsed !== null && <> {elapsed}</>}{timeline[0]?.placement && <> · {t(timeline[0].placement === 'harness' ? 'researchHarness' : 'researchIndexer')}</>}</div>
        {timeline.map((step, index) => <StepRow key={index} step={step} index={index} t={t} useDisclosure={useDisclosure} />)}
        {running && active?.preview && active.preview !== status && <div>{active.preview}</div>}
        {!timeline.length && run?.plan?.map((q, i) => <div key={i}>{i + 1}. {q}</div>)}
        {!timeline.length && run?.steps?.map((step, i) => <div key={i}>{step}</div>)}
        {block.meta?.gaps?.map((gap, i) => <div key={i}>{gap}</div>)}
        {(!run || block.isError || (!timeline.length && run.status === 'unavailable' && !block.meta?.unconfirmed &&
          !block.meta?.gaps?.length)) && block.content?.map((b, i) => b.type === 'text' && <div key={i}>{b.text}</div>)}
      </div>}
    </DisclosureRow>
  </div>
}
