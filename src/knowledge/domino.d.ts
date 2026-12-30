/** Minimal ambient types for @mixmark-io/domino (bundles `declare module 'domino'` under the unscoped name). */
declare module '@mixmark-io/domino' {
  export function createDocument(html?: string, force?: boolean): Document
  const domino: {
    createDocument(html?: string, force?: boolean): Document
  }
  export default domino
}
