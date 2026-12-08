import { NextRequest, NextResponse } from "next/server"

import { resolveApiUser } from "@/lib/api-auth"
import { errorResponse, serverError } from "@/lib/api-errors"
import { withRequestContext } from "@/lib/api-request-context"
import { BookImportInputError, dryRunBookImport } from "@/lib/renewal/book-import"
import { PLANS_MANAGE_KEY } from "@/lib/renewal/book-import-access"
import { BookFileError } from "@/lib/renewal/book-import-parse"

import { readBookUpload } from "../helpers"

export const dynamic = "force-dynamic"
export const runtime = "nodejs"

/**
 * POST — read the renewal book and report what committing it would change.
 * Writes nothing. Needs the Plan Catalog manage key, the same key that
 * opens the page (see `book-import-access.ts` for why).
 */
export const POST = withRequestContext("/api/renewals/import/dry-run", handlePost)

async function handlePost(request: NextRequest): Promise<Response> {
  const auth = await resolveApiUser(request, { allowedPaths: [PLANS_MANAGE_KEY] })
  if ("response" in auth) {
    return auth.response
  }
  const upload = await readBookUpload(request)
  if (upload instanceof Response) {
    return upload
  }

  try {
    const report = await dryRunBookImport(upload.fileName, upload.bytes, upload.options)
    return NextResponse.json({ report })
  } catch (error) {
    if (error instanceof BookFileError) {
      return errorResponse(error.message, 400)
    }
    if (error instanceof BookImportInputError) {
      return errorResponse(error.message, 422)
    }
    return serverError("renewals/import/dry-run", error, "Unable to read the renewal book.")
  }
}
