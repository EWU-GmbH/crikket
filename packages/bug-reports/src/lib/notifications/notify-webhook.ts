import { env } from "@crikket/env/server"

/**
 * Outbound "new ticket" webhook (EWU self-host).
 *
 * Sends a small JSON event to an external endpoint (e.g. a bot routine)
 * whenever a new bug report or feature request is submitted. Configured only
 * via env:
 *   CRIKKET_NOTIFY_WEBHOOK_URL      target URL (unset = disabled, no-op)
 *   CRIKKET_NOTIFY_WEBHOOK_SECRET   optional, sent as `Authorization: Bearer`
 *   CRIKKET_NOTIFY_WEBHOOK_ORG_IDS  optional comma list; unset = all orgs
 *
 * Fire-and-forget: never blocks or fails report creation. Independent of the
 * Kan integration (KAN_*), which stays untouched.
 */

export type NewTicketWebhookKind = "bug-report" | "feature-request"

export interface NewTicketWebhookInput {
  kind: NewTicketWebhookKind
  id: string
  organizationId: string
  title: string
  description?: string | null
  priority?: string | null
  pageUrl?: string | null
  ticketUrl?: string | null
  hasReporterEmail?: boolean
  submittedAt?: Date
}

export interface NewTicketWebhookConfig {
  url: string
  secret?: string | null
  orgIds?: string[] | null
}

const WEBHOOK_TIMEOUT_MS = 10_000
const MAX_DESCRIPTION_LENGTH = 4000

export function getNewTicketWebhookConfig(): NewTicketWebhookConfig | null {
  const url = env.CRIKKET_NOTIFY_WEBHOOK_URL?.trim()
  if (!url) {
    return null
  }
  const orgIds = (env.CRIKKET_NOTIFY_WEBHOOK_ORG_IDS ?? "")
    .split(",")
    .map((value) => value.trim())
    .filter((value) => value.length > 0)

  return {
    url,
    secret: env.CRIKKET_NOTIFY_WEBHOOK_SECRET?.trim() || null,
    orgIds: orgIds.length > 0 ? orgIds : null,
  }
}

export function buildNewTicketWebhookPayload(input: NewTicketWebhookInput) {
  const description = input.description?.trim() || null
  return {
    event:
      input.kind === "bug-report"
        ? "bug_report.created"
        : "feature_request.created",
    source: "crikket",
    kind: input.kind,
    id: input.id,
    organizationId: input.organizationId,
    title: input.title,
    description:
      description && description.length > MAX_DESCRIPTION_LENGTH
        ? `${description.slice(0, MAX_DESCRIPTION_LENGTH)}…`
        : description,
    priority: input.priority ?? null,
    pageUrl: input.pageUrl ?? null,
    ticketUrl: input.ticketUrl ?? null,
    hasReporterEmail: Boolean(input.hasReporterEmail),
    submittedAt: (input.submittedAt ?? new Date()).toISOString(),
  }
}

export async function sendNewTicketWebhook(
  input: NewTicketWebhookInput,
  config: NewTicketWebhookConfig | null = getNewTicketWebhookConfig(),
  fetchImpl: typeof fetch = fetch
): Promise<"disabled" | "skipped" | "sent"> {
  if (!config) {
    return "disabled"
  }
  if (config.orgIds && !config.orgIds.includes(input.organizationId)) {
    return "skipped"
  }

  const payload = buildNewTicketWebhookPayload(input)
  const headers: Record<string, string> = {
    "content-type": "application/json",
    "x-crikket-event": payload.event,
  }
  if (config.secret) {
    headers.authorization = `Bearer ${config.secret}`
  }

  const response = await fetchImpl(config.url, {
    method: "POST",
    headers,
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(WEBHOOK_TIMEOUT_MS),
  })

  if (!response.ok) {
    // Never log URL or secret, only the status.
    throw new Error(`new-ticket webhook answered HTTP ${response.status}`)
  }
  return "sent"
}

/** Fire-and-forget wrapper so the webhook never blocks request handlers. */
export function notifyNewTicketWebhookInBackground(
  input: NewTicketWebhookInput,
  context: string
): void {
  sendNewTicketWebhook(input).catch((error: unknown) => {
    const message = error instanceof Error ? error.message : "unknown error"
    console.error(`[notify] ${context} webhook failed: ${message}`)
  })
}
