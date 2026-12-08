/**
 * Invoice numbering and the merchant-facing token.
 *
 * Numbers follow Slurp's existing convention, `PI-{YYYY}/{MM}-{NNN}` for a
 * proforma and `INV-{YYYY}/{MM}-{NNN}` for the tax invoice that settles it.
 * A proforma issued as a quotation is `QT-{YYYY}/{MM}-{NNN}` instead. The
 * series are independent and reset each month.
 *
 * The three prefixes are settings (migration 046), so SIMS can stay clear of
 * the finance tool's own PI- numbers. The `series` argument names the kind of
 * document; the prefix printed is whatever Settings holds for that kind, PI,
 * QT and INV by default. The counter is kept per prefix, not per kind: a new
 * prefix starts at 001, returning to an old one continues where it stopped,
 * and two kinds that ever share a prefix share its counter. No number can be
 * issued twice.
 *
 * Allocation takes the counter row for its series and month with a
 * `FOR UPDATE` lock, inside the same transaction that inserts the invoice. The
 * obvious alternative — `MAX(invoice_number) + 1` under a unique constraint —
 * turns every concurrent allocation into a failed insert and a retry, and the
 * nightly run allocates in bursts.
 */

import { randomBytes } from "node:crypto"

import type { PoolConnection, ResultSetHeader, RowDataPacket } from "mysql2/promise"

export type InvoiceSeries = "PI" | "INV" | "QT"

/** The prefixes configured in Settings, by document kind. */
export type NumberPrefixes = {
  proforma: string
  quotation: string
  taxInvoice: string
}

export const DEFAULT_NUMBER_PREFIXES: NumberPrefixes = {
  proforma: "PI",
  quotation: "QT",
  taxInvoice: "INV",
}

/** Two to six capital letters, the shape every prefix must have. */
export const NUMBER_PREFIX_PATTERN = /^[A-Z]{2,6}$/

export function isValidNumberPrefix(value: unknown): value is string {
  return typeof value === "string" && NUMBER_PREFIX_PATTERN.test(value)
}

/**
 * The prefix a kind of document is numbered under. A stored value that is not
 * a valid prefix (a hand-edited row) falls back to the default for that kind
 * rather than printing something malformed.
 */
export function prefixForSeries(
  series: InvoiceSeries,
  configured: Partial<NumberPrefixes> | null | undefined
): string {
  const key: keyof NumberPrefixes =
    series === "PI" ? "proforma" : series === "QT" ? "quotation" : "taxInvoice"
  const value = configured?.[key]
  return isValidNumberPrefix(value) ? value : DEFAULT_NUMBER_PREFIXES[key]
}

/** Zero-padding of the per-month counter, e.g. 014. Overflows to 4 digits. */
const SEQUENCE_PAD = 3

/**
 * Allocate the next number for a kind of document in a given month.
 *
 * The prefix is read from Settings on the same connection, so the number and
 * the prefix it was issued under come from one consistent read.
 *
 * MUST be called on the connection running the invoice insert, so the counter
 * and the row it numbers commit or roll back together. Allocating on the pool
 * would burn a number whenever the surrounding transaction failed.
 */
export async function allocateInvoiceNumber(
  connection: PoolConnection,
  series: InvoiceSeries,
  issueDate: string
): Promise<string> {
  const match = /^(\d{4})-(\d{2})/.exec(issueDate)
  if (!match) {
    throw new Error(`Not a YYYY-MM-DD date: ${issueDate}`)
  }
  const year = Number(match[1])
  const month = Number(match[2])
  const prefix = prefixForSeries(series, await loadNumberPrefixes(connection))

  // Create the counter if this is the first invoice of the month, then lock
  // it. The insert is separate from the lock because a row that does not exist
  // cannot be locked.
  await connection.query<ResultSetHeader>(
    `INSERT INTO renewal_invoice_sequences (series, period_year, period_month, next_value)
     VALUES (?, ?, ?, 1)
     ON DUPLICATE KEY UPDATE series = VALUES(series)`,
    [prefix, year, month]
  )

  const [rows] = await connection.query<RowDataPacket[]>(
    `SELECT id, next_value FROM renewal_invoice_sequences
      WHERE series = ? AND period_year = ? AND period_month = ?
      FOR UPDATE`,
    [prefix, year, month]
  )

  const counter = rows[0] as { id: string; next_value: number } | undefined
  if (!counter) {
    throw new Error(`Could not allocate a ${prefix} number for ${year}-${month}`)
  }

  const value = Number(counter.next_value)

  await connection.query<ResultSetHeader>(
    `UPDATE renewal_invoice_sequences SET next_value = ? WHERE id = ?`,
    [value + 1, counter.id]
  )

  return formatInvoiceNumber(prefix, year, month, value)
}

/** The prefixes Settings holds, or null where the row is missing (defaults apply). */
async function loadNumberPrefixes(connection: PoolConnection): Promise<NumberPrefixes | null> {
  const [rows] = await connection.query<RowDataPacket[]>(
    `SELECT proforma_number_prefix, quotation_number_prefix, tax_invoice_number_prefix
       FROM renewal_settings WHERE id = 1`
  )
  const row = rows[0] as
    | { proforma_number_prefix: string; quotation_number_prefix: string; tax_invoice_number_prefix: string }
    | undefined
  return row
    ? {
        proforma: row.proforma_number_prefix,
        quotation: row.quotation_number_prefix,
        taxInvoice: row.tax_invoice_number_prefix,
      }
    : null
}

/** `PI-2026/09-014`. Exported so tests and the PDF renderer agree on the shape. */
export function formatInvoiceNumber(
  prefix: string,
  year: number,
  month: number,
  value: number
): string {
  return `${prefix}-${year}/${String(month).padStart(2, "0")}-${String(value).padStart(SEQUENCE_PAD, "0")}`
}

/**
 * A number's filename-safe form.
 *
 * The number contains a slash, so it cannot be a path segment or an object
 * key as it stands. Replacing it keeps the number recognisable in MinIO and in
 * a download, without inventing a second identifier nobody would recognise.
 */
export function toObjectKeySafeNumber(invoiceNumber: string): string {
  return invoiceNumber.replace(/\//g, "-")
}

/**
 * Mint the merchant-facing token.
 *
 * 32 bytes of CSPRNG output, base64url-encoded to 43 characters, which is what
 * `renewal_invoices.renewal_token` is sized for. Unguessable is the only
 * protection these public pages have, so this is `randomBytes` rather than
 * anything derived from the invoice.
 *
 * One token serves both the proforma page and the receipt page, so a merchant
 * needs a single link for the whole renewal.
 */
export function mintRenewalToken(): string {
  return randomBytes(32).toString("base64url")
}
