import { describe, expect, it } from 'vitest'
import { en } from '../src/ui/client/locales.js'
import {
  THREAD_WORKING_STORAGE_PREFIX,
  WORKING_CONFIG_EVENT,
  isWorkingMetadataLabel,
  shouldCollapseWorking,
} from '../src/ui/client/working-collapse-model.js'

describe('shouldCollapseWorking', () => {
  it('collapses only when the setting is explicitly enabled', () => {
    expect(shouldCollapseWorking(undefined, undefined)).toBe(false)
    expect(shouldCollapseWorking(false, undefined)).toBe(false)
    expect(shouldCollapseWorking(true, undefined)).toBe(true)
    expect(shouldCollapseWorking(true, false)).toBe(true)
  })

  it('shows working details when the global setting is off', () => {
    expect(shouldCollapseWorking(false, undefined)).toBe(false)
    expect(shouldCollapseWorking(false, false)).toBe(false)
  })

  it('lets one conversation opt out without changing the global setting', () => {
    expect(shouldCollapseWorking(true, true)).toBe(false)
    expect(shouldCollapseWorking(undefined, true)).toBe(false)
  })

  it('never lets a per-conversation override re-enable a globally disabled collapse', () => {
    expect(shouldCollapseWorking(false, true)).toBe(false)
  })
})

describe('isWorkingMetadataLabel', () => {
  it('recognizes the working row titles required by the feature', () => {
    for (const label of [
      'Context injection',
      'Think',
      'Tool call',
      'Preparing tool call',
      'Working',
      'Deep diving',
      'Deep diving for 12s ···',
    ]) {
      expect(isWorkingMetadataLabel(label), label).toBe(true)
    }
  })

  it('normalizes whitespace and case for disclosure headers', () => {
    expect(isWorkingMetadataLabel('  context   INJECTION  ')).toBe(true)
    expect(isWorkingMetadataLabel('COMPLETED IN 1m 2s')).toBe(false)
    expect(isWorkingMetadataLabel('Completed in 4s')).toBe(false)
  })

  it('recognizes the Chinese labels shipped by the installed DSH client', () => {
    expect(isWorkingMetadataLabel('上下文注入')).toBe(true)
    expect(isWorkingMetadataLabel('思考')).toBe(true)
    expect(isWorkingMetadataLabel('正在准备调用')).toBe(true)
    expect(isWorkingMetadataLabel('已完成，用时 3秒')).toBe(false)
  })

  it('does not classify ordinary answer text or empty headers', () => {
    expect(isWorkingMetadataLabel('')).toBe(false)
    expect(isWorkingMetadataLabel('   ')).toBe(false)
    expect(isWorkingMetadataLabel('The build completed successfully.')).toBe(false)
    expect(isWorkingMetadataLabel('Working directory changed')).toBe(false)
    expect(isWorkingMetadataLabel('Here is the answer')).toBe(false)
  })
})

describe('storage and event hooks', () => {
  it('keeps the per-conversation key namespaced and stable', () => {
    expect(THREAD_WORKING_STORAGE_PREFIX).toBe('dsh-knowledge:working-details:')
    expect(WORKING_CONFIG_EVENT).toBe('dsh-knowledge:config-changed')
  })
})

describe('settings copy', () => {
  it('uses the exact labels the feature was specified with', () => {
    expect(en.collapseWorking).toBe('Collapse working details')
    expect(en.collapseWorkingHint).toBe(
      'Collapse context injections, thinking and tool calls into one non-expandable Working row when enabled.',
    )
    expect(en.showWorkingDetails).toBe('Show working details')
  })
})
