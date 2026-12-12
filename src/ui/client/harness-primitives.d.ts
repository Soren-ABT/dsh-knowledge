// Host-provided client module. The browser bundle resolves this through Harness.
declare module '@deepseek-ai/dsh-client-ui-primitives' {
  import type { ComponentType, ReactNode } from 'react'
  export const Button: ComponentType<{
    variant: 'primary' | 'outline'; disabled: boolean; onClick(): void; children: ReactNode
  }>
  export const DisclosureRow: ComponentType<{
    title: string; icon: ReactNode; running: boolean; open: boolean; expandable: boolean
    keepContentWhenOpen?: boolean; expandOnRowClick: boolean; onToggle(): void; collapsedContent?: ReactNode
    rowClassName?: string; leadingClassName?: string; titleClassName?: string; children?: ReactNode
  }>
  export const IconSearchOutlineRegular: ComponentType<{ size: number }>
  export const IconBrowseOutlineRegular: ComponentType<{ size: number }>
  export const IconThinkOutlineRegular: ComponentType<{ size: number }>
  export const TextShimmer: ComponentType<{ children: ReactNode }>
}
