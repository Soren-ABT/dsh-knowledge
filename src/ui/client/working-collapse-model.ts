/**
 * Pure decisions behind the "Collapse working details" render feature.
 *
 * Kept free of DOM and storage access so the client bundle can import it from
 * both the conversation observer and the settings panel, and so unit tests can
 * exercise the precedence rules without a browser.
 * @module dsh-knowledge/client/working-collapse-model
 */

/** One conversation's "Show working details" choice lives under this prefix. */
export const THREAD_WORKING_STORAGE_PREFIX = 'dsh-knowledge:working-details:'

/** Window event carrying a freshly saved global Collapse preference. */
export const WORKING_CONFIG_EVENT = 'dsh-knowledge:config-changed'

/** Detail payload of {@link WORKING_CONFIG_EVENT}. */
export interface WorkingConfigEventDetail {
  readonly collapseWorking?: boolean
}

/**
 * Decide whether a conversation turn should fold its working rows.
 *
 * Precedence: collapse only when the global setting is explicitly ON; an
 * absent/legacy value keeps every row visible. A per-conversation "Show
 * working details" override can only reveal rows — it cannot re-enable folding
 * when the global setting is off.
 * @param collapseWorking - global `collapseWorking` setting, possibly absent on older payloads.
 * @param threadShowWorking - per-conversation override; true means "show working details".
 * @returns whether the per-turn working rows collapse into one `Working` row.
 */
export function shouldCollapseWorking(
  collapseWorking: boolean | undefined,
  threadShowWorking: boolean | undefined,
): boolean {
  return collapseWorking === true && threadShowWorking !== true
}

/**
 * Locale labels that unambiguously identify a working-details row. The
 * structural selectors are the primary matcher; this list is the text-level
 * fallback for disclosure headers whose DSH version does not expose the same
 * `data-*` hooks. It deliberately excludes message prose.
 */
const WORKING_LABELS: ReadonlySet<string> = new Set([
  'context injection',
  'think',
  'tool call',
  'preparing tool call',
  'working',
  'working…',
  'deep diving',
  // Chinese UI labels (zh dictionary of the installed DSH chat clients).
  '上下文注入',
  '思考',
  '工具调用',
  '正在准备调用',
  '工作',
  '深度求索中',
])

/** Progress labels that carry a duration suffix. */
const WORKING_PREFIXES: readonly string[] = [
  'deep diving for ',
  '深度求索中，用时 ',
]

/**
 * Whether a disclosure-row title names a working-details surface.
 *
 * Only call this with text from an already-identified metadata row (for
 * example `[data-disclosure-header]`); it is not a general answer-content
 * classifier.
 * @param text - row title or disclosure header text.
 * @returns true for a context/thinking/tool/progress label.
 */
export function isWorkingMetadataLabel(text: string): boolean {
  const normalized = text.replace(/\s+/g, ' ').trim().toLowerCase()
  if (normalized === '') return false
  if (WORKING_LABELS.has(normalized)) return true
  return WORKING_PREFIXES.some(prefix => normalized.startsWith(prefix))
}
