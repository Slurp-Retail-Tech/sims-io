/**
 * The database half of the Bukku export: which paid invoices fall in a
 * period, generating the file, recording the batch, and marking the invoices
 * so the next export leaves them out.
 *
 * The file is an .xlsx in Bukku's sales-invoice import layout. Batches made
 * before that change are CSV and still download as CSV. Either way it is
 * stored under `renewal-exports/`, a prefix outside OBJECT_KEY_PREFIXES, so it
 * is reachable only through the exports route.
 */

import getPool, { withTransaction, type Queryable } from "../db.ts"
import type { ResultSetHeader, RowDataPacket } from "mysql2/promise"
import * as XLSX from "xlsx"

import { getObjectBuffer, uploadObject } from "../storage.ts"
import { parseBillToSnapshot } from "./bill-to.ts"
import {
  buildBukkuRows,
  buildBukkuSheet,
  exportFactsFor,
  formatBatchReference,
  invoicesMissingContactCode,
} from "./bukku-export.ts"
import type { ExportableLine, MissingContactCode } from "./bukku-export.ts"
import { parseDocumentMetaSnapshot } from "./document-meta.ts"
import { loadRenewalSettings } from "./settings.ts"
import type { RenewalSettings } from "./settings.ts"

export type ExportPreview = {
  invoiceCount: number
  lineCount: number
  totalMinor: number
  alreadyExported: number
  totalPaidInPeriod: number
  /** Paid, but the tax invoice is not issued yet; they join a later export. */
  awaitingTaxInvoice: number
  /**
   * Invoices in this export whose franchise has no Bukku contact code: Bukku
   * matches them by Legal Name only. Add the code to the billing profile first
   * if the name may not match.
   */
  missingContactCode: MissingContactCode[]
}

export type ExportBatch = {
  id: string
  reference: string
  paidFrom: string
  paidTo: string
  includeExported: boolean
  invoiceCount: number
  lineCount: number
  totalMinor: number
  generatedByUserId: string | null
  createdAt: string
  /** Invoices in this batch voided after export; they need a manual credit in Bukku. */
  voidedAfterExport: number
}

type LineRow = RowDataPacket & {
  invoice_id: string
  invoice_number: string
  issued_as: "proforma" | "quotation"
  po_number: string | null
  /** The INV- tax invoice, or null while post-payment has not issued it. */
  tax_invoice_number: string | null
  central_id: string | null
  paid_at: string | null
  company_name: string | null
  bill_to_json: unknown
  document_meta_json: unknown
  is_grouped: number | string | null
  /** The franchise's billing profile today, which wins over the invoice's snapshot. */
  profile_contact_code: string | null
  /** Live fallbacks for invoices raised before `document_meta_json` existed. */
  merchant_name: string | null
  franchise_sales_agent: string | null
  franchise_id: string
  outlet_name: string | null
  outlet_id: string
  plan_name: string | null
  license_plan: string | null
  billing_plan: "annually" | "bi_annually"
  previous_valid_until: string | null
  effective_amount: string
  tax_rate: string
  paid_via: string | null
  cap_transaction_number: string | null
  paid_reference: string | null
  bukku_export_id: string | null
}

async function loadLines(
  paidFrom: string,
  paidTo: string,
  includeExported: boolean,
  db: Queryable
): Promise<LineRow[]> {
  const [rows] = await db.query<LineRow[]>(
    `SELECT i.id AS invoice_id, i.invoice_number, i.issued_as, i.po_number, ti.invoice_number AS tax_invoice_number,
            i.paid_at, i.company_name, i.bill_to_json, i.document_meta_json, i.is_grouped, i.franchise_id,
            bp.bukku_contact_code AS profile_contact_code, fs.sales_agent AS franchise_sales_agent,
            (SELECT m.name FROM merchants m
              WHERE m.external_id = i.franchise_id OR m.fid = i.franchise_id
              ORDER BY m.id ASC LIMIT 1) AS merchant_name,
            t.outlet_name, t.outlet_id, t.central_id, p.plan_name, t.license_plan, t.billing_plan, t.previous_valid_until,
            t.effective_amount, i.tax_rate, i.paid_via, i.cap_transaction_number, i.paid_reference, i.bukku_export_id
       FROM renewal_invoices i
       INNER JOIN renewal_invoice_items t ON t.invoice_id = i.id
       LEFT JOIN subscription_plans p ON p.id = t.plan_id
       LEFT JOIN renewal_billing_profiles bp ON bp.franchise_id = i.franchise_id
       LEFT JOIN renewal_franchise_settings fs ON fs.franchise_id = i.franchise_id
       LEFT JOIN renewal_invoices ti
              ON ti.parent_invoice_id = i.id AND ti.document_type = 'tax_invoice' AND ti.deleted_at IS NULL
      WHERE i.deleted_at IS NULL
        AND i.document_type = 'proforma'
        AND i.status = 'paid'
        AND DATE(i.paid_at) BETWEEN ? AND ?
        ${includeExported ? "" : "AND i.bukku_export_id IS NULL"}
      ORDER BY i.paid_at ASC, i.id ASC, t.sort_order ASC`,
    [paidFrom, paidTo]
  )
  return rows
}

/**
 * Only lines whose tax invoice exists can go to Bukku: the sales invoice
 * finance books is the INV- document, never the PI- proforma. A paid invoice
 * still waiting on post-payment is left unexported and joins the next batch.
 */
function exportable(rows: readonly LineRow[]): LineRow[] {
  return rows.filter((row) => row.tax_invoice_number !== null)
}

/** The live values an invoice without a snapshot falls back to, as its PDF does. */
type LiveDefaults = Pick<RenewalSettings, "paymentTerm" | "defaultSalesAgent">

function toExportable(row: LineRow, live: LiveDefaults): ExportableLine {
  const billTo = parseBillToSnapshot(row.bill_to_json)
  const facts = exportFactsFor(parseDocumentMetaSnapshot(row.document_meta_json), {
    franchiseName: row.merchant_name,
    paymentTerm: live.paymentTerm,
    salesAgent: row.franchise_sales_agent?.trim() || live.defaultSalesAgent,
  })
  return {
    invoiceNumber: row.tax_invoice_number ?? row.invoice_number,
    proformaNumber: row.invoice_number,
    issuedAs: row.issued_as,
    poNumber: row.po_number,
    centralId: row.central_id,
    paidAt: row.paid_at,
    companyName: row.company_name,
    bukkuContactCode: row.profile_contact_code?.trim() || billTo?.bukkuContactCode?.trim() || null,
    legalName: billTo?.legalName ?? null,
    franchiseId: row.franchise_id,
    outletName: row.outlet_name,
    outletId: row.outlet_id,
    planName: row.plan_name,
    licensePlan: row.license_plan,
    franchiseName: facts.franchiseName,
    isGrouped: Number(row.is_grouped) === 1,
    paymentTerm: facts.paymentTerm,
    salesAgent: facts.salesAgent,
    billingPlan: row.billing_plan,
    previousValidUntil: row.previous_valid_until,
    effectiveMinor: Math.round(Number(row.effective_amount) * 100),
    taxRatePercent: Number(row.tax_rate),
    paidVia: row.paid_via,
    capTransactionNumber: row.cap_transaction_number,
    paidReference: row.paid_reference,
  }
}

export async function previewExport(
  paidFrom: string,
  paidTo: string,
  includeExported: boolean,
  db: Queryable = getPool()
): Promise<ExportPreview> {
  const [all, loaded, settings] = await Promise.all([
    loadLines(paidFrom, paidTo, true, db),
    loadLines(paidFrom, paidTo, includeExported, db),
    loadRenewalSettings(db),
  ])
  const selected = exportable(loaded)
  const awaiting = new Set(loaded.filter((row) => row.tax_invoice_number === null).map((row) => row.invoice_id))
  const invoiceIds = new Set(selected.map((row) => row.invoice_id))
  const allInvoiceIds = new Set(all.map((row) => row.invoice_id))
  const exportedIds = new Set(all.filter((row) => row.bukku_export_id).map((row) => row.invoice_id))
  return {
    invoiceCount: invoiceIds.size,
    lineCount: selected.length,
    totalMinor: selected.reduce((sum, row) => sum + Math.round(Number(row.effective_amount) * 100), 0),
    alreadyExported: exportedIds.size,
    totalPaidInPeriod: allInvoiceIds.size,
    awaitingTaxInvoice: awaiting.size,
    missingContactCode: invoicesMissingContactCode(selected.map((row) => toExportable(row, settings))),
  }
}

function bucket(): string {
  const value = process.env.MINIO_BUCKET?.trim()
  if (!value) {
    throw new Error("MINIO_BUCKET is not set; cannot store export files.")
  }
  return value
}

/**
 * Generate the file, record the batch, and stamp the invoices.
 *
 * The reference is allocated under a lock on the previous batch row for the
 * month so two people exporting at once cannot mint the same number. The
 * upload happens before the commit; a failed upload leaves no batch behind.
 */
export async function generateExport(
  input: { paidFrom: string; paidTo: string; includeExported: boolean; userId: string },
  db: Queryable = getPool()
): Promise<{ ok: true; batch: ExportBatch } | { ok: false; message: string }> {
  const lines = exportable(await loadLines(input.paidFrom, input.paidTo, input.includeExported, db))
  if (lines.length === 0) {
    return {
      ok: false,
      message: "No paid invoices in that period are left to export, or their tax invoices are not issued yet.",
    }
  }

  const settings = await loadRenewalSettings(db)
  const rows = buildBukkuRows(lines.map((row) => toExportable(row, settings)), settings.bukkuDescriptionFormat, {
    accountCode: settings.bukkuAccountCode,
    taxCode: settings.bukkuTaxCode,
    classificationCode: settings.bukkuClassificationCode,
  })
  const invoiceIds = [...new Set(lines.map((row) => row.invoice_id))]
  const totalMinor = lines.reduce((sum, row) => sum + Math.round(Number(row.effective_amount) * 100), 0)

  const batch = await withTransaction(async (connection) => {
    const monthPrefix = `BKX-${input.paidTo.slice(0, 7)}-`
    const [seqRows] = await connection.query<RowDataPacket[]>(
      `SELECT reference FROM renewal_bukku_exports WHERE reference LIKE ? ORDER BY id DESC LIMIT 1 FOR UPDATE`,
      [`${monthPrefix}%`]
    )
    const last = (seqRows[0] as { reference?: string } | undefined)?.reference
    const sequence = last ? Number(last.slice(monthPrefix.length)) + 1 : 1
    const reference = formatBatchReference(input.paidTo, sequence)
    const objectKey = `renewal-exports/${input.paidTo.slice(0, 4)}/${reference}.xlsx`
    const workbook = XLSX.utils.book_new()
    XLSX.utils.book_append_sheet(workbook, XLSX.utils.aoa_to_sheet(buildBukkuSheet(rows, reference)), "Worksheet")
    const bytes = XLSX.write(workbook, { type: "buffer", bookType: "xlsx" }) as Buffer

    await uploadObject({
      bucket: bucket(),
      key: objectKey,
      body: bytes,
      contentType: XLSX_CONTENT_TYPE,
    })

    const [result] = await connection.query<ResultSetHeader>(
      `INSERT INTO renewal_bukku_exports
         (reference, paid_from, paid_to, include_exported, invoice_count, line_count,
          total_amount, object_key, generated_by_user_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        reference,
        input.paidFrom,
        input.paidTo,
        input.includeExported ? 1 : 0,
        invoiceIds.length,
        lines.length,
        (totalMinor / 100).toFixed(2),
        objectKey,
        input.userId,
      ]
    )
    const batchId = String(result.insertId)

    await connection.query<ResultSetHeader>(
      `UPDATE renewal_invoices SET bukku_export_id = ?, bukku_exported_at = NOW(3)
        WHERE id IN (${invoiceIds.map(() => "?").join(", ")})`,
      [batchId, ...invoiceIds]
    )

    return {
      id: batchId,
      reference,
      paidFrom: input.paidFrom,
      paidTo: input.paidTo,
      includeExported: input.includeExported,
      invoiceCount: invoiceIds.length,
      lineCount: lines.length,
      totalMinor,
      generatedByUserId: input.userId,
      createdAt: new Date().toISOString(),
      voidedAfterExport: 0,
    } satisfies ExportBatch
  })

  return { ok: true, batch }
}

export async function listExportBatches(db: Queryable = getPool()): Promise<ExportBatch[]> {
  const [rows] = await db.query<RowDataPacket[]>(
    `SELECT b.id, b.reference, b.paid_from, b.paid_to, b.include_exported, b.invoice_count,
            b.line_count, b.total_amount, b.generated_by_user_id, b.created_at,
            (SELECT COUNT(*) FROM renewal_invoices i
              WHERE i.bukku_export_id = b.id AND i.status = 'cancelled') AS voided
       FROM renewal_bukku_exports b
      ORDER BY b.id DESC LIMIT 50`
  )
  return (rows as Array<Record<string, string | number | null>>).map((row) => ({
    id: String(row.id),
    reference: String(row.reference),
    paidFrom: String(row.paid_from),
    paidTo: String(row.paid_to),
    includeExported: Number(row.include_exported) === 1,
    invoiceCount: Number(row.invoice_count),
    lineCount: Number(row.line_count),
    totalMinor: Math.round(Number(row.total_amount) * 100),
    generatedByUserId: row.generated_by_user_id === null ? null : String(row.generated_by_user_id),
    createdAt: String(row.created_at),
    voidedAfterExport: Number(row.voided ?? 0),
  }))
}

const XLSX_CONTENT_TYPE = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"

export async function loadExportFile(
  batchId: string,
  db: Queryable = getPool()
): Promise<{ bytes: Buffer; fileName: string; contentType: string } | null> {
  const [rows] = await db.query<RowDataPacket[]>(
    `SELECT reference, object_key FROM renewal_bukku_exports WHERE id = ?`,
    [batchId]
  )
  const row = rows[0] as { reference?: string; object_key?: string | null } | undefined
  if (!row?.object_key) {
    return null
  }
  const bytes = await getObjectBuffer(bucket(), row.object_key)
  const isCsv = row.object_key.endsWith(".csv")
  return {
    bytes,
    fileName: `${row.reference}.${isCsv ? "csv" : "xlsx"}`,
    contentType: isCsv ? "text/csv; charset=utf-8" : XLSX_CONTENT_TYPE,
  }
}
