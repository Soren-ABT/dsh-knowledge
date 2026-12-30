/**
 * Browser half of the knowledge base: a Cherry Studio-style sidebar entry at
 * the sidebar foot (beside Settings) plus a frame-wide floating panel. The
 * panel lives OUTSIDE settings — it opens over the workspace, exactly like
 * Cherry Studio's top-level knowledge-base page.
 * @module dsh-knowledge/client
 */

import type { Context } from '@deepseek-ai/cordis'
import { KnowledgeApi } from './api.js'
import { ChatView } from './ChatView.js'
import { KnowledgePanel, SidebarKnowledgeAction } from './KnowledgeSection.js'
import type { Translate } from './KnowledgeSection.js'
import { LocalModelsSection } from './LocalModelsSection.js'
import { en, zh } from './locales.js'
import { createKnowledgePanelStore } from './panel-store.js'
import { createDirectoryActions } from './directory-actions.js'
import { clientMode, installReaderLayout, type ClientMode } from './reader-layout.js'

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

/** Register the knowledge sidebar action, reader layout, and overlay panels. */
export function apply(ctx: Context): void | Promise<void> {
  const slots = ctx.get('slots') as SlotsService | undefined
  const locale = ctx.get('locale') as LocaleService | undefined
  if (slots === undefined || locale === undefined) return

  ctx.effect(() => locale.register(NS, { zh, en }), 'ui-knowledge: dictionaries')
  const t = locale.bind(NS) as Translate

  const lifecycle = typeof AbortController === 'function' ? new AbortController() : undefined
  let disposed = false
  let registered = false
  const isDisposed = () => disposed || lifecycle?.signal.aborted === true
  ctx.effect(() => () => {
    disposed = true
    lifecycle?.abort()
  }, 'knowledge: client lifecycle')

  const registerMode = ({ researchOnly, bridge, chatReaders }: ClientMode): void => {
    if (isDisposed() || registered) return
    registered = true
    const sameOrigin = typeof window !== 'undefined' && bridge?.publicOrigin === window.location?.origin
    const hasManagement = !bridge || (bridge.chatReaders && sameOrigin)
    if (researchOnly) ctx.effect(() => installReaderLayout(hasManagement), 'knowledge: reader composer')

    const store = createKnowledgePanelStore()
    const api = new KnowledgeApi()

    slots.inject('sidebar.footer.action', () => slots.register({
      name: 'sidebar.footer.action',
      id: 'knowledge',
      order: 10,
      label: () => t('nav'),
      inject: () => hasManagement ? { store, t } : { store, t, publicOrigin: bridge!.publicOrigin },
    }, SidebarKnowledgeAction))

    if (!hasManagement) return

    slots.inject('shell.overlay', () => slots.register({
      name: 'shell.overlay',
      id: 'knowledge',
      order: 10,
      inject: () => ({ store, api, t }),
    }, KnowledgePanel))

    slots.inject('conversation.input.dock', () => slots.register({
      name: 'conversation.input.dock',
      id: 'knowledge-chat-view',
      order: 90,
      inject: () => ({ chatReaders: bridge?.chatReaders ?? chatReaders === true }),
    }, ChatView))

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

  // Synchronous fallback for non-browser tests, bundle benchmarks, and hosts without fetch.
  if (typeof document === 'undefined' || typeof fetch !== 'function') {
    registerMode({ researchOnly: false })
    return
  }

  return clientMode(lifecycle?.signal).then(
    mode => registerMode(mode),
    () => { if (!isDisposed()) registerMode({ researchOnly: false }) },
  )
}
