/** Raised by same-name conflict detection (`conflict: 'detect'`); the HTTP
 *  layer maps it to 409 Conflict so callers can re-submit with a strategy. */
export class ConflictError extends Error {
  readonly code = 'conflict'
}

/** Raised when a caller names a base that does not exist; the HTTP layer maps
 *  it to 404 so a typo answers "not found" instead of a plausible empty
 *  summary that hides the mistake. */
export class NotFoundError extends Error {
  readonly code = 'not_found'
}

/** A deterministic source-identity failure. Unlike a parse or provider
 * failure, retrying without resolving the identified tree would be unsafe. */
export class DirectorySourceError extends Error {
  constructor(
    readonly code: 'ambiguous_source' | 'source_path_conflict' | 'recursive_confirmation_required' | 'invalid_sync_source',
    message: string,
    readonly details?: Record<string, unknown>,
  ) {
    super(message)
  }
}

/** A client mistake: a malformed body, a bad content type, an id-less batch. It
 *  is mapped to 400 so a caller's error is not reported as a server fault (and
 *  does not count as a 5xx in monitoring). */
export class InvalidRequestError extends Error {
  readonly code = 'invalid_request'
  constructor(message: string) {
    super(message)
    this.name = 'InvalidRequestError'
  }
}

export class ExportCancelledError extends Error {
  readonly status = 409
  readonly code = 'export_cancelled'
  constructor() {
    super('Knowledge base export was cancelled.')
    this.name = 'ExportCancelledError'
  }
}
