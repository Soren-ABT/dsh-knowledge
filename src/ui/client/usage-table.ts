import type { CSSProperties } from 'react'
import { C } from './theme.js'

export const usageTableHead: CSSProperties = {
  padding: '6px 8px', borderBottom: `1px solid ${C.border}`, color: C.muted, fontWeight: 600,
  textAlign: 'left', whiteSpace: 'nowrap',
}
export const usageTableHeadRight: CSSProperties = { ...usageTableHead, textAlign: 'right' }
export const usageTableCell: CSSProperties = {
  padding: '7px 8px', borderBottom: `1px solid ${C.border}`, verticalAlign: 'middle', maxWidth: 200,
}
export const usageTableCellRight: CSSProperties = {
  ...usageTableCell, textAlign: 'right', fontVariantNumeric: 'tabular-nums', whiteSpace: 'nowrap',
}
