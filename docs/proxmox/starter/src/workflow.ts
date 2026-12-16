import type { Call, Identity, IndexWriter, SourceAdapter, Revision } from './ports.ts'

// Calls are deliberately injected. No live credentials, production endpoints or
// permissive default implementations are part of this package.
export async function syncPage(
  source: SourceAdapter,
  writer: IndexWriter,
  cursor: string | undefined,
  stage: (ref: Revision, bytes: AsyncIterable<Uint8Array>, signal: AbortSignal) => Promise<string>,
  signal: AbortSignal,
) {
  signal.throwIfAborted()
  const page = await source.changes(cursor, signal)
  for (const item of page.items) {
    signal.throwIfAborted()
    if (item.action === 'withdraw') {
      await writer.withdraw(item.source, signal)
      continue
    }
    const bytes = await source.capture(item.source, signal)
    const id = await stage(item.source, bytes, signal)
    signal.throwIfAborted()
    await source.refreshGrants(item.source, signal)
    signal.throwIfAborted()
    await writer.publish(item.source, id, signal)
  }
  signal.throwIfAborted()
  await writer.checkpoint(cursor, page.next)
}

// Recheck before the first output and each subsequent block. The real adapter
// must also enforce range limits, version binding, expiry and transport shutdown.
export async function* authorizedBytes(
  call: Call,
  ref: Revision,
  access: Pick<Identity, 'requireCurrentRead'>,
  openVerified: () => AsyncIterable<Uint8Array>,
) {
  call.signal.throwIfAborted()
  await access.requireCurrentRead(call, ref)
  call.signal.throwIfAborted()
  for await (const chunk of openVerified()) {
    call.signal.throwIfAborted()
    await access.requireCurrentRead(call, ref)
    call.signal.throwIfAborted()
    yield chunk
  }
}
