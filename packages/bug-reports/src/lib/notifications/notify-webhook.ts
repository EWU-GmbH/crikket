import { env } from "@crikket/env/server"

/**
 * Outbound "new ticket" webhook (EWU self-host).
 *
 * Sends a small JSON event to one or more external endpoints (e.g. bot
 * routines) whenever a new bug report or feature request is submitted.
 *
 * Configured via env:
 *   CRIKKET_NOTIFY_WEBHOOK_TARGETS   JSON array of targets:
 *     [{ name, url_env, secret_env?, org_ids? }]
 *   Fallback when CRIKKET_NOTIFY_WEBHOOK_TARGETS is unset or empty:
 *   CRIKKET_NOTIFY_WEBHOOK_URL       target URL (unset = disabled, no-op)
 *   CRIKKET_NOTIFY_WEBHOOK_SECRET    optional, sent as `Authorization: Bearer`
 *   CRIKKET_NOTIFY_WEBHOOK_ORG_IDS   optional comma list; unset = all orgs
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
  name?: string
  url: string
  secret?: string | null
  orgIds?: string[] | null
}

export interface NewTicketWebhookTargetResult {
  name: string
  status: "sent" | "skipped" | "failed"
  httpStatus?: number
}

const WEBHOOK_TIMEOUT_MS = 10_000
const MAX_DESCRIPTION_LENGTH = 4000
const DEFAULT_TARGET_NAME = "default"

class WebhookHttpError extends Error {
  readonly status: number

  constructor(status: number) {
    // Never log URL or secret, only the status.
    super(`new-ticket webhook answered HTTP ${status}`)
    this.status = status
  }
}

function readDeclaredEnvVar(
  name: string,
  envSource?: Record<string, unknown>
): string | undefined {
  const source = envSource ?? (env as unknown as Record<string, unknown>)
  const value = source[name]
  return typeof value === "string" ? value.trim() || undefined : undefined
}

function readTargetEnvVar(
  name: string,
  envSource?: Record<string, unknown>
): string | undefined {
  if (envSource) {
    return readDeclaredEnvVar(name, envSource)
  }
  const typedEnv = env as unknown as Record<string, unknown>
  const fromTypedEnv = typedEnv[name]
  if (typeof fromTypedEnv === "string") {
    return fromTypedEnv.trim() || undefined
  }
  if (name in typedEnv) {
    return undefined
  }
  const fromProcessEnv = process.env[name]
  return typeof fromProcessEnv === "string"
    ? fromProcessEnv.trim() || undefined
    : undefined
}

function parseTargetOrgIds(
  rawOrgIds: unknown,
  targetName: string
): { valid: true; orgIds: string[] | null } | { valid: false } {
  if (rawOrgIds === undefined || rawOrgIds === null) {
    return { valid: true, orgIds: null }
  }
  if (!Array.isArray(rawOrgIds)) {
    console.error(
      `[notify] Skipping webhook target=${targetName}: invalid org_ids`
    )
    return { valid: false }
  }
  if (rawOrgIds.length === 0) {
    return { valid: true, orgIds: null }
  }

  const orgIds: string[] = []
  for (const item of rawOrgIds) {
    if (typeof item !== "string") {
      console.error(
        `[notify] Skipping webhook target=${targetName}: invalid org_ids`
      )
      return { valid: false }
    }
    const trimmed = item.trim()
    if (trimmed.length > 0) {
      orgIds.push(trimmed)
    }
  }

  if (orgIds.length === 0) {
    console.error(
      `[notify] Skipping webhook target=${targetName}: invalid org_ids`
    )
    return { valid: false }
  }

  return { valid: true, orgIds }
}

function parseSingleWebhookTarget(
  entry: unknown,
  index: number,
  envSource?: Record<string, unknown>
): NewTicketWebhookConfig | null {
  if (typeof entry !== "object" || entry === null || Array.isArray(entry)) {
    console.error(`[notify] Skipping invalid webhook target at index ${index}`)
    return null
  }

  const record = entry as Record<string, unknown>
  const name = typeof record.name === "string" ? record.name.trim() : ""
  if (!name) {
    console.error(
      `[notify] Skipping webhook target at index ${index}: missing name`
    )
    return null
  }

  const urlEnv = typeof record.url_env === "string" ? record.url_env.trim() : ""
  if (!urlEnv) {
    console.error(`[notify] Skipping webhook target=${name}: missing url_env`)
    return null
  }

  if (
    record.secret_env !== undefined &&
    record.secret_env !== null &&
    typeof record.secret_env !== "string"
  ) {
    console.error(
      `[notify] Skipping webhook target=${name}: invalid secret_env`
    )
    return null
  }
  const secretEnv =
    typeof record.secret_env === "string" ? record.secret_env.trim() : ""

  const orgIdsResult = parseTargetOrgIds(record.org_ids, name)
  if (!orgIdsResult.valid) {
    return null
  }

  const url = readTargetEnvVar(urlEnv, envSource)
  if (!url) {
    console.error(`[notify] Skipping webhook target=${name}: missing URL env`)
    return null
  }

  const rawSecret = secretEnv ? readTargetEnvVar(secretEnv, envSource) : null
  const secret = rawSecret ?? null

  return {
    name,
    url,
    secret,
    orgIds: orgIdsResult.orgIds,
  }
}

function parseWebhookTargets(
  rawTargets: string,
  envSource?: Record<string, unknown>
): NewTicketWebhookConfig[] {
  let parsed: unknown
  try {
    parsed = JSON.parse(rawTargets)
  } catch {
    console.error("[notify] CRIKKET_NOTIFY_WEBHOOK_TARGETS is invalid JSON")
    return []
  }

  if (!Array.isArray(parsed)) {
    console.error(
      "[notify] CRIKKET_NOTIFY_WEBHOOK_TARGETS must be a JSON array"
    )
    return []
  }

  const targets: NewTicketWebhookConfig[] = []
  for (const [index, entry] of parsed.entries()) {
    const target = parseSingleWebhookTarget(entry, index, envSource)
    if (target) {
      targets.push(target)
    }
  }
  return targets
}

function getLegacyWebhookConfig(
  envSource?: Record<string, unknown>
): NewTicketWebhookConfig | null {
  const url = readDeclaredEnvVar("CRIKKET_NOTIFY_WEBHOOK_URL", envSource)
  if (!url) {
    return null
  }

  const rawOrgIds =
    readDeclaredEnvVar("CRIKKET_NOTIFY_WEBHOOK_ORG_IDS", envSource) ?? ""
  const orgIds = rawOrgIds
    .split(",")
    .map((value) => value.trim())
    .filter((value) => value.length > 0)

  return {
    name: DEFAULT_TARGET_NAME,
    url,
    secret:
      readDeclaredEnvVar("CRIKKET_NOTIFY_WEBHOOK_SECRET", envSource) ?? null,
    orgIds: orgIds.length > 0 ? orgIds : null,
  }
}

export function getNewTicketWebhookConfigs(
  envSource?: Record<string, unknown>
): NewTicketWebhookConfig[] {
  const rawTargets = readDeclaredEnvVar(
    "CRIKKET_NOTIFY_WEBHOOK_TARGETS",
    envSource
  )
  if (rawTargets) {
    return parseWebhookTargets(rawTargets, envSource)
  }

  const legacy = getLegacyWebhookConfig(envSource)
  return legacy ? [legacy] : []
}

export function getNewTicketWebhookConfig(
  envSource?: Record<string, unknown>
): NewTicketWebhookConfig | null {
  return getNewTicketWebhookConfigs(envSource)[0] ?? null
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

function matchesTargetOrganization(
  config: NewTicketWebhookConfig,
  organizationId: string
): boolean {
  if (!config.orgIds || config.orgIds.length === 0) {
    return true
  }
  return config.orgIds.includes(organizationId)
}

function formatSafeWebhookError(error: unknown): string {
  if (error instanceof Error) {
    if (error.name === "TimeoutError" || error.name === "AbortError") {
      return "timeout"
    }
    return error.name || "error"
  }
  return "unknown error"
}

async function postNewTicketWebhook(
  payload: ReturnType<typeof buildNewTicketWebhookPayload>,
  config: NewTicketWebhookConfig,
  fetchImpl: typeof fetch
): Promise<number> {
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
    throw new WebhookHttpError(response.status)
  }

  return response.status
}

export async function sendNewTicketWebhook(
  input: NewTicketWebhookInput,
  config: NewTicketWebhookConfig | null = getNewTicketWebhookConfig(),
  fetchImpl: typeof fetch = fetch
): Promise<"disabled" | "skipped" | "sent"> {
  if (!config) {
    return "disabled"
  }
  if (!matchesTargetOrganization(config, input.organizationId)) {
    return "skipped"
  }

  await postNewTicketWebhook(
    buildNewTicketWebhookPayload(input),
    config,
    fetchImpl
  )
  return "sent"
}

export async function sendNewTicketWebhooks(
  input: NewTicketWebhookInput,
  configs: NewTicketWebhookConfig[] = getNewTicketWebhookConfigs(),
  fetchImpl: typeof fetch = fetch,
  context = ""
): Promise<NewTicketWebhookTargetResult[]> {
  if (configs.length === 0) {
    return []
  }

  const label = context.trim() || `new ${input.kind} ${input.id}`
  const payload = buildNewTicketWebhookPayload(input)

  const settled = await Promise.allSettled(
    configs.map(
      async (config, index): Promise<NewTicketWebhookTargetResult> => {
        const targetName = config.name?.trim() || `target-${index + 1}`
        if (!matchesTargetOrganization(config, input.organizationId)) {
          return { name: targetName, status: "skipped" }
        }

        try {
          const httpStatus = await postNewTicketWebhook(
            payload,
            config,
            fetchImpl
          )
          console.info(
            `[notify] ${label} target=${targetName} HTTP ${httpStatus}`
          )
          return { name: targetName, status: "sent", httpStatus }
        } catch (error: unknown) {
          if (error instanceof WebhookHttpError) {
            console.error(
              `[notify] ${label} target=${targetName} webhook failed HTTP ${error.status}`
            )
            return {
              name: targetName,
              status: "failed",
              httpStatus: error.status,
            }
          }
          const reason = formatSafeWebhookError(error)
          console.error(
            `[notify] ${label} target=${targetName} webhook failed (${reason})`
          )
          return { name: targetName, status: "failed" }
        }
      }
    )
  )

  return settled.map((result, index) => {
    if (result.status === "fulfilled") {
      return result.value
    }
    const targetName = configs[index]?.name?.trim() || `target-${index + 1}`
    return { name: targetName, status: "failed" }
  })
}

/** Fire-and-forget wrapper so the webhook never blocks request handlers. */
export function notifyNewTicketWebhookInBackground(
  input: NewTicketWebhookInput,
  context: string
): void {
  Promise.resolve()
    .then(() =>
      sendNewTicketWebhooks(input, getNewTicketWebhookConfigs(), fetch, context)
    )
    .catch((error: unknown) => {
      const reason = formatSafeWebhookError(error)
      console.error(`[notify] ${context} webhook failed (${reason})`)
    })
}
