import { NextRequest, NextResponse } from "next/server"

import { resolveApiUser } from "@/lib/api-auth"
import { notFound, serverError } from "@/lib/api-errors"
import { withRequestContext } from "@/lib/api-request-context"
import { getBookImportRun } from "@/lib/renewal/book-import"
import { PLANS_MANAGE_KEY } from "@/lib/renewal/book-import-access"

export const dynamic = "force-dynamic"
export const runtime = "nodejs"

type RouteContext = { params: Promise<{ runId: string }> }

/** GET — one committed import with the outcome of every row. Same key as the page. */
export const GET = withRequestContext("/api/renewals/import/runs/[runId]", handleGet as never)

async function handleGet(request: NextRequest, context: RouteContext): Promise<Response> {
  const auth = await resolveApiUser(request, { allowedPaths: [PLANS_MANAGE_KEY] })
  if ("response" in auth) {
    return auth.response
  }
  const { runId } = await context.params
  if (!/^\d+$/.test(runId)) {
    return notFound("Import not found.")
  }
  try {
    const run = await getBookImportRun(runId)
    return run ? NextResponse.json({ run }) : notFound("Import not found.")
  } catch (error) {
    return serverError("renewals/import/runs/[runId]", error, "Unable to load the import.")
  }
}
