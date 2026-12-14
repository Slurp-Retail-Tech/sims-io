import { NextRequest, NextResponse } from "next/server"

import { resolveApiUser } from "@/lib/api-auth"
import { errorResponse, notFound, serverError } from "@/lib/api-errors"
import { withRequestContext } from "@/lib/api-request-context"
import {
  loadFranchiseSwitches,
  setGroupInvoiceEnabled,
  updateOutletSwitches,
} from "@/lib/renewal/billing-switches"
import { SUBSCRIPTIONS_MANAGE_PATH } from "@/lib/renewal/designation-access"

export const dynamic = "force-dynamic"
export const runtime = "nodejs"

type RouteContext = { params: Promise<{ franchiseId: string }> }

const IDENTIFIER = /^[A-Za-z0-9_.:-]{1,120}$/

/** Where staff open the switches from; reading them needs any of these. */
const VIEW_PATHS = [
  SUBSCRIPTIONS_MANAGE_PATH,
  "/renewal-retention/renewal-due",
  "/renewal-retention/billing-profiles",
]

/** GET — a franchise's billing switches, every outlet included, with recent changes. */
export const GET = withRequestContext("/api/renewals/subscriptions/[franchiseId]/switches", handleGet as never)

async function handleGet(request: NextRequest, context: RouteContext): Promise<Response> {
  const auth = await resolveApiUser(request, { allowedPaths: VIEW_PATHS })
  if ("response" in auth) {
    return auth.response
  }
  const { franchiseId } = await context.params
  if (!IDENTIFIER.test(franchiseId)) {
    return notFound("Franchise not found.")
  }
  try {
    const switches = await loadFranchiseSwitches(franchiseId)
    return switches ? NextResponse.json({ switches }) : notFound("No subscriptions under this franchise.")
  } catch (error) {
    return serverError("renewals/subscriptions/[franchiseId]/switches", error, "Unable to load the switches.")
  }
}

/**
 * PATCH — change one switch. Needs the subscriptions manage key.
 *
 * `{ groupInvoiceEnabled }` for the franchise, or `{ outletId, ... }` with
 * any of `isActive`, `billingHold` + `holdReason`, `billedBy` +
 * `resellerName` for one outlet. Every change is recorded with who made it.
 */
export const PATCH = withRequestContext("/api/renewals/subscriptions/[franchiseId]/switches", handlePatch as never)

async function handlePatch(request: NextRequest, context: RouteContext): Promise<Response> {
  const auth = await resolveApiUser(request, { allowedPaths: [SUBSCRIPTIONS_MANAGE_PATH] })
  if ("response" in auth) {
    return auth.response
  }
  const { franchiseId } = await context.params
  if (!IDENTIFIER.test(franchiseId)) {
    return notFound("Franchise not found.")
  }

  let body: unknown
  try {
    body = await request.json()
  } catch {
    return errorResponse("Invalid JSON body.", 400)
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return errorResponse("Invalid request body.", 400)
  }
  const input = body as Record<string, unknown>

  try {
    let outcome
    if (input.outletId === undefined) {
      if (typeof input.groupInvoiceEnabled !== "boolean") {
        return errorResponse("Send groupInvoiceEnabled, or an outletId with the outlet's switches.", 400)
      }
      outcome = await setGroupInvoiceEnabled(franchiseId, input.groupInvoiceEnabled, auth.user.id)
    } else {
      if (typeof input.outletId !== "string" || !IDENTIFIER.test(input.outletId)) {
        return notFound("Outlet not found.")
      }
      const { outletId, ...switches } = input
      outcome = await updateOutletSwitches(franchiseId, outletId as string, switches, auth.user.id)
    }

    if (!outcome.ok) {
      return NextResponse.json({ error: outcome.message, errors: outcome.errors ?? [] }, { status: outcome.status })
    }
    return NextResponse.json({ changed: outcome.changed, switches: await loadFranchiseSwitches(franchiseId) })
  } catch (error) {
    return serverError("renewals/subscriptions/[franchiseId]/switches", error, "Unable to save the change.")
  }
}
