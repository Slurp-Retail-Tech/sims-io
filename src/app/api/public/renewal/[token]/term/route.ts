import { NextRequest, NextResponse } from "next/server"
import { z } from "zod"

import { errorResponse, serverError } from "@/lib/api-errors"
import { withRequestContext } from "@/lib/api-request-context"
import { loadPublicInvoice, recordLinkEvent } from "@/lib/renewal/public-invoice"
import { changeInvoiceTerm } from "@/lib/renewal/term-change-actions"
import { agreedTermOnlyMessage } from "@/lib/renewal/term-wording"
import type { TermChangeResult } from "@/lib/renewal/term-change-actions"
import { parseJsonBody } from "@/lib/validation"

import { guardPublicRequest, viewFor } from "../helpers"

export const dynamic = "force-dynamic"
export const runtime = "nodejs"

type RouteContext = { params: Promise<{ token: string }> }

const bodySchema = z.object({
  term: z.enum(["annually", "bi_annually"]),
})

const REASONS: Record<
  Extract<TermChangeResult, { ok: false }>["reason"],
  { status: number; message: string }
> = {
  not_payable: { status: 409, message: "This invoice can no longer be changed." },
  term_unavailable: { status: 400, message: "That term is not available for this renewal." },
  // Replaced by `agreedTermOnlyMessage` below, which names the term.
  agreed_term_only: { status: 400, message: "That term is not available for this renewal." },
  requires_approval: {
    status: 409,
    message: "That term needs a price review before it can be offered. Please contact us.",
  },
  no_plan: { status: 409, message: "This renewal cannot be repriced. Please contact us." },
}

/**
 * POST — switch the invoice to a different term.
 *
 * An open payment session holds the old amount at the gateway, so a change
 * that will apply supersedes it. The gateway's copy simply expires; nothing
 * was charged. A refused term changes nothing.
 * The response is the whole refreshed view, so the page needs no second call.
 */
export const POST = withRequestContext(
  "/api/public/renewal/[token]/term",
  handlePost as never
)

async function handlePost(request: NextRequest, context: RouteContext): Promise<Response> {
  const { token } = await context.params
  const guard = await guardPublicRequest(request, token, "mutate")
  if (!guard.ok) {
    return guard.response
  }
  const { loaded, ip, userAgent, isStaff } = guard.context

  const body = await parseJsonBody(request, bodySchema)
  if (!body.ok) {
    return body.response
  }

  try {
    // Decided in full first: only a change that will be written supersedes
    // the live session and puts a pending invoice back to issued. A refused
    // term leaves the merchant's payment exactly where it was.
    const outcome = await changeInvoiceTerm(loaded, body.data.term, {
      actor: isStaff ? "staff" : "merchant",
      reopenReason: "Payment session superseded by a term change",
    })

    if (!outcome.ok) {
      const mapped = REASONS[outcome.reason]
      const message =
        outcome.reason === "agreed_term_only"
          ? agreedTermOnlyMessage(body.data.term, loaded.items.length > 1 ? "renewal" : "outlet")
          : mapped.message
      return errorResponse(message, mapped.status)
    }

    if (outcome.changed && !isStaff) {
      await recordLinkEvent(loaded.invoice.id, "term_changed", {
        ip,
        userAgent,
        payload: { term: body.data.term },
      })
    }

    const refreshed = await loadPublicInvoice(token)
    if (!refreshed) {
      return errorResponse("This renewal link is not valid.", 404)
    }
    return NextResponse.json(await viewFor(refreshed), {
      headers: { "Cache-Control": "private, no-store" },
    })
  } catch (error) {
    return serverError("public/renewal/[token]/term", error, "Unable to change the term.")
  }
}
