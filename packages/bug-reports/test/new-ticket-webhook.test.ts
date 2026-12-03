import {
  afterAll,
  beforeEach,
  describe,
  expect,
  it,
  mock,
  spyOn,
} from "bun:test"

const CDS_ORG_ID = "QCoNhmZ0gVQnV4VXcLBiMvd035wmsLkV"
const BP_ORG_ID = "whvEWeBUiBvn984MtYuCU2A7YGlEExQg"

const envState: Record<string, string | undefined> = {
  CRIKKET_NOTIFY_WEBHOOK_TARGETS: undefined,
  CRIKKET_NOTIFY_WEBHOOK_URL_CDS: undefined,
  CRIKKET_NOTIFY_WEBHOOK_SECRET_CDS: undefined,
  CRIKKET_NOTIFY_WEBHOOK_URL_BP: undefined,
  CRIKKET_NOTIFY_WEBHOOK_SECRET_BP: undefined,
  CRIKKET_NOTIFY_WEBHOOK_URL: undefined,
  CRIKKET_NOTIFY_WEBHOOK_SECRET: undefined,
  CRIKKET_NOTIFY_WEBHOOK_ORG_IDS: undefined,
}

mock.module("@crikket/env/server", () => ({ env: envState }))

const {
  buildNewTicketWebhookPayload,
  getNewTicketWebhookConfig,
  getNewTicketWebhookConfigs,
  notifyNewTicketWebhookInBackground,
  sendNewTicketWebhook,
  sendNewTicketWebhooks,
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

function createRoutedFetch(
  handler: (url: string, init: RequestInit) => Promise<Response>
) {
  const calls: Call[] = []
  const impl = ((url: string, init: RequestInit) => {
    calls.push({ url, init })
    return handler(url, init)
  }) as unknown as typeof fetch
  return { calls, impl }
}

function waitForBackgroundWork(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 20))
}

function getAuthHeader(call: Call | undefined): string | undefined {
  const headers = call?.init.headers as Record<string, string> | undefined
  return headers?.authorization
}

beforeEach(() => {
  for (const key of Object.keys(envState)) {
    envState[key] = undefined
  }
})

afterAll(() => {
  mock.restore()
})

describe("new-ticket webhook", () => {
  it("is disabled without URL", async () => {
    expect(getNewTicketWebhookConfig()).toBeNull()
    expect(getNewTicketWebhookConfigs()).toEqual([])
    const { calls, impl } = createFetch()
    expect(await sendNewTicketWebhook(baseInput, null, impl)).toBe("disabled")
    expect(await sendNewTicketWebhooks(baseInput, [], impl)).toEqual([])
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
    expect(headers["x-crikket-event"]).toBe("bug_report.created")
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

describe("new-ticket webhook multi-target routing", () => {
  const cdsAndBpTargets = JSON.stringify([
    {
      name: "cds",
      url_env: "CRIKKET_NOTIFY_WEBHOOK_URL_CDS",
      secret_env: "CRIKKET_NOTIFY_WEBHOOK_SECRET_CDS",
      org_ids: [CDS_ORG_ID],
    },
    {
      name: "bp",
      url_env: "CRIKKET_NOTIFY_WEBHOOK_URL_BP",
      secret_env: "CRIKKET_NOTIFY_WEBHOOK_SECRET_BP",
      org_ids: [BP_ORG_ID],
    },
  ])

  function configureCdsAndBpEnv() {
    envState.CRIKKET_NOTIFY_WEBHOOK_TARGETS = cdsAndBpTargets
    envState.CRIKKET_NOTIFY_WEBHOOK_URL_CDS = "https://hook.example.test/cds"
    envState.CRIKKET_NOTIFY_WEBHOOK_SECRET_CDS = "cds-secret"
    envState.CRIKKET_NOTIFY_WEBHOOK_URL_BP = "https://hook.example.test/bp"
    envState.CRIKKET_NOTIFY_WEBHOOK_SECRET_BP = "bp-secret"
  }

  it("routes CDS, BP and foreign orgs according to org_ids", async () => {
    configureCdsAndBpEnv()
    const configs = getNewTicketWebhookConfigs()
    expect(configs).toHaveLength(2)

    const infoSpy = spyOn(console, "info").mockImplementation(() => undefined)
    try {
      const cdsFetch = createFetch(200)
      const cdsResults = await sendNewTicketWebhooks(
        { ...baseInput, organizationId: CDS_ORG_ID },
        configs,
        cdsFetch.impl
      )
      expect(cdsResults).toEqual([
        { name: "cds", status: "sent", httpStatus: 200 },
        { name: "bp", status: "skipped" },
      ])
      expect(cdsFetch.calls).toHaveLength(1)
      expect(cdsFetch.calls[0]?.url).toBe("https://hook.example.test/cds")
      expect(getAuthHeader(cdsFetch.calls[0])).toBe("Bearer cds-secret")

      const bpFetch = createFetch(200)
      const bpResults = await sendNewTicketWebhooks(
        { ...baseInput, organizationId: BP_ORG_ID },
        configs,
        bpFetch.impl
      )
      expect(bpResults).toEqual([
        { name: "cds", status: "skipped" },
        { name: "bp", status: "sent", httpStatus: 200 },
      ])
      expect(bpFetch.calls).toHaveLength(1)
      expect(bpFetch.calls[0]?.url).toBe("https://hook.example.test/bp")
      expect(getAuthHeader(bpFetch.calls[0])).toBe("Bearer bp-secret")

      const foreignFetch = createFetch(200)
      const foreignResults = await sendNewTicketWebhooks(
        { ...baseInput, organizationId: "org_foreign" },
        configs,
        foreignFetch.impl
      )
      expect(foreignResults).toEqual([
        { name: "cds", status: "skipped" },
        { name: "bp", status: "skipped" },
      ])
      expect(foreignFetch.calls).toHaveLength(0)
    } finally {
      infoSpy.mockRestore()
    }
  })

  it("calls all matching targets when org_ids is omitted or empty", async () => {
    const configs = getNewTicketWebhookConfigs({
      CRIKKET_NOTIFY_WEBHOOK_TARGETS: JSON.stringify([
        {
          name: "all-omitted",
          url_env: "HOOK_ONE_URL",
        },
        {
          name: "all-empty",
          url_env: "HOOK_TWO_URL",
          secret_env: "HOOK_TWO_SECRET",
          org_ids: [],
        },
      ]),
      HOOK_ONE_URL: "https://hook.example.test/one",
      HOOK_TWO_URL: "https://hook.example.test/two",
      HOOK_TWO_SECRET: "two-secret",
    })

    const infoSpy = spyOn(console, "info").mockImplementation(() => undefined)
    try {
      const { calls, impl } = createFetch(200)
      const results = await sendNewTicketWebhooks(
        { ...baseInput, organizationId: "org_any" },
        configs,
        impl
      )

      expect(results).toEqual([
        { name: "all-omitted", status: "sent", httpStatus: 200 },
        { name: "all-empty", status: "sent", httpStatus: 200 },
      ])
      expect(calls).toHaveLength(2)
      expect(calls.map((call) => call.url)).toEqual([
        "https://hook.example.test/one",
        "https://hook.example.test/two",
      ])
      expect(getAuthHeader(calls[0])).toBeUndefined()
      expect(getAuthHeader(calls[1])).toBe("Bearer two-secret")
    } finally {
      infoSpy.mockRestore()
    }
  })

  it("isolates non-2xx and thrown errors so healthy targets still succeed without leaking secrets", async () => {
    const infoSpy = spyOn(console, "info").mockImplementation(() => undefined)
    const errorSpy = spyOn(console, "error").mockImplementation(() => undefined)

    try {
      const httpFailFetch = createRoutedFetch((url) => {
        if (url === "https://hook.example.test/failing") {
          return Promise.resolve(new Response("err", { status: 403 }))
        }
        return Promise.resolve(new Response("ok", { status: 200 }))
      })

      const httpResults = await sendNewTicketWebhooks(
        baseInput,
        [
          {
            name: "failing",
            url: "https://hook.example.test/failing",
            secret: "top-secret-a",
          },
          {
            name: "healthy",
            url: "https://hook.example.test/healthy",
            secret: "top-secret-b",
          },
        ],
        httpFailFetch.impl,
        "new bug-report rep_123"
      )

      expect(httpResults).toEqual([
        { name: "failing", status: "failed", httpStatus: 403 },
        { name: "healthy", status: "sent", httpStatus: 200 },
      ])
      expect(httpFailFetch.calls).toHaveLength(2)

      const errorText = errorSpy.mock.calls.flat().join(" ")
      const infoText = infoSpy.mock.calls.flat().join(" ")
      expect(errorText).toContain(
        "[notify] new bug-report rep_123 target=failing webhook failed HTTP 403"
      )
      expect(infoText).toContain(
        "[notify] new bug-report rep_123 target=healthy HTTP 200"
      )
      expect(errorText).not.toContain("top-secret-a")
      expect(errorText).not.toContain("hook.example.test")
      expect(infoText).not.toContain("top-secret-b")
      expect(infoText).not.toContain("hook.example.test")

      errorSpy.mockClear()
      infoSpy.mockClear()

      const throwFetch = createRoutedFetch((url) => {
        if (url.includes("/throws")) {
          return Promise.reject(
            new Error(
              "connect failed https://hook.example.test/throws?secret=top-secret-a"
            )
          )
        }
        return Promise.resolve(new Response("ok", { status: 202 }))
      })

      const throwResults = await sendNewTicketWebhooks(
        baseInput,
        [
          {
            name: "throws",
            url: "https://hook.example.test/throws",
            secret: "top-secret-a",
          },
          {
            name: "healthy",
            url: "https://hook.example.test/healthy",
            secret: "top-secret-b",
          },
        ],
        throwFetch.impl
      )

      expect(throwResults).toEqual([
        { name: "throws", status: "failed" },
        { name: "healthy", status: "sent", httpStatus: 202 },
      ])
      const throwErrorText = errorSpy.mock.calls.flat().join(" ")
      expect(throwErrorText).toContain("target=throws webhook failed")
      expect(throwErrorText).not.toContain("hook.example.test")
      expect(throwErrorText).not.toContain("top-secret-a")
    } finally {
      infoSpy.mockRestore()
      errorSpy.mockRestore()
    }
  })

  it("falls back to legacy single-target env vars when CRIKKET_NOTIFY_WEBHOOK_TARGETS is unset or empty", async () => {
    envState.CRIKKET_NOTIFY_WEBHOOK_URL = "https://hook.example.test/legacy"
    envState.CRIKKET_NOTIFY_WEBHOOK_SECRET = "legacy-secret"
    envState.CRIKKET_NOTIFY_WEBHOOK_ORG_IDS = `${CDS_ORG_ID}, org_x`

    const configsUnset = getNewTicketWebhookConfigs()
    expect(configsUnset).toEqual([
      {
        name: "default",
        url: "https://hook.example.test/legacy",
        secret: "legacy-secret",
        orgIds: [CDS_ORG_ID, "org_x"],
      },
    ])

    envState.CRIKKET_NOTIFY_WEBHOOK_TARGETS = "   "
    expect(getNewTicketWebhookConfigs()).toEqual(configsUnset)

    const infoSpy = spyOn(console, "info").mockImplementation(() => undefined)
    try {
      const { calls, impl } = createFetch(200)
      const results = await sendNewTicketWebhooks(
        { ...baseInput, organizationId: CDS_ORG_ID },
        getNewTicketWebhookConfigs(),
        impl
      )
      expect(results).toEqual([
        { name: "default", status: "sent", httpStatus: 200 },
      ])
      expect(calls).toHaveLength(1)
      expect(calls[0]?.url).toBe("https://hook.example.test/legacy")
      expect(getAuthHeader(calls[0])).toBe("Bearer legacy-secret")

      const skippedFetch = createFetch(200)
      const skippedResults = await sendNewTicketWebhooks(
        { ...baseInput, organizationId: BP_ORG_ID },
        getNewTicketWebhookConfigs(),
        skippedFetch.impl
      )
      expect(skippedResults).toEqual([{ name: "default", status: "skipped" }])
      expect(skippedFetch.calls).toHaveLength(0)
    } finally {
      infoSpy.mockRestore()
    }
  })

  it("handles invalid JSON, invalid target entries, and missing URL envs without throwing", () => {
    const errorSpy = spyOn(console, "error").mockImplementation(() => undefined)
    try {
      expect(
        getNewTicketWebhookConfigs({
          CRIKKET_NOTIFY_WEBHOOK_TARGETS: "{invalid-json",
          CRIKKET_NOTIFY_WEBHOOK_URL: "https://hook.example.test/legacy",
        })
      ).toEqual([])

      expect(
        getNewTicketWebhookConfigs({
          CRIKKET_NOTIFY_WEBHOOK_TARGETS: '{"name":"not-an-array"}',
        })
      ).toEqual([])

      expect(
        getNewTicketWebhookConfigs({
          CRIKKET_NOTIFY_WEBHOOK_TARGETS: "[]",
          CRIKKET_NOTIFY_WEBHOOK_URL: "https://hook.example.test/legacy",
        })
      ).toEqual([])

      const partialConfigs = getNewTicketWebhookConfigs({
        CRIKKET_NOTIFY_WEBHOOK_TARGETS: JSON.stringify([
          { url_env: "HOOK_A_URL" },
          { name: "missing-url-env" },
          { name: "bad-org-ids", url_env: "HOOK_A_URL", org_ids: "org_a" },
          { name: "unset-url", url_env: "HOOK_MISSING_URL" },
          {
            name: "valid-target",
            url_env: "HOOK_VALID_URL",
            secret_env: "HOOK_VALID_SECRET",
            org_ids: ["org_a"],
          },
        ]),
        HOOK_A_URL: "https://hook.example.test/unused",
        HOOK_VALID_URL: "https://hook.example.test/valid",
        HOOK_VALID_SECRET: "valid-secret",
      })

      expect(partialConfigs).toEqual([
        {
          name: "valid-target",
          url: "https://hook.example.test/valid",
          secret: "valid-secret",
          orgIds: ["org_a"],
        },
      ])

      const errorText = errorSpy.mock.calls.flat().join(" ")
      expect(errorText).not.toContain("valid-secret")
      expect(errorText).not.toContain("hook.example.test")
    } finally {
      errorSpy.mockRestore()
    }
  })

  it("reads dynamic env var names from process.env when not declared in server env", () => {
    const dynamicUrlKey = "CRIKKET_TEST_DYNAMIC_WEBHOOK_URL"
    const dynamicSecretKey = "CRIKKET_TEST_DYNAMIC_WEBHOOK_SECRET"
    process.env[dynamicUrlKey] = "https://hook.example.test/dynamic"
    process.env[dynamicSecretKey] = "dynamic-secret"
    envState.CRIKKET_NOTIFY_WEBHOOK_TARGETS = JSON.stringify([
      {
        name: "dynamic",
        url_env: dynamicUrlKey,
        secret_env: dynamicSecretKey,
      },
    ])

    try {
      expect(getNewTicketWebhookConfigs()).toEqual([
        {
          name: "dynamic",
          url: "https://hook.example.test/dynamic",
          secret: "dynamic-secret",
          orgIds: null,
        },
      ])
    } finally {
      Reflect.deleteProperty(process.env, dynamicUrlKey)
      Reflect.deleteProperty(process.env, dynamicSecretKey)
    }
  })

  it("dispatches fire-and-forget background notifications across multiple targets", async () => {
    envState.CRIKKET_NOTIFY_WEBHOOK_TARGETS = JSON.stringify([
      {
        name: "cds",
        url_env: "CRIKKET_NOTIFY_WEBHOOK_URL_CDS",
        secret_env: "CRIKKET_NOTIFY_WEBHOOK_SECRET_CDS",
      },
      {
        name: "bp",
        url_env: "CRIKKET_NOTIFY_WEBHOOK_URL_BP",
        secret_env: "CRIKKET_NOTIFY_WEBHOOK_SECRET_BP",
      },
    ])
    envState.CRIKKET_NOTIFY_WEBHOOK_URL_CDS = "https://hook.example.test/cds"
    envState.CRIKKET_NOTIFY_WEBHOOK_SECRET_CDS = "cds-secret"
    envState.CRIKKET_NOTIFY_WEBHOOK_URL_BP = "https://hook.example.test/bp"
    envState.CRIKKET_NOTIFY_WEBHOOK_SECRET_BP = "bp-secret"

    const originalFetch = globalThis.fetch
    const infoSpy = spyOn(console, "info").mockImplementation(() => undefined)
    const errorSpy = spyOn(console, "error").mockImplementation(() => undefined)
    const calledUrls: string[] = []

    globalThis.fetch = ((url: string) => {
      calledUrls.push(url)
      if (url.endsWith("/cds")) {
        return Promise.resolve(new Response("fail", { status: 502 }))
      }
      return Promise.resolve(new Response("ok", { status: 200 }))
    }) as unknown as typeof fetch

    try {
      notifyNewTicketWebhookInBackground(baseInput, "new bug-report rep_123")
      await waitForBackgroundWork()

      expect(calledUrls).toEqual([
        "https://hook.example.test/cds",
        "https://hook.example.test/bp",
      ])
      expect(errorSpy.mock.calls.flat().join(" ")).toContain(
        "[notify] new bug-report rep_123 target=cds webhook failed HTTP 502"
      )
      expect(infoSpy.mock.calls.flat().join(" ")).toContain(
        "[notify] new bug-report rep_123 target=bp HTTP 200"
      )
    } finally {
      globalThis.fetch = originalFetch
      infoSpy.mockRestore()
      errorSpy.mockRestore()
    }
  })
})
