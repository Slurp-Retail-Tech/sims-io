/**
 * Shaping paid invoices into the rows Bukku imports.
 *
 * The file follows Bukku's "Invoices (Credit Sales) - Extended Mode - MY"
 * import template column for column: `#` comment lines, one `$` line naming
 * the columns, and data from the second column on. One row per invoice line
 * item: a grouped invoice with six outlets is six rows sharing an invoice
 * number, because that is how the revenue is recognised per outlet, and Bukku
 * reads repeated header columns as the same invoice.
 *
 * The customer is matched in Bukku by Contact Code, from the franchise's
 * billing profile, and by Legal Name when there is no code. The account, tax
 * and classification codes come from Renewal Settings. The Title and Item
 * Description use the heading the PDF prints, and Payment Term and the sales
 * agent come from the invoice's own snapshot, so the export says what the
 * merchant's document said.
 *
 * Pure and runtime-free so the shaping is unit-tested.
 */

import { buildDocTitle } from "./document-content.ts"
import type { DocumentMetaSnapshot } from "./document-meta.ts"
import { addMonths } from "./invoice-build.ts"
import { formatMinorAsDecimalString } from "./money.ts"

export type ExportableLine = {
  /** The INV- tax invoice number: the document finance books in Bukku. */
  invoiceNumber: string
  /** The PI- proforma (or QT- quotation) it settles, for tracing back to SIMS. */
  proformaNumber: string
  /** Whether that document was a proforma or a quotation. */
  issuedAs?: "proforma" | "quotation"
  /** The merchant's purchase order number, if they gave one. */
  poNumber?: string | null
  centralId: string | null
  paidAt: string | null
  companyName: string | null
  /** The billing profile's Bukku contact code, else the one snapshotted on the invoice. */
  bukkuContactCode: string | null
  legalName: string | null
  franchiseId: string
  outletName: string | null
  outletId: string
  planName: string | null
  /** The line's licence (e.g. ESSENTIAL, 2ND CENTRAL: free text since 4.50.0), which the PDF heading names. */
  licensePlan?: string | null
  /** The franchise's brand name the heading prints; see `exportFactsFor`. */
  franchiseName?: string | null
  /** Whether the invoice was raised as a grouped invoice. */
  isGrouped?: boolean
  /** The payment term the document carried, e.g. NET30; see `exportFactsFor`. */
  paymentTerm?: string | null
  /** The sales agent the document named; see `exportFactsFor`. */
  salesAgent?: string | null
  billingPlan: "annually" | "bi_annually"
  previousValidUntil: string | null
  effectiveMinor: number
  taxRatePercent: number
  paidVia: string | null
  capTransactionNumber: string | null
  /** The bank reference staff recorded for an offline payment. */
  paidReference: string | null
}

/** The template's columns, in order, spelled exactly as its `$` line spells them. */
export const BUKKU_INVOICE_COLUMNS = [
  "Contact Code (1)",
  "Legal Name (2)",
  "No. (3)",
  "Reference No.",
  "Date (D) *",
  "Payment Term (4)",
  "Due Date (D) (5)",
  "Currency (6)",
  "Rate (7)",
  "Tags (8)",
  "Title",
  "Description",
  "Product (9)",
  "Account (10) *",
  "Item Description *",
  "Quantity (11)",
  "UOM (12)",
  "Location (13)",
  "Unit Price *",
  "Discount (14)",
  "Tax (15)",
  "Classification Code (16)",
  "Field:sales_agent",
  "Field:outlet_id",
] as const

export type BukkuColumn = (typeof BUKKU_INVOICE_COLUMNS)[number]
export type BukkuRow = Record<BukkuColumn, string>

/** The Bukku codes every line carries, from Renewal Settings. */
export type BukkuCodes = {
  accountCode: string | null
  taxCode: string | null
  classificationCode: string | null
}

const TERM_MONTHS = { annually: 12, bi_annually: 6 } as const

/** The heading facts the export prints for one invoice. */
export type ExportFacts = Pick<DocumentMetaSnapshot, "franchiseName" | "paymentTerm" | "salesAgent">

/**
 * The invoice's own snapshot when it has one, as the PDF does; the live
 * values only for invoices raised before snapshots existed. A snapshot with
 * an empty field stays empty: the document went out without that row.
 */
export function exportFactsFor(snapshot: DocumentMetaSnapshot | null, live: ExportFacts): ExportFacts {
  if (snapshot) {
    return { franchiseName: snapshot.franchiseName, paymentTerm: snapshot.paymentTerm, salesAgent: snapshot.salesAgent }
  }
  const clean = (value: string | null) => value?.trim() || null
  return { franchiseName: clean(live.franchiseName), paymentTerm: clean(live.paymentTerm), salesAgent: clean(live.salesAgent) }
}

/**
 * The PDF heading for one outlet's line:
 * `(RN) KOPI CONTOH @ JALAN TUANKU - SLURP! PREMIUM LICENSE RENEWAL (YEARLY)`.
 */
export function lineHeading(line: ExportableLine): string {
  return buildDocTitle({
    franchiseName: line.franchiseName ?? null,
    billTo: null,
    companyName: line.legalName ?? line.companyName,
    franchiseId: line.franchiseId,
    isGrouped: false,
    outletCount: 1,
    term: line.billingPlan,
    lines: [{ outletId: line.outletId, outletName: line.outletName, licensePlan: line.licensePlan ?? null }],
  })
}

/** The PDF heading for the whole invoice: one outlet by name, several as `@ 3 OUTLETS`. */
export function invoiceHeading(lines: readonly ExportableLine[]): string {
  const first = lines[0]
  return buildDocTitle({
    franchiseName: first.franchiseName ?? null,
    billTo: null,
    companyName: first.legalName ?? first.companyName,
    franchiseId: first.franchiseId,
    isGrouped: Boolean(first.isGrouped) || lines.length > 1,
    outletCount: lines.length,
    term: first.billingPlan,
    lines: lines.map((line) => ({ outletId: line.outletId, outletName: line.outletName, licensePlan: line.licensePlan ?? null })),
  })
}

/**
 * The Item Description: by default the line's PDF heading and the period it
 * covers (`{heading} · {period}`), as the manual proforma carries both, or
 * the format set in Renewal Settings, composed from {heading}, {plan},
 * {outlet}, {period}, {oid} and {term}.
 */
export const DEFAULT_ITEM_DESCRIPTION = "{heading} · {period}"

export function describeLine(format: string | null, line: ExportableLine): string {
  const start = line.previousValidUntil?.slice(0, 10) ?? null
  const period = start
    ? `${start} to ${addMonths(start, TERM_MONTHS[line.billingPlan])}`
    : line.billingPlan === "annually" ? "12 months" : "6 months"
  const values: Record<string, string> = {
    plan: line.planName ?? "Slurp licence",
    outlet: line.outletName ?? `Outlet ${line.outletId}`,
    period,
    oid: line.outletId,
    term: line.billingPlan === "annually" ? "1 year" : "6 months",
    heading: lineHeading(line),
  }
  const template = format?.trim() || DEFAULT_ITEM_DESCRIPTION
  return template.replace(/\{([a-zA-Z]+)\}/g, (match, name: string) =>
    name in values ? values[name] : match
  )
}

/** `2026-09-12…` as Bukku's `12/09/2026`. Read literally, so no timezone can shift it. */
export function bukkuDate(value: string | null | undefined): string {
  const match = /^(\d{4})-(\d{2})-(\d{2})/.exec(value ?? "")
  return match ? `${match[3]}/${match[2]}/${match[1]}` : ""
}

function paymentNote(line: ExportableLine): string {
  const method = line.paidVia === "manual" ? "bank transfer" : "CommercePay"
  const reference = line.capTransactionNumber ?? line.paidReference
  const document = line.issuedAs === "quotation" ? "Quotation" : "Proforma"
  return `Paid by ${method}${reference ? `, ref ${reference}` : ""}. ${document} ${line.proformaNumber}.`
}

export function buildBukkuRows(
  lines: readonly ExportableLine[],
  descriptionFormat: string | null,
  codes: BukkuCodes
): BukkuRow[] {
  const linesPerInvoice = new Map<string, ExportableLine[]>()
  for (const line of lines) {
    linesPerInvoice.set(line.invoiceNumber, [...(linesPerInvoice.get(line.invoiceNumber) ?? []), line])
  }

  return lines.map((line) => {
    const name = line.legalName ?? line.companyName ?? `Franchise ${line.franchiseId}`
    const date = bukkuDate(line.paidAt)
    return {
      "Contact Code (1)": line.bukkuContactCode ?? "",
      "Legal Name (2)": name,
      "No. (3)": line.invoiceNumber,
      // The merchant's PO is what their finance team will quote back; without
      // one, the proforma number traces the invoice to SIMS.
      "Reference No.": line.poNumber?.trim() || line.proformaNumber,
      "Date (D) *": date,
      "Payment Term (4)": line.paymentTerm?.trim() ?? "",
      // Already paid, so due on the day it was issued.
      "Due Date (D) (5)": date,
      "Currency (6)": "MYR",
      "Rate (7)": "",
      "Tags (8)": "",
      Title: invoiceHeading(linesPerInvoice.get(line.invoiceNumber) ?? [line]),
      Description: paymentNote(line),
      "Product (9)": "",
      "Account (10) *": codes.accountCode ?? "",
      "Item Description *": describeLine(descriptionFormat, line),
      "Quantity (11)": "1",
      "UOM (12)": "",
      "Location (13)": "",
      "Unit Price *": formatMinorAsDecimalString(line.effectiveMinor),
      "Discount (14)": "",
      // Bukku works the tax out from its own code; at 0% there is none to name.
      "Tax (15)": line.taxRatePercent > 0 ? (codes.taxCode ?? "") : "",
      "Classification Code (16)": codes.classificationCode ?? "",
      "Field:sales_agent": line.salesAgent?.trim() ?? "",
      "Field:outlet_id": line.outletId,
    }
  })
}

export type MissingContactCode = { invoiceNumber: string; franchiseId: string; name: string }

/**
 * Invoices whose franchise has no Bukku contact code, once each. Bukku then
 * matches the customer by Legal Name alone, so the export screen lists them
 * for finance to check or to add the code to the billing profile first.
 */
export function invoicesMissingContactCode(lines: readonly ExportableLine[]): MissingContactCode[] {
  const missing = new Map<string, MissingContactCode>()
  for (const line of lines) {
    if (line.bukkuContactCode?.trim() || missing.has(line.invoiceNumber)) continue
    missing.set(line.invoiceNumber, {
      invoiceNumber: line.invoiceNumber,
      franchiseId: line.franchiseId,
      name: line.legalName ?? line.companyName ?? `Franchise ${line.franchiseId}`,
    })
  }
  return [...missing.values()]
}

/**
 * The sheet as rows of cells, framed the way Bukku's importer reads it: `#`
 * comment lines, the `$` column line, then each row with an empty first cell.
 */
export function buildBukkuSheet(rows: readonly BukkuRow[], reference: string): string[][] {
  return [
    ["#", "TEMPLATE FOR INVOICES (CREDIT SALES) - EXTENDED MODE - MY"],
    ["#", `Generated by SIMS Renewals as ${reference}. Lines that start with '#' are comments.`],
    ["#", 'Dates are "DD/MM/YYYY". Each outlet is one line item; lines sharing a No. are one invoice.'],
    ["$", ...BUKKU_INVOICE_COLUMNS],
    ...rows.map((row) => ["", ...BUKKU_INVOICE_COLUMNS.map((column) => row[column])]),
  ]
}

/** `BKX-2026-08-003`: the month exported, then a running number. */
export function formatBatchReference(paidTo: string, sequence: number): string {
  return `BKX-${paidTo.slice(0, 7)}-${String(sequence).padStart(3, "0")}`
}

/** The previous calendar month as `[from, to]`, the export's default. */
export function previousMonthRange(today: string): { from: string; to: string } {
  const [year, month] = today.split("-").map(Number)
  const firstOfThisMonth = new Date(Date.UTC(year, month - 1, 1))
  const lastOfPrevious = new Date(firstOfThisMonth.getTime() - 86_400_000)
  const firstOfPrevious = new Date(Date.UTC(lastOfPrevious.getUTCFullYear(), lastOfPrevious.getUTCMonth(), 1))
  const iso = (date: Date) => date.toISOString().slice(0, 10)
  return { from: iso(firstOfPrevious), to: iso(lastOfPrevious) }
}
