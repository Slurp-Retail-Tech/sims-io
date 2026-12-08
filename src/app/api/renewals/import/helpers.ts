import type { NextRequest } from "next/server"

import { errorResponse } from "@/lib/api-errors"
import { MAX_BOOK_BYTES } from "@/lib/renewal/book-import-parse"
import { parseImportOptionsInput, type ImportOptionsInput } from "@/lib/renewal/book-import-plan"

const ACCEPTED = /\.(xlsx|csv)$/i
/** The multipart envelope and the options field, on top of the file itself. */
const FORM_OVERHEAD_BYTES = 512 * 1024
const MAX_BODY_BYTES = MAX_BOOK_BYTES + FORM_OVERHEAD_BYTES

export type BookUpload = {
  fileName: string
  bytes: Buffer
  options: ImportOptionsInput
  /** The dry run's file hash, sent back on commit. */
  sha256: string | null
}

const TOO_LARGE = `The file is over ${MAX_BOOK_BYTES / 1024 / 1024} MB, which is far larger than a renewal book.`

/**
 * The request body, read up to `MAX_BODY_BYTES` and no further, so an
 * oversized upload is refused before it is buffered, whether or not it
 * declares its length.
 */
async function readCappedBody(request: NextRequest): Promise<Uint8Array<ArrayBuffer> | null> {
  const declared = Number(request.headers.get("content-length") ?? "")
  if (Number.isFinite(declared) && declared > MAX_BODY_BYTES) {
    return null
  }
  if (!request.body) {
    return new Uint8Array()
  }
  const reader = request.body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    total += value.byteLength
    if (total > MAX_BODY_BYTES) {
      await reader.cancel().catch(() => undefined)
      return null
    }
    chunks.push(value)
  }
  const body = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    body.set(chunk, offset)
    offset += chunk.byteLength
  }
  return body
}

/**
 * Read the import form: the book (`file`), the plan choices (`options`, a
 * JSON string) and, on commit, the dry run's `sha256`. Returns a 400, 413 or
 * 422 response when any of it is unusable.
 */
export async function readBookUpload(request: NextRequest): Promise<BookUpload | Response> {
  const body = await readCappedBody(request)
  if (!body) {
    return errorResponse(TOO_LARGE, 413)
  }
  let form: FormData
  try {
    form = await new Response(body, {
      headers: { "content-type": request.headers.get("content-type") ?? "" },
    }).formData()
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
    return errorResponse(TOO_LARGE, 413)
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
