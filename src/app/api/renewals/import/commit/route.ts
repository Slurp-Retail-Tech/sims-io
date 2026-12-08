import { NextRequest, NextResponse } from "next/server"

import { resolveApiUser } from "@/lib/api-auth"
import { errorResponse, forbidden, serverError } from "@/lib/api-errors"
import { withRequestContext } from "@/lib/api-request-context"
import { BookImportConflictError, BookImportInputError, commitBookImport } from "@/lib/renewal/book-import"
import { PLANS_MANAGE_KEY, evaluateImportAccess } from "@/lib/renewal/book-import-access"
import { BookFileError } from "@/lib/renewal/book-import-parse"

import { readBookUpload } from "../helpers"

export const dynamic = "force-dynamic"
export const runtime = "nodejs"

/**
 * POST — commit the renewal book previewed by a dry run (same file, same
 * options, plus the dry run's `sha256`).
 *
 * Commit writes plan assignments, billing profiles, contacts, renewal PICs
 * and outlet billing flags, so it needs every key that governs those one at
 * a time: Plan Catalog manage, Billing Profiles manage, Subscriptions manage
 * and Contacts. Approving imported prices also needs the approve-override
 * key, and the person committing is recorded as the approver.
 */
export const POST = withRequestContext("/api/renewals/import/commit", handlePost)

async function handlePost(request: NextRequest): Promise<Response> {
  const auth = await resolveApiUser(request, { allowedPaths: [PLANS_MANAGE_KEY] })
  if ("response" in auth) {
    return auth.response
  }
  const access = evaluateImportAccess(auth.user)
  if (!access.canCommit) {
    return forbidden(`Committing the import also needs: ${access.missingForCommit.join(", ")}.`)
  }

  const upload = await readBookUpload(request)
  if (upload instanceof Response) {
    return upload
  }
  if (upload.options.approvePrices && !access.canApprovePrices) {
    return forbidden("Approving imported prices needs the Plan Catalog approve-override key.")
  }
  if (!upload.sha256) {
    return errorResponse("Run the dry run first, then commit.", 400)
  }
  // Approval is bound to the list the dry run showed for this file; without
  // that list nothing is approved, so refuse rather than commit pending.
  if (upload.options.approvePrices && upload.options.approvedKeys === null) {
    return errorResponse("Run the dry run again so the approvals can be reviewed, then commit.", 400)
  }

  try {
    const report = await commitBookImport({
      fileName: upload.fileName,
      bytes: upload.bytes,
      input: upload.options,
      expectedSha256: upload.sha256,
      userId: auth.user.id,
    })
    return NextResponse.json({ report })
  } catch (error) {
    if (error instanceof BookFileError) {
      return errorResponse(error.message, 400)
    }
    if (error instanceof BookImportInputError) {
      return errorResponse(error.message, 422)
    }
    if (error instanceof BookImportConflictError) {
      return errorResponse(error.message, 409)
    }
    return serverError("renewals/import/commit", error, "Unable to commit the renewal book.")
  }
}
