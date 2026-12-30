/**
 * Browser half of the knowledge base: a Cherry Studio-style sidebar entry at
 * the sidebar foot (beside Settings) plus a frame-wide floating panel. The
 * panel lives OUTSIDE settings — it opens over the workspace, exactly like
 * Cherry Studio's top-level knowledge-base page.
 * @module dsh-knowledge/client
 */

import type { Context } from '@deepseek-ai/cordis'
import { KnowledgeApi } from './api.js'
import { KnowledgePanel, SidebarKnowledgeAction } from './KnowledgeSection.js'
import type { Translate } from './KnowledgeSection.js'
import { LocalModelsSection } from './LocalModelsSection.js'
import { en, zh } from './locales.js'
import { createKnowledgePanelStore } from './panel-store.js'
import { createDirectoryActions } from './directory-actions.js'
import { ResearchConfirmation, selectCredit } from './ResearchConfirmation.js'
import { ResearchRow } from './ResearchRow.js'
import { installWorkingCollapse } from './working-collapse.js'

/** Dictionary namespace owned by this plugin. */
const NS = 'settings.knowledge'

const RESEARCH_STYLE_ID = 'dsh-knowledge-research-styles'
const RESEARCH_CSS = [
  '.kb-research{display:flex;flex-direction:column}',
  '.kb-research:not([data-expanded]){contain:size layout;height:calc(24px + var(--dsh-content-font-delta,0px))}',
  '.kb-research[data-expanded] [data-open] [data-disclosure-header]:not(.kb-research-body *){position:sticky;top:0;z-index:1;background:var(--dsw-alias-bg-base)}',
  '.kb-research-row{overflow:hidden}',
  '.kb-research-icon{flex-shrink:0}',
  '.kb-research-title{font-weight:400}',
  '.kb-research-dot{flex:none;width:2px;height:2px;margin:0 8px;border-radius:1px;background:var(--dsw-alias-label-caption)}',
  '.kb-research-preview,.kb-research-body{min-width:0;font-size:var(--dsh-content-font-size-secondary,13px);line-height:calc(20px + var(--dsh-content-font-delta-secondary,0px));color:var(--dsw-alias-label-secondary)}',
  '.kb-research-preview{white-space:nowrap;overflow:hidden;flex:1 1 auto;mask-image:linear-gradient(to right,black calc(100% - 48px),transparent)}',
  '.kb-research-time{flex:none;font-size:var(--dsh-content-font-size-secondary,13px);line-height:calc(24px + var(--dsh-content-font-delta,0px));font-variant-numeric:tabular-nums;margin-right:10px}',
  '.kb-research-summary{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:var(--dsh-content-font-size-secondary,13px)}',
  '.kb-research-io{display:flex;flex-direction:column;margin:4px 0 4px 4px;border:.5px solid var(--dsw-alias-border-l1);border-radius:var(--dsw-radius-lg);background:var(--dsw-alias-markdown-code-block);font:var(--dsw-font-markdown-code-block-small);color:var(--dsw-alias-label-primary)}',
  '.kb-research-io>div{display:grid;grid-template-columns:max-content minmax(0,1fr);column-gap:14px;align-items:baseline;padding:12px 16px;max-height:240px;overflow-y:auto}',
  '.kb-research-io>div+div{border-top:.5px solid var(--dsw-alias-border-l1)}',
  '.kb-research-io>div>span{color:var(--dsw-alias-label-caption);position:sticky;top:0}',
  '.kb-research-passage{margin-top:10px;padding:10px 12px;border:1px solid var(--dsw-alias-border-l1);border-radius:var(--dsw-radius-lg,10px);background:var(--dsw-alias-bg-base);overflow-wrap:anywhere;font:inherit}',
  '.kb-research-passage>div{margin-top:6px;font:normal var(--dsh-content-font-size-secondary,13px)/1.55 system-ui;color:var(--dsw-alias-label-primary)}',
  '.kb-research-passage>a,.kb-research-passage>strong{font:600 var(--dsh-content-font-size-secondary,13px)/1.45 system-ui}',
  '.kb-credit{margin:6px var(--dsh-composer-side-padding,12px) 12px;padding:16px;border:1px solid var(--dsw-alias-border-l1);border-radius:var(--dsw-radius-lg,12px);background:var(--dsw-alias-markdown-code-block);font-size:14px;color:var(--dsw-alias-label-primary)}',
  '.kb-credit-detail{margin-top:6px;color:var(--dsw-alias-label-secondary);line-height:1.45;overflow-wrap:anywhere;max-height:6em;overflow-y:auto}',
  '.kb-credit-actions{display:flex;justify-content:flex-end;gap:8px;margin-top:12px}',
  '.kb-research-body{padding:4px 0 4px calc(22px + var(--dsh-content-font-delta,0px));white-space:pre-wrap;overflow-wrap:anywhere}',
].join('\n')

function installResearchStyles(ctx: Context): void {
  if (typeof document === 'undefined' || !document.head) return
  ctx.effect(() => {
    let style = document.getElementById(RESEARCH_STYLE_ID) as HTMLStyleElement | null
    const created = style === null
    if (!style) {
      style = document.createElement('style')
      style.id = RESEARCH_STYLE_ID
      style.textContent = RESEARCH_CSS
      document.head.appendChild(style)
    }
    return () => { if (created) style?.remove() }
  }, 'ui-knowledge: research styles')
}

interface SlotsService {
  inject(name: string, callback: () => void): void
  register(options: Record<string, unknown>, component: unknown): unknown
}

interface LocaleService {
  register(ns: string, dict: { zh: unknown; en: unknown }): () => void
  bind(ns: string): (key: string) => string
}

/** Required services; each target slot is awaited through `slots.inject`. */
export const inject = ['slots', 'locale']

/** Register the knowledge sidebar action and its overlay panel. */
export function apply(ctx: Context): void {
  const slots = ctx.get('slots') as SlotsService | undefined
  const locale = ctx.get('locale') as LocaleService | undefined
  if (slots === undefined || locale === undefined) return

  ctx.effect(() => locale.register(NS, { zh, en }), 'ui-knowledge: dictionaries')
  const t = locale.bind(NS) as Translate
  const store = createKnowledgePanelStore()
  const api = new KnowledgeApi()

  installResearchStyles(ctx)
  installWorkingCollapse(ctx, t)

  slots.inject('sidebar.footer.action', () => slots.register({
    name: 'sidebar.footer.action',
    id: 'knowledge',
    order: 10,
    label: () => t('nav'),
    inject: () => ({ store, t }),
  }, SidebarKnowledgeAction))

  slots.inject('conversation.composer', () => slots.register({
    name: 'conversation.composer',
    priority: -100,
    order: -100,
    select: selectCredit,
    inject: () => ({ t }),
  }, ResearchConfirmation))

  slots.inject('tool.call.toolview', () => slots.register({
    name: 'tool.call.toolview',
    key: 'knowledge_research',
    inject: () => ({ t }),
  }, ResearchRow))

  slots.inject('shell.overlay', () => slots.register({
    name: 'shell.overlay',
    id: 'knowledge',
    order: 10,
    inject: () => ({ store, api, t }),
  }, KnowledgePanel))

  slots.inject('settings.section', () => slots.register({
    name: 'settings.section',
    id: 'local-models',
    order: 60,
    label: () => t('localModelsNav'),
    inject: () => ({
      api,
      t,
      // Root slot props are cached. Resolve optional services again on each
      // capability read and action so late registration/HMR stays usable.
      directoryActions: createDirectoryActions(() => ({
        nativePicker: (globalThis as typeof globalThis & { __DSH_DIRECTORY_PICKER__?: unknown }).__DSH_DIRECTORY_PICKER__,
        uiWorkspace: ctx.get('uiWorkspace'),
        // Resolve the optional namespace directly. Access through the Remote
        // root is inject-gated (#47), and some clients have no desktop.
        desktopFiles: ctx.get('remote:desktopFiles'),
      })),
    }),
  }, LocalModelsSection))
}
