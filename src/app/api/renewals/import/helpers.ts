import type { NextRequest } from "next/server"

import { errorResponse } from "@/lib/api-errors"
import { parseImportOptionsInput, type ImportOptionsInput } from "@/lib/renewal/book-import-plan"

/** A renewal book is a few hundred kilobytes; this leaves ample room. */
const MAX_BOOK_BYTES = 10 * 1024 * 1024
const ACCEPTED = /\.(xlsx|xls|csv)$/i

export type BookUpload = {
  fileName: string
  bytes: Buffer
  options: ImportOptionsInput
  /** The dry run's file hash, sent back on commit. */
  sha256: string | null
}

/**
 * Read the import form: the book (`file`), the plan choices (`options`, a
 * JSON string) and, on commit, the dry run's `sha256`. Returns a 400/422
 * response when any of it is unusable.
 */
export async function readBookUpload(request: NextRequest): Promise<BookUpload | Response> {
  let form: FormData
  try {
    form = await request.formData()
  } catch {
    return errorResponse("Send the book as multipart form data.", 400)
  }
  const file = form.get("file")
  if (!(file instanceof File)) {
    return errorResponse("Choose the renewal book to import.", 400)
  }
  if (!ACCEPTED.test(file.name)) {
    return errorResponse("Import the renewal book as an .xlsx or .csv file.", 400)
  }
  if (file.size > MAX_BOOK_BYTES) {
    return errorResponse("The file is over 10 MB, which is far larger than a renewal book.", 400)
  }

  let rawOptions: unknown = {}
  const optionsField = form.get("options")
  if (typeof optionsField === "string" && optionsField.trim()) {
    try {
      rawOptions = JSON.parse(optionsField)
    } catch {
      return errorResponse("The import options are not readable.", 422)
    }
  }
  const options = parseImportOptionsInput(rawOptions)
  if (!options.ok) {
    return errorResponse(options.message, 422)
  }

  const shaField = form.get("sha256")
  const sha256 = typeof shaField === "string" && /^[0-9a-f]{64}$/.test(shaField) ? shaField : null

  return {
    fileName: file.name,
    bytes: Buffer.from(await file.arrayBuffer()),
    options: options.value,
    sha256,
  }
}
