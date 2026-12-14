/**
 * The document-heading facts a renewal document carries in
 * `renewal_invoices.document_meta_json`.
 *
 * The heading names the franchise, and the meta block names the payment term
 * and sales agent; the proforma's remarks carry the bank transfer details.
 * All four used to be read live at render time, so changing a setting or a
 * merchant's name rewrote the merchant's page for a document that had already
 * gone out. They are snapshotted when the document is created instead.
 *
 * Kept apart from `document-content.ts` (which only knows the strings) and
 * from `invoices.ts` (which reads the database), so a snapshot can be parsed
 * without pulling either in. Pure and runtime-free.
 */

export type DocumentMetaSnapshot = {
  /** `merchants.name`: the brand the heading prints. */
  franchiseName: string | null
  /** e.g. NET30. Null prints no row. */
  paymentTerm: string | null
  /** The agent named on this document. Null prints no row. */
  salesAgent: string | null
  /** Bank transfer details, one printed line per line. Null hides the remarks. */
  bankTransferRemarks: string | null
}

/** The four facts a snapshot is built from, each already resolved. */
export type DocumentMetaInput = {
  franchiseName: string | null
  paymentTerm: string | null
  salesAgent: string | null
  bankTransferRemarks: string | null
}

function trimmed(value: string | null | undefined): string | null {
  const text = value?.trim()
  return text ? text : null
}

/** A snapshot of the heading facts as they stand now. */
export function buildDocumentMetaSnapshot(input: DocumentMetaInput): DocumentMetaSnapshot {
  return {
    franchiseName: trimmed(input.franchiseName),
    paymentTerm: trimmed(input.paymentTerm),
    salesAgent: trimmed(input.salesAgent),
    bankTransferRemarks: trimmed(input.bankTransferRemarks),
  }
}

/**
 * Read `document_meta_json` defensively: mysql2 hands back a parsed object or
 * the raw string depending on driver version, and every row issued before the
 * column existed holds NULL.
 *
 * NULL means "no snapshot", and the caller renders the live values. A row that
 * holds a snapshot is honoured even when every field in it is empty: the
 * document was issued with no payment term, and a term configured afterwards
 * must not appear on it.
 */
export function parseDocumentMetaSnapshot(value: unknown): DocumentMetaSnapshot | null {
  const raw = typeof value === "string" ? safeParse(value) : value
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return null
  }
  const record = raw as Record<string, unknown>
  const read = (key: keyof DocumentMetaSnapshot): string | null => {
    const entry = record[key]
    return typeof entry === "string" && entry.trim() ? entry : null
  }
  return {
    franchiseName: read("franchiseName"),
    paymentTerm: read("paymentTerm"),
    salesAgent: read("salesAgent"),
    bankTransferRemarks: read("bankTransferRemarks"),
  }
}

function safeParse(value: string): unknown {
  try {
    return JSON.parse(value)
  } catch {
    return null
  }
}
