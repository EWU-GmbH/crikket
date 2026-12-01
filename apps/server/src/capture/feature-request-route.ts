import { notifyOwnersAboutNewSubmissionInBackground } from "@crikket/bug-reports/lib/notifications/notify-new-report"
import { notifyNewTicketWebhookInBackground } from "@crikket/bug-reports/lib/notifications/notify-webhook"
import { db } from "@crikket/db"
import { featureRequest } from "@crikket/db/schema/feature-request"
import {
  createKanCard,
  getKanCardUrl,
  getKanListPublicIdForOrganization,
} from "@crikket/kan/client"
import { ORPCError } from "@orpc/server"
import { nanoid } from "nanoid"
import { z } from "zod"
import { assertReporterEmailIfRequired } from "./reporter-email-policy"
import {
  authorizeCaptureSubmitRequest,
  buildJsonResponse,
  toCaptureErrorResponse,
} from "./shared"

const featureRequestInputSchema = z.object({
  title: z.string().trim().min(1).max(200),
  description: z.string().trim().max(4000).optional().default(""),
  reporterEmail: z.email().trim().max(320).optional(),
  pageUrl: z.string().trim().max(2000).optional(),
  pageTitle: z.string().trim().max(500).optional(),
})

/**
 * Widget feature wishes → Kan "Feature Requests" list + `feature_request` row
 * (needed for resolution notifications). Does NOT create a Crikket bug report.
 */
export async function handleFeatureRequest(input: {
  request: Request
}): Promise<Response> {
  const route = "/api/embed/feature-requests"
  let keyId: string | null = null
  let origin: string | null = null

  try {
    const authorization = await authorizeCaptureSubmitRequest({
      request: input.request,
      route,
    })
    if (authorization instanceof Response) {
      return authorization
    }

    keyId = authorization.keyId
    origin = authorization.origin

    const body = featureRequestInputSchema.parse(
      (await input.request.json()) as unknown
    )

    assertReporterEmailIfRequired(body.reporterEmail)

    const listPublicId = getKanListPublicIdForOrganization({
      kind: "featureRequests",
      organizationId: authorization.organizationId,
    })
    if (!listPublicId) {
      throw new ORPCError("BAD_REQUEST", {
        message: "Kan feature-request integration is not configured.",
      })
    }

    const featureRequestId = nanoid(12)
    const createdAt = new Date()

    const descriptionParts = [
      body.description,
      body.pageUrl ? `Page: ${body.pageUrl}` : "",
      body.pageTitle ? `Page title: ${body.pageTitle}` : "",
      body.reporterEmail ? `Reporter: ${body.reporterEmail}` : "",
      `Crikket feature request: ${featureRequestId}`,
      `Origin: ${authorization.origin}`,
      "Source: Crikket widget feature request.",
    ].filter((line) => line.length > 0)

    const card = await createKanCard({
      title: body.title,
      description: descriptionParts.join("\n\n"),
      listPublicId,
    })

    if (!card) {
      throw new ORPCError("INTERNAL_SERVER_ERROR", {
        message: "Unable to create Kan card for feature request.",
      })
    }

    await db.insert(featureRequest).values({
      id: featureRequestId,
      organizationId: authorization.organizationId,
      reporterEmail: body.reporterEmail ?? null,
      title: body.title,
      description: body.description || null,
      status: "open",
      kanCardPublicId: card.publicId,
      createdAt,
    })

    // Notify org owners about the new feature request.
    notifyOwnersAboutNewSubmissionInBackground(
      {
        kind: "feature-request",
        organizationId: authorization.organizationId,
        title: body.title,
        description: body.description,
        reporterEmail: body.reporterEmail,
        submittedAt: createdAt,
        pageUrl: body.pageUrl,
        pageTitle: body.pageTitle,
        ticketUrl: getKanCardUrl(card.publicId),
      },
      `new feature-request ${card.publicId}`
    )

    // Outbound new-ticket webhook (no-op unless CRIKKET_NOTIFY_WEBHOOK_URL is set).
    notifyNewTicketWebhookInBackground(
      {
        kind: "feature-request",
        id: featureRequestId,
        organizationId: authorization.organizationId,
        title: body.title,
        description: body.description,
        pageUrl: body.pageUrl,
        ticketUrl: getKanCardUrl(card.publicId),
        hasReporterEmail: Boolean(body.reporterEmail),
        submittedAt: createdAt,
      },
      `new feature-request ${card.publicId}`
    )

    return buildJsonResponse(
      {
        cardPublicId: card.publicId,
        ok: true,
      },
      {
        headers: authorization.rateLimitHeaders,
      }
    )
  } catch (error) {
    if (error instanceof SyntaxError) {
      return toCaptureErrorResponse(
        new ORPCError("BAD_REQUEST", {
          message: "Invalid JSON in feature request.",
        }),
        {
          keyId,
          method: input.request.method,
          origin,
          route,
        }
      )
    }

    return toCaptureErrorResponse(error, {
      keyId,
      method: input.request.method,
      origin,
      route,
    })
  }
}
