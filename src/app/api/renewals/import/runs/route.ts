import { NextRequest, NextResponse } from "next/server"

import { resolveApiUser } from "@/lib/api-auth"
import { serverError } from "@/lib/api-errors"
import { withRequestContext } from "@/lib/api-request-context"
import { listBookImportRuns } from "@/lib/renewal/book-import"
import { PLANS_MANAGE_KEY } from "@/lib/renewal/book-import-access"

export const dynamic = "force-dynamic"
export const runtime = "nodejs"

/** GET — the latest committed imports, newest first. Same key as the page. */
export const GET = withRequestContext("/api/renewals/import/runs", handleGet)

async function handleGet(request: NextRequest): Promise<Response> {
  const auth = await resolveApiUser(request, { allowedPaths: [PLANS_MANAGE_KEY] })
  if ("response" in auth) {
    return auth.response
  }
  try {
    return NextResponse.json({ runs: await listBookImportRuns() })
  } catch (error) {
    return serverError("renewals/import/runs", error, "Unable to load past imports.")
  }
}
