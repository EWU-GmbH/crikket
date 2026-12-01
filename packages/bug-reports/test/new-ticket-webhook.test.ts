import { describe, expect, it, mock } from "bun:test"

mock.module("@crikket/env/server", () => ({
  env: {
    CRIKKET_NOTIFY_WEBHOOK_URL: undefined,
    CRIKKET_NOTIFY_WEBHOOK_SECRET: undefined,
    CRIKKET_NOTIFY_WEBHOOK_ORG_IDS: undefined,
  },
}))

const {
  buildNewTicketWebhookPayload,
  getNewTicketWebhookConfig,
  sendNewTicketWebhook,
} = await import("../src/lib/notifications/notify-webhook")

const baseInput = {
  kind: "bug-report" as const,
  id: "rep_123",
  organizationId: "org_a",
  title: "Button kaputt",
  description: "Beim Klick passiert nichts",
  priority: "high",
  pageUrl: "https://app.example.test/page",
  ticketUrl: "https://report.example.test/s/rep_123",
  hasReporterEmail: true,
  submittedAt: new Date("2026-12-01T17:00:00.000Z"),
}

type Call = { url: string; init: RequestInit }

function createFetch(status = 200) {
  const calls: Call[] = []
  const impl = ((url: string, init: RequestInit) => {
    calls.push({ url, init })
    return Promise.resolve(new Response("{}", { status }))
  }) as unknown as typeof fetch
  return { calls, impl }
}

describe("new-ticket webhook", () => {
  it("is disabled without URL", async () => {
    expect(getNewTicketWebhookConfig()).toBeNull()
    const { calls, impl } = createFetch()
    expect(await sendNewTicketWebhook(baseInput, null, impl)).toBe("disabled")
    expect(calls).toHaveLength(0)
  })

  it("posts JSON with bearer header", async () => {
    const { calls, impl } = createFetch()
    const result = await sendNewTicketWebhook(
      baseInput,
      { url: "https://hook.example.test/x", secret: "s3cret" },
      impl
    )
    expect(result).toBe("sent")
    expect(calls).toHaveLength(1)
    const headers = calls[0]?.init.headers as Record<string, string>
    expect(headers.authorization).toBe("Bearer s3cret")
    expect(headers["content-type"]).toBe("application/json")
    const body = JSON.parse(String(calls[0]?.init.body))
    expect(body.event).toBe("bug_report.created")
    expect(body.id).toBe("rep_123")
    expect(body.hasReporterEmail).toBe(true)
    expect(body).not.toHaveProperty("reporterEmail")
  })

  it("omits authorization without secret", async () => {
    const { calls, impl } = createFetch()
    await sendNewTicketWebhook(
      { ...baseInput, kind: "feature-request" },
      { url: "https://hook.example.test/x" },
      impl
    )
    const headers = calls[0]?.init.headers as Record<string, string>
    expect(headers.authorization).toBeUndefined()
    expect(JSON.parse(String(calls[0]?.init.body)).event).toBe(
      "feature_request.created"
    )
  })

  it("skips organizations outside the allow list", async () => {
    const { calls, impl } = createFetch()
    const result = await sendNewTicketWebhook(
      baseInput,
      { url: "https://hook.example.test/x", orgIds: ["org_b"] },
      impl
    )
    expect(result).toBe("skipped")
    expect(calls).toHaveLength(0)
  })

  it("throws on non-2xx without leaking the secret", async () => {
    const { impl } = createFetch(401)
    const promise = sendNewTicketWebhook(
      baseInput,
      { url: "https://hook.example.test/x", secret: "s3cret" },
      impl
    )
    await expect(promise).rejects.toThrow("HTTP 401")
    await promise.catch((error: Error) => {
      expect(error.message).not.toContain("s3cret")
      expect(error.message).not.toContain("hook.example.test")
    })
  })

  it("truncates very long descriptions", () => {
    const payload = buildNewTicketWebhookPayload({
      ...baseInput,
      description: "x".repeat(5000),
    })
    expect(payload.description?.length).toBe(4001)
  })
})
