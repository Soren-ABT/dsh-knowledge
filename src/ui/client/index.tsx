/**
 * Browser half of the knowledge base: a Cherry Studio-style sidebar entry at
 * the sidebar foot (beside Settings) plus a frame-wide floating panel. The
 * panel lives OUTSIDE settings — it opens over the workspace, exactly like
 * Cherry Studio's top-level knowledge-base page.
 * @module dsh-knowledge/client
 */

import type { Context } from '@deepseek-ai/cordis'
import { ChatView } from './ChatView.js'
import { installReaderLayout } from './reader-layout.js'
import { ResearchConfirmation, selectCredit } from './ResearchConfirmation.js'
import { ResearchRow } from './ResearchRow.js'
import { KnowledgeApi } from './api.js'
import { KnowledgePanel, SidebarKnowledgeAction } from './KnowledgeSection.js'
import { LocalModelsSection } from './LocalModelsSection.js'
import { en, zh } from './locales.js'
import { createKnowledgePanelStore } from './panel-store.js'
import { createDirectoryActions } from './directory-actions.js'
import { installKnowledgeSource } from './source-viewer.js'
import { installWorkingCollapse } from './working-collapse.js'

/** Dictionary namespace owned by this plugin. */
const NS = 'settings.knowledge'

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
  if (locale) ctx.effect(() => locale.register(NS, { zh, en }), 'ui-knowledge: dictionaries')
  const t = locale?.bind(NS)
  installKnowledgeSource(ctx, t)
  installWorkingCollapse(ctx, t)
  if (typeof document !== 'undefined') ctx.effect(installReaderLayout, 'knowledge: reader composer')
  if (!slots || !t) return
  const store = createKnowledgePanelStore()
  const api = new KnowledgeApi()

  slots.inject('sidebar.footer.action', () => slots.register({
    name: 'sidebar.footer.action',
    id: 'knowledge',
    order: 10,
    label: () => t('nav'),
    inject: () => ({ store, t, api }),
  }, SidebarKnowledgeAction))

  slots.inject('conversation.input.dock', () => slots.register({
    name: 'conversation.input.dock', id: 'knowledge-chat-view', order: 90, inject: () => ({}),
  }, ChatView))

  slots.inject('conversation.composer', () => slots.register({
    name: 'conversation.composer', order: -100, select: selectCredit, inject: () => ({ t }),
  }, ResearchConfirmation))

  slots.inject('tool.call.toolview', () => slots.register({
    name: 'tool.call.toolview', key: 'knowledge_research', inject: () => ({ t }),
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
        // `remote.session` is a scoped Remote service: reading `.session` off
        // the `remote` service object is gated by the fiber's inject
        // declaration and throws `cannot get property "remote.session"
        // without inject`, crashing this whole slot (issue #47). The optional
        // `ctx.get('remote.session')` lookup resolves the namespace directly
        // and stays undefined on DSH generations that do not provide it.
        remote: { session: ctx.get('remote.session') },
        workspaces: ctx.get('workspaces'),
      })),
    }),
  }, LocalModelsSection))
}
