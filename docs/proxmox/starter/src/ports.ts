// Proposed seams only. Implement adapters beside the owning service after reviewing
// the current DSH types. A TypeScript signature never proves a caller's identity.
import type { Job } from './research.ts'
import type { Request, Worker, Lease } from './routing.ts'

export type Call = {
  trace: string
  signal: AbortSignal
  deadlineMs: number
  tenant: string
  subject: string
  session: string
  expiresMs: number
}
export type Revision = { tenant: string; base: string; document: string; revision: string }
export type Source = Revision & { chunk: string; page?: number; quote: string }
export type Evidence = { excerpt: string; source: Source; title: string }
export interface Identity {
  // Authenticate service and delegated employee independently.
  verify(request: RequestEnvelope, signal: AbortSignal): Promise<Call>
  requireCurrentRead(call: Call, source: Revision): Promise<void>
}
export type RequestEnvelope = {
  version: 1
  trace: string
  peerCertificate: Uint8Array
  assertion: string
  body: unknown
}
export type Query =
  | { kind: 'bases'; offset: number; limit: number }
  | { kind: 'documents'; baseId: string; offset: number; limit: number }
  | { kind: 'context'; text: string }
  | { kind: 'search'; query: string; baseIds?: string[]; topK: number }
  | { kind: 'read'; documentId: string; index: number }
export type Event = {
  run: string
  seq: number
  kind: 'plan' | 'search' | 'read' | 'verify' | 'gap' | 'end'
  summary: string
}
export interface Knowledge {
  catalog(
    call: Call,
    q: Extract<Query, { kind: 'bases' | 'documents' }>,
  ): Promise<{ entries: { id: string; title: string }[]; nextOffset?: number }>
  retrieve(call: Call, q: Exclude<Query, { kind: 'bases' | 'documents' }>): Promise<Evidence[]>
  // Server verifies the approval receipt and binds it to question, scope and actor.
  start(
    call: Call,
    input: { idempotencyKey: string; question: string; bases: string[]; approval: string },
  ): Promise<Job>
  watch(call: Call, run: string, after: number): AsyncIterable<Event>
  cancel(call: Call, run: string): Promise<Job>
  usage(call: Call, from: number, until: number): Promise<{ completed: number; distinctUsers: number }>
}
// This interface belongs only to the authenticated KB web path.
export interface Viewer {
  text(call: Call, source: Source): Promise<{ markdown: string; matched: boolean }>
  original(call: Call, source: Source): Promise<{ mediaType: string; body: AsyncIterable<Uint8Array> }>
}
export interface SourceAdapter {
  changes(
    cursor: string | undefined,
    signal: AbortSignal,
  ): Promise<{
    items: { source: Revision; action: 'upsert' | 'withdraw' }[]
    next: string
  }>
  capture(source: Revision, signal: AbortSignal): Promise<AsyncIterable<Uint8Array>>
  refreshGrants(source: Revision, signal: AbortSignal): Promise<void>
}
export interface IndexWriter {
  publish(source: Revision, verifiedStageId: string, signal: AbortSignal): Promise<void>
  withdraw(source: Revision, signal: AbortSignal): Promise<void>
  checkpoint(expectedCursor: string | undefined, next: string): Promise<void>
}
export interface Engine {
  probe(signal: AbortSignal): Promise<Worker>
  generate(
    lease: Lease,
    request: Request,
    messages: readonly string[],
    signal: AbortSignal,
  ): AsyncIterable<string>
  stopAccepting(): Promise<void>
  stop(signal: AbortSignal): Promise<void>
}
export interface Admin {
  probe(call: Call, draft: unknown): Promise<{ compatible: boolean; version: string }>
  apply(call: Call, expectedVersion: string, draft: unknown): Promise<string>
  drain(call: Call, workerId: string): Promise<void>
}
export interface Installer {
  inspect(manifest: unknown): Promise<{ blockers: string[]; bytesNeeded: bigint }>
  stage(verifiedDigest: string, signal: AbortSignal): Promise<string>
  activate(stagedId: string, priorVersion: string): Promise<void>
  restore(snapshotId: string, compatibleVersion: string): Promise<void>
}
