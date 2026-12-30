/** Outbound notification adapters. The in-app store is the primary channel;
 *  webhooks let an operator forward the same events to chat or ticketing. */

export interface NotificationPayload {
  readonly id: string
  readonly userId: string
  readonly kind: string
  readonly title: string
  readonly body: string
  readonly at: number
}

export interface NotificationSink {
  deliver(notification: NotificationPayload): Promise<void>
}

/** POST the notification as JSON. Failures are the caller's to swallow:
 *  notification delivery must never block indexing or a request. */
export class WebhookNotificationSink implements NotificationSink {
  private readonly url: string
  private readonly timeoutMs: number

  constructor(url: string, timeoutMs = 10_000) {
    this.url = url
    this.timeoutMs = timeoutMs
  }

  async deliver(notification: NotificationPayload): Promise<void> {
    // The configured URL may itself be a private operator endpoint, but a
    // redirect must never carry the notification payload to another origin.
    const response = await fetch(this.url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(notification),
      redirect: 'error',
      signal: AbortSignal.timeout(this.timeoutMs),
    })
    // Always release the body so the connection is not pinned by an unread
    // response (success or error alike).
    await response.body?.cancel().catch(() => undefined)
    if (!response.ok) throw new Error(`notification webhook returned ${response.status}`)
  }
}

/** Webhook sinks for the configured URL, tolerating a missing or invalid URL. */
export function webhookSinks(url: string | undefined): NotificationSink[] {
  if (url === undefined || url === '') return []
  try {
    const parsed = new URL(url)
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return []
    return [new WebhookNotificationSink(parsed.toString())]
  } catch {
    return []
  }
}
