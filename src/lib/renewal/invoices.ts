/**
 * Creating and reading renewal invoices.
 *
 * Generation is idempotent by construction: the insert races against
 * `renewal_invoices.open_guard`, a generated column unique across live rows for
 * `(group_key, document_type)`. A second nightly run for the same group loses
 * the insert and reuses what is already there, which is what lets the T-5 and
 * T-1 runs reuse the proforma raised at T-15 rather than minting a new number.
 *
 * The number and the token are allocated inside that same transaction, so a
 * rolled-back insert never burns either.
 */

import getPool, { withTransaction, type Queryable } from "../db.ts"
import type { ResultSetHeader, RowDataPacket } from "mysql2/promise"

import { createLogger } from "../logger.ts"
import { parseBillToSnapshot } from "./bill-to.ts"
import type { IssuedAs } from "./document-content.ts"
import type { BillToSnapshot } from "./bill-to.ts"
import { billToSnapshotFor, salesAgentForFranchise } from "./billing-profiles.ts"
import { buildDocumentMetaSnapshot, parseDocumentMetaSnapshot } from "./document-meta.ts"
import type { DocumentMetaSnapshot } from "./document-meta.ts"
import { parseAmountToMinor } from "./money.ts"
import { allocateInvoiceNumber, mintRenewalToken } from "./numbering.ts"
import type { InvoiceDraft } from "./invoice-build.ts"
import { resolveGroupRenewalPic, resolveRenewalPic } from "./pic-resolution.ts"
import type { BillingTerm } from "./plan-resolution.ts"
import { loadRenewalDirectory } from "./renewal-contacts.ts"
import { loadRenewalSettings } from "./settings.ts"
import type { StaleProformaRow } from "./stale-proforma.ts"

const log = createLogger("renewal:invoices")

export type InvoiceStatus =
  | "draft"
  | "issued"
  | "sent"
  | "payment_pending"
  | "paid"
  | "lapsed"
  | "cancelled"
  | "superseded"

/**
 * What a pre-payment document is called: a proforma invoice, or a quotation
 * for companies that will only pay against one. Both are `document_type =
 * 'proforma'` rows; only the title and the number series differ.
 */
export type { IssuedAs }

export type InvoiceRecord = {
  id: string
  invoiceNumber: string
  documentType: "proforma" | "tax_invoice"
  issuedAs: IssuedAs
  /** The merchant's purchase order number, printed on every document. */
  poNumber: string | null
  parentInvoiceId: string | null
  franchiseId: string
  companyName: string | null
  /** The billing profile printed under Bill To; null before profiles, or without one. */
  billTo: BillToSnapshot | null
  /**
   * The heading facts snapshotted at issue; null on rows issued before the
   * column existed, which render from the live values.
   */
  documentMeta: DocumentMetaSnapshot | null
  groupKey: string
  isGrouped: boolean
  contactId: string | null
  billingPlanSelected: BillingTerm | null
  termMonths: number | null
  periodStart: string | null
  periodEnd: string | null
  issueDate: string | null
  dueDate: string | null
  currencyCode: string
  subtotalMinor: number
  adjustmentMinor: number
  taxRatePercent: number
  taxMinor: number
  totalMinor: number
  paymentEmail: string | null
  status: InvoiceStatus
  renewalToken: string | null
  pdfObjectKey: string | null
  receiptPdfObjectKey: string | null
  firstOpenedAt: string | null
  openCount: number
  paidAt: string | null
  paidVia: "commercepay" | "manual" | null
  capTransactionNumber: string | null
  paidSessionId: string | null
  paidReference: string | null
  extensionStatus: ExtensionStatus
  posPushStatus: PosPushStatus
  payerEmailStatus: PayerEmailStatus
  payerEmailSentAt: string | null
  payerEmailError: string | null
  createdAt: string
  /** Lines on the invoice; one per outlet. */
  itemCount: number
}

export type ExtensionStatus = "not_applicable" | "pending" | "applied" | "failed"
export type PosPushStatus = "not_applicable" | "pending" | "pushed" | "failed"
export type PayerEmailStatus = "not_applicable" | "pending" | "sent" | "failed"

type InvoiceRow = RowDataPacket & {
  id: string
  invoice_number: string
  document_type: "proforma" | "tax_invoice"
  issued_as: IssuedAs
  po_number: string | null
  parent_invoice_id: string | null
  franchise_id: string
  company_name: string | null
  bill_to_json: unknown
  document_meta_json: unknown
  group_key: string
  is_grouped: number
  contact_id: string | null
  billing_plan_selected: BillingTerm | null
  term_months: number | null
  period_start: string | null
  period_end: string | null
  issue_date: string | null
  due_date: string | null
  currency_code: string
  subtotal_amount: string
  adjustment_amount: string
  tax_rate: string
  tax_amount: string
  total_amount: string
  payment_email: string | null
  status: InvoiceStatus
  renewal_token: string | null
  pdf_object_key: string | null
  receipt_pdf_object_key: string | null
  first_opened_at: string | null
  open_count: number
  paid_at: string | null
  paid_via: "commercepay" | "manual" | null
  cap_transaction_number: string | null
  paid_session_id: string | null
  paid_reference: string | null
  extension_status: ExtensionStatus
  pos_push_status: PosPushStatus
  payer_email_status: PayerEmailStatus
  payer_email_sent_at: string | null
  payer_email_error: string | null
  created_at: string
  item_count: number | string
}

const INVOICE_SELECT = `
  SELECT i.id, i.invoice_number, i.document_type, i.issued_as, i.po_number, i.parent_invoice_id, i.franchise_id,
         i.company_name, i.bill_to_json, i.document_meta_json, i.group_key, i.is_grouped, i.contact_id, i.billing_plan_selected,
         i.term_months, i.period_start, i.period_end, i.issue_date, i.due_date,
         i.currency_code, i.subtotal_amount, i.adjustment_amount, i.tax_rate, i.tax_amount,
         i.total_amount, i.payment_email, i.status, i.renewal_token, i.pdf_object_key,
         i.receipt_pdf_object_key, i.first_opened_at, i.open_count, i.paid_at, i.paid_via,
         i.cap_transaction_number, i.paid_session_id, i.paid_reference, i.extension_status,
         i.pos_push_status, i.payer_email_status, i.payer_email_sent_at, i.payer_email_error,
         i.created_at,
         (SELECT COUNT(*) FROM renewal_invoice_items t WHERE t.invoice_id = i.id) AS item_count
    FROM renewal_invoices i
`

export type CreateInvoiceResult = {
  invoiceId: string
  invoiceNumber: string
  renewalToken: string
  /** False when an open proforma for this group already existed. */
  created: boolean
}

/**
 * Create the proforma for a group, or return the one already open for it.
 *
 * The idempotency is the unique index, not a prior SELECT: checking first and
 * inserting second leaves a window two concurrent runs can both pass through.
 * Here the loser of the race catches the duplicate-key error and reads the
 * winner's row, so the outcome is the same either way.
 */
export async function createProformaForGroup(input: {
  draft: InvoiceDraft
  companyName: string | null
  contactId: string | null
  taxRatePercent: number
  issueDate: string
  excludedOutlets: ReadonlyArray<{ outletId: string; reason: string }>
  /** Omitted by the nightly cycle: the franchise's default document applies. */
  issuedAs?: IssuedAs
  poNumber?: string | null
}): Promise<CreateInvoiceResult> {
  const { draft, companyName, contactId, taxRatePercent, issueDate } = input

  try {
    return await withTransaction(async (connection) => {
      const issuedAs = input.issuedAs ?? (await defaultDocumentFor(draft.franchiseId, connection))
      const invoiceNumber = await allocateInvoiceNumber(
        connection,
        issuedAs === "quotation" ? "QT" : "PI",
        issueDate
      )
      const renewalToken = mintRenewalToken()
      // Bill To as the franchise's profile stands now, with the renewal PIC
      // snapshotted into it: the merchant's contact at issue time is the one
      // the document names, whatever the Contacts page says later.
      const billTo = await billToSnapshotWithPic(draft, connection)
      // The heading and meta facts as they stand now: a later settings or
      // merchant change must not rewrite a document the merchant holds.
      const documentMeta = await documentMetaSnapshotFor(draft.franchiseId, connection)

      const [result] = await connection.query<ResultSetHeader>(
        `INSERT INTO renewal_invoices
           (invoice_number, document_type, issued_as, po_number, franchise_id, company_name, bill_to_json,
            document_meta_json, group_key,
            is_grouped, contact_id, billing_plan_selected, term_months,
            period_start, period_end, issue_date, due_date, currency_code,
            subtotal_amount, adjustment_amount, tax_rate, tax_amount,
            total_amount, status, renewal_token, excluded_outlets_json)
         VALUES (?, 'proforma', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'MYR',
                 ?, ?, ?, ?, ?, 'draft', ?, ?)`,
        [
          invoiceNumber,
          issuedAs,
          input.poNumber?.trim() || null,
          draft.franchiseId,
          companyName,
          billTo ? JSON.stringify(billTo) : null,
          JSON.stringify(documentMeta),
          draft.groupKey,
          draft.isGrouped ? 1 : 0,
          contactId,
          draft.billingPlan,
          draft.termMonths,
          draft.periodStart,
          draft.periodEnd,
          issueDate,
          draft.dueDate,
          toDecimal(draft.totals.subtotalMinor),
          toDecimal(draft.totals.adjustmentMinor),
          taxRatePercent.toFixed(2),
          toDecimal(draft.totals.taxMinor),
          toDecimal(draft.totals.totalMinor),
          renewalToken,
          input.excludedOutlets.length
            ? JSON.stringify(input.excludedOutlets)
            : null,
        ]
      )

      const invoiceId = String(result.insertId)
      await insertItems(connection, invoiceId, draft, taxRatePercent)
      await recordEvent(connection, invoiceId, "invoice_created", null, {
        groupKey: draft.groupKey,
        outlets: draft.lines.length,
      })

      return { invoiceId, invoiceNumber, renewalToken, created: true }
    })
  } catch (error) {
    if (!isDuplicateKey(error)) {
      throw error
    }

    // Lost the race, or this group was already invoiced on an earlier offset.
    // Either way the existing proforma is the right one to reuse.
    const existing = await findOpenProforma(draft.groupKey)
    if (!existing) {
      throw error
    }
    return {
      invoiceId: existing.id,
      invoiceNumber: existing.invoiceNumber,
      renewalToken: existing.renewalToken ?? "",
      created: false,
    }
  }
}

/** What the cycle issues for a franchise: Proforma unless it asked for quotations. */
export async function defaultDocumentFor(franchiseId: string, db: Queryable = getPool()): Promise<IssuedAs> {
  const [rows] = await db.query<RowDataPacket[]>(
    `SELECT default_document FROM renewal_franchise_settings WHERE franchise_id = ?`,
    [franchiseId]
  )
  return (rows[0] as { default_document?: IssuedAs } | undefined)?.default_document === "quotation" ? "quotation" : "proforma"
}

/**
 * The heading facts snapshotted onto the invoice at issue: the franchise name
 * the heading prints, and the payment term, sales agent and bank transfer
 * remarks the document carries.
 */
async function documentMetaSnapshotFor(
  franchiseId: string,
  connection: Parameters<Parameters<typeof withTransaction>[0]>[0]
): Promise<DocumentMetaSnapshot> {
  const settings = await loadRenewalSettings(connection)
  const [franchiseName, salesAgent] = await Promise.all([
    franchiseNameFor(franchiseId, connection),
    salesAgentForFranchise(franchiseId, settings.defaultSalesAgent, connection),
  ])
  return buildDocumentMetaSnapshot({
    franchiseName,
    paymentTerm: settings.paymentTerm,
    salesAgent,
    bankTransferRemarks: settings.bankTransferRemarks,
  })
}

/**
 * Bill To as it is snapshotted onto the document: the franchise's billing
 * profile, plus the renewal PIC's name and phone.
 *
 * The PIC is resolved now rather than at print time so an issued document
 * keeps the person it was addressed to. A document with neither a profile nor
 * a PIC carries nothing, as before.
 */
async function billToSnapshotWithPic(
  draft: InvoiceDraft,
  connection: Parameters<Parameters<typeof withTransaction>[0]>[0]
): Promise<BillToSnapshot | null> {
  const [profile, directory] = await Promise.all([
    billToSnapshotFor(draft.franchiseId, connection),
    loadRenewalDirectory(draft.franchiseId, connection),
  ])

  const outletIds = draft.lines.map((line) => line.outletId)
  const resolution = draft.isGrouped
    ? resolveGroupRenewalPic(directory.mappings, directory.contacts, outletIds)
    : resolveRenewalPic(directory.mappings, directory.contacts, outletIds[0] ?? "")
  const pic =
    resolution.status === "resolved" || resolution.status === "unreachable_renewal_pic"
      ? resolution.pic
      : null
  // The recipient carries no phone; the contact behind it does, as entered.
  const contact = pic ? directory.contacts.get(pic.contactId) : undefined
  const picName = pic?.name.trim() || null
  const picPhone = contact?.primaryPhone?.trim() || null

  if (!profile && !picName && !picPhone) {
    return null
  }

  return {
    bukkuContactCode: profile?.bukkuContactCode ?? null,
    legalName: profile?.legalName ?? null,
    regNoType: profile?.regNoType ?? null,
    registrationNo: profile?.registrationNo ?? null,
    oldRegistrationNo: profile?.oldRegistrationNo ?? null,
    tin: profile?.tin ?? null,
    sstNo: profile?.sstNo ?? null,
    street: profile?.street ?? null,
    city: profile?.city ?? null,
    state: profile?.state ?? null,
    postcode: profile?.postcode ?? null,
    country: profile?.country ?? null,
    picName,
    picPhone,
  }
}

/**
 * The outlet addresses to snapshot on the lines, by `outlet_subscriptions` id.
 *
 * `outlet_subscriptions.ship_to_address` arrives in migration 045. Read
 * defensively: in an environment still on the older shape the documents issue
 * without an address rather than not at all. Said once, so a nightly run over
 * a thousand outlets does not fill the log with the same line.
 */
let missingShipToColumnWarned = false

async function shipToAddressesFor(
  connection: Parameters<Parameters<typeof withTransaction>[0]>[0],
  subscriptionIds: readonly string[]
): Promise<Map<string, string | null>> {
  const addresses = new Map<string, string | null>()
  if (subscriptionIds.length === 0) {
    return addresses
  }
  try {
    const [rows] = await connection.query<RowDataPacket[]>(
      `SELECT id, ship_to_address FROM outlet_subscriptions WHERE id IN (?)`,
      [[...subscriptionIds]]
    )
    for (const row of rows as Array<{ id: string | number; ship_to_address: string | null }>) {
      addresses.set(String(row.id), row.ship_to_address)
    }
  } catch (error) {
    if (!isMissingColumn(error)) {
      throw error
    }
    if (!missingShipToColumnWarned) {
      missingShipToColumnWarned = true
      log.warn("outlet_subscriptions.ship_to_address is missing; documents issue without a Ship To address", {
        migration: "045",
      })
    }
  }
  return addresses
}

async function insertItems(
  connection: Parameters<Parameters<typeof withTransaction>[0]>[0],
  invoiceId: string,
  draft: InvoiceDraft,
  taxRatePercent: number
): Promise<void> {
  const subscriptionIds = draft.lines
    .map((line) => line.outletSubscriptionId)
    .filter((id): id is string => Boolean(id))
  const shipToAddresses = await shipToAddressesFor(connection, subscriptionIds)

  let sortOrder = 0
  for (const item of draft.lines) {
    await connection.query<ResultSetHeader>(
      `INSERT INTO renewal_invoice_items
         (invoice_id, outlet_subscription_id, franchise_id, outlet_id, central_id,
          outlet_name, ship_to_address, plan_id, assignment_id, license_plan, billing_plan,
          catalog_amount, effective_amount, adjustment_amount, price_source,
          line_amount, tax_rate, previous_valid_until, sort_order)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        invoiceId,
        item.outletSubscriptionId,
        item.franchiseId,
        item.outletId,
        item.centralId,
        item.outletName,
        shipToAddresses.get(item.outletSubscriptionId) ?? null,
        item.planId,
        item.assignmentId,
        item.licensePlan,
        item.billingPlan,
        toDecimal(item.catalogAmountMinor),
        toDecimal(item.effectiveAmountMinor),
        toDecimal(item.adjustmentAmountMinor),
        item.priceSource,
        toDecimal(item.effectiveAmountMinor),
        taxRatePercent.toFixed(2),
        item.previousValidUntilDate,
        sortOrder,
      ]
    )
    sortOrder += 1
  }
}

export async function findOpenProforma(
  groupKey: string,
  db: Queryable = getPool()
): Promise<InvoiceRecord | null> {
  const [rows] = await db.query<InvoiceRow[]>(
    `${INVOICE_SELECT}
      WHERE i.group_key = ? AND i.document_type = 'proforma' AND i.deleted_at IS NULL
        AND i.status NOT IN ('cancelled', 'superseded', 'lapsed')`,
    [groupKey]
  )
  const row = rows[0]
  return row ? mapInvoice(row) : null
}

/**
 * The open proforma already billing any of these outlets for this expiry.
 *
 * A safety net under the group-key match. The key encodes the franchise, the
 * expiry date and the term, and the term can change between offsets if an
 * assignment is edited; without this, the T-5 run would mint a second invoice
 * for outlets the T-15 run already billed. Matching on the outlet and the
 * expiry it is renewing from is the fact that actually matters.
 */
export async function findOpenProformaForOutlets(
  franchiseId: string,
  outletIds: readonly string[],
  validUntilDate: string,
  db: Queryable = getPool()
): Promise<InvoiceRecord | null> {
  if (outletIds.length === 0) {
    return null
  }
  const [rows] = await db.query<InvoiceRow[]>(
    `${INVOICE_SELECT}
      WHERE i.document_type = 'proforma'
        AND i.deleted_at IS NULL
        AND i.status NOT IN ('cancelled', 'superseded', 'lapsed')
        AND i.franchise_id = ?
        AND EXISTS (
          SELECT 1 FROM renewal_invoice_items t
           WHERE t.invoice_id = i.id
             AND t.outlet_id IN (${outletIds.map(() => "?").join(", ")})
             AND DATE(t.previous_valid_until) = ?
        )
      ORDER BY i.id ASC
      LIMIT 1`,
    [franchiseId, ...outletIds, validUntilDate]
  )
  const row = rows[0]
  return row ? mapInvoice(row) : null
}

/**
 * Open proformas whose lines no longer bill the expiry their outlet renews
 * from, one row per drifted line.
 *
 * Only open documents: a paid, cancelled or superseded proforma is history
 * and its dates are meant to be historical. `lapsed` is left out for the same
 * reason -- there is nothing to void.
 */
export async function findStaleOpenProformas(
  db: Queryable = getPool()
): Promise<StaleProformaRow[]> {
  const [rows] = await db.query<RowDataPacket[]>(
    `SELECT i.id AS invoice_id, i.invoice_number, i.franchise_id,
            t.outlet_id, t.outlet_name,
            DATE(t.previous_valid_until) AS invoiced_from,
            s.valid_until_date AS current_expiry
       FROM renewal_invoices i
       INNER JOIN renewal_invoice_items t ON t.invoice_id = i.id
       INNER JOIN outlet_subscriptions s
               ON s.franchise_id = t.franchise_id AND s.outlet_id = t.outlet_id
      WHERE i.deleted_at IS NULL
        AND i.document_type = 'proforma'
        AND i.status IN ('draft', 'issued', 'sent', 'payment_pending')
        AND s.deleted_at IS NULL
        AND s.is_active = 1
        AND t.previous_valid_until IS NOT NULL
        AND s.valid_until_date IS NOT NULL
        AND DATE(t.previous_valid_until) <> s.valid_until_date
      ORDER BY i.id ASC, t.sort_order ASC`
  )

  return (rows as Array<Record<string, string | null>>).map((row) => ({
    invoiceId: String(row.invoice_id),
    invoiceNumber: String(row.invoice_number),
    franchiseId: String(row.franchise_id),
    outletId: String(row.outlet_id),
    outletName: row.outlet_name,
    invoicedFrom: String(row.invoiced_from),
    currentExpiry: String(row.current_expiry),
  }))
}

export async function getInvoiceById(
  invoiceId: string,
  db: Queryable = getPool()
): Promise<InvoiceRecord | null> {
  const [rows] = await db.query<InvoiceRow[]>(
    `${INVOICE_SELECT} WHERE i.id = ? AND i.deleted_at IS NULL`,
    [invoiceId]
  )
  const row = rows[0]
  return row ? mapInvoice(row) : null
}

/**
 * The tax invoice that settles a proforma, if one has been issued.
 *
 * At most one live row: the tax invoice shares the proforma's group key, so
 * `open_guard` on `(group_key, 'tax_invoice')` refuses a second.
 */
export async function findTaxInvoiceForProforma(
  proformaId: string,
  db: Queryable = getPool()
): Promise<InvoiceRecord | null> {
  const [rows] = await db.query<InvoiceRow[]>(
    `${INVOICE_SELECT}
      WHERE i.parent_invoice_id = ? AND i.document_type = 'tax_invoice' AND i.deleted_at IS NULL
      ORDER BY i.id ASC LIMIT 1`,
    [proformaId]
  )
  const row = rows[0]
  return row ? mapInvoice(row) : null
}

export async function getInvoiceByToken(
  renewalToken: string,
  db: Queryable = getPool()
): Promise<InvoiceRecord | null> {
  const [rows] = await db.query<InvoiceRow[]>(
    `${INVOICE_SELECT} WHERE i.renewal_token = ? AND i.deleted_at IS NULL`,
    [renewalToken]
  )
  const row = rows[0]
  return row ? mapInvoice(row) : null
}

export async function listInvoices(
  filters: {
    status?: InvoiceStatus
    franchiseId?: string
    limit?: number
    documentType?: "proforma" | "tax_invoice"
  } = {},
  db: Queryable = getPool()
): Promise<InvoiceRecord[]> {
  const conditions = ["i.deleted_at IS NULL"]
  const values: unknown[] = []

  if (filters.documentType) {
    conditions.push("i.document_type = ?")
    values.push(filters.documentType)
  }
  if (filters.status) {
    conditions.push("i.status = ?")
    values.push(filters.status)
  }
  if (filters.franchiseId) {
    conditions.push("i.franchise_id = ?")
    values.push(filters.franchiseId)
  }

  const limit = Math.min(Math.max(filters.limit ?? 100, 1), 500)

  const [rows] = await db.query<InvoiceRow[]>(
    `${INVOICE_SELECT} WHERE ${conditions.join(" AND ")}
      ORDER BY i.id DESC LIMIT ${limit}`,
    values
  )
  return rows.map(mapInvoice)
}

/**
 * The tax invoice number issued against each of these proformas, keyed by
 * proforma id. One query, for the Invoices list, which shows a renewal as
 * one row carrying both numbers.
 */
export async function taxInvoiceNumbersFor(
  proformaIds: readonly string[],
  db: Queryable = getPool()
): Promise<Map<string, string>> {
  if (proformaIds.length === 0) {
    return new Map()
  }
  const [rows] = await db.query<Array<RowDataPacket & { parent_invoice_id: string; invoice_number: string }>>(
    `SELECT parent_invoice_id, invoice_number FROM renewal_invoices
      WHERE document_type = 'tax_invoice' AND deleted_at IS NULL AND parent_invoice_id IN (?)`,
    [proformaIds]
  )
  return new Map(rows.map((row) => [String(row.parent_invoice_id), row.invoice_number]))
}

export type InvoiceItemRecord = {
  id: string
  outletSubscriptionId: string | null
  outletId: string
  centralId: string | null
  outletName: string | null
  /** The outlet address as it was when the document was issued; null omits it. */
  shipToAddress: string | null
  planId: string | null
  assignmentId: string | null
  licensePlan: string | null
  billingPlan: BillingTerm
  catalogAmountMinor: number | null
  effectiveAmountMinor: number
  adjustmentAmountMinor: number
  priceSource: string
  cycleOverrideMinor: number | null
  previousValidUntil: string | null
  newValidUntil: string | null
}

export async function loadInvoiceItems(
  invoiceId: string,
  db: Queryable = getPool()
): Promise<InvoiceItemRecord[]> {
  const [rows] = await db.query<RowDataPacket[]>(
    `SELECT id, outlet_subscription_id, outlet_id, central_id, outlet_name,
            ship_to_address, plan_id, assignment_id, license_plan, billing_plan,
            catalog_amount, effective_amount, adjustment_amount, price_source,
            cycle_override_amount, previous_valid_until, new_valid_until
       FROM renewal_invoice_items
      WHERE invoice_id = ? ORDER BY sort_order ASC, id ASC`,
    [invoiceId]
  )

  return (rows as Array<Record<string, string | null>>).map((row) => ({
    id: String(row.id),
    outletSubscriptionId: row.outlet_subscription_id
      ? String(row.outlet_subscription_id)
      : null,
    outletId: String(row.outlet_id),
    centralId: row.central_id,
    outletName: row.outlet_name,
    shipToAddress: row.ship_to_address,
    planId: row.plan_id ? String(row.plan_id) : null,
    assignmentId: row.assignment_id ? String(row.assignment_id) : null,
    licensePlan: row.license_plan,
    billingPlan: row.billing_plan as BillingTerm,
    catalogAmountMinor: parseAmountToMinor(row.catalog_amount),
    effectiveAmountMinor: parseAmountToMinor(row.effective_amount) ?? 0,
    adjustmentAmountMinor: parseAmountToMinor(row.adjustment_amount) ?? 0,
    priceSource: String(row.price_source),
    cycleOverrideMinor: parseAmountToMinor(row.cycle_override_amount),
    previousValidUntil: row.previous_valid_until,
    newValidUntil: row.new_valid_until,
  }))
}

/** `toDecimal`, for the modules that write amounts alongside this one. */
export function minorToDecimal(minor: number | null): string | null {
  return toDecimal(minor)
}

/**
 * Move an invoice's status, recording the transition.
 *
 * Every change goes through here so `renewal_invoice_events` is a complete
 * account of how an invoice reached its current state. A status written
 * directly somewhere else would be a gap in that account.
 */
export async function setInvoiceStatus(
  invoiceId: string,
  status: InvoiceStatus,
  actorUserId: string | null,
  reason?: string,
  db: Queryable = getPool()
): Promise<void> {
  await db.query<ResultSetHeader>(
    `UPDATE renewal_invoices SET status = ? WHERE id = ?`,
    [status, invoiceId]
  )
  await recordEvent(db, invoiceId, `status_${status}`, actorUserId, {
    reason: reason ?? null,
  })
}

export async function recordEvent(
  db: Queryable,
  invoiceId: string,
  eventType: string,
  actorUserId: string | null,
  payload?: Record<string, unknown> | null
): Promise<void> {
  await db.query<ResultSetHeader>(
    `INSERT INTO renewal_invoice_events (invoice_id, event_type, actor_user_id, payload_json)
     VALUES (?, ?, ?, ?)`,
    [invoiceId, eventType, actorUserId, payload ? JSON.stringify(payload) : null]
  )
}

export type InvoiceEvent = {
  id: string
  eventType: string
  actorUserId: string | null
  payload: unknown
  createdAt: string
}

export async function loadInvoiceEvents(
  invoiceId: string,
  db: Queryable = getPool()
): Promise<InvoiceEvent[]> {
  const [rows] = await db.query<RowDataPacket[]>(
    `SELECT id, event_type, actor_user_id, payload_json, created_at
       FROM renewal_invoice_events
      WHERE invoice_id = ? ORDER BY id ASC`,
    [invoiceId]
  )
  return (rows as Array<Record<string, unknown>>).map((row) => ({
    id: String(row.id),
    eventType: String(row.event_type),
    actorUserId: row.actor_user_id ? String(row.actor_user_id) : null,
    payload: row.payload_json ?? null,
    createdAt: String(row.created_at),
  }))
}

function mapInvoice(row: InvoiceRow): InvoiceRecord {
  return {
    id: String(row.id),
    invoiceNumber: row.invoice_number,
    documentType: row.document_type,
    issuedAs: row.issued_as ?? "proforma",
    poNumber: row.po_number,
    parentInvoiceId: row.parent_invoice_id ? String(row.parent_invoice_id) : null,
    franchiseId: row.franchise_id,
    companyName: row.company_name,
    billTo: parseBillToSnapshot(row.bill_to_json),
    documentMeta: parseDocumentMetaSnapshot(row.document_meta_json),
    groupKey: row.group_key,
    isGrouped: row.is_grouped === 1,
    contactId: row.contact_id ? String(row.contact_id) : null,
    billingPlanSelected: row.billing_plan_selected,
    termMonths: row.term_months,
    periodStart: row.period_start,
    periodEnd: row.period_end,
    issueDate: row.issue_date,
    dueDate: row.due_date,
    currencyCode: row.currency_code,
    subtotalMinor: parseAmountToMinor(row.subtotal_amount) ?? 0,
    adjustmentMinor: parseAmountToMinor(row.adjustment_amount) ?? 0,
    taxRatePercent: Number(row.tax_rate),
    taxMinor: parseAmountToMinor(row.tax_amount) ?? 0,
    totalMinor: parseAmountToMinor(row.total_amount) ?? 0,
    paymentEmail: row.payment_email,
    status: row.status,
    renewalToken: row.renewal_token,
    pdfObjectKey: row.pdf_object_key,
    receiptPdfObjectKey: row.receipt_pdf_object_key,
    firstOpenedAt: row.first_opened_at,
    openCount: Number(row.open_count),
    paidAt: row.paid_at,
    paidVia: row.paid_via,
    capTransactionNumber: row.cap_transaction_number,
    paidSessionId: row.paid_session_id ? String(row.paid_session_id) : null,
    paidReference: row.paid_reference,
    extensionStatus: row.extension_status,
    posPushStatus: row.pos_push_status,
    payerEmailStatus: row.payer_email_status,
    payerEmailSentAt: row.payer_email_sent_at,
    payerEmailError: row.payer_email_error,
    createdAt: row.created_at,
    itemCount: Number(row.item_count ?? 0),
  }
}

function toDecimal(minor: number | null): string | null {
  if (minor === null) {
    return null
  }
  const negative = minor < 0
  const absolute = Math.abs(minor)
  return `${negative ? "-" : ""}${Math.trunc(absolute / 100)}.${String(absolute % 100).padStart(2, "0")}`
}

function isDuplicateKey(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error as { code?: string }).code === "ER_DUP_ENTRY"
  )
}

/** A column this build expects but the database does not have yet. */
function isMissingColumn(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error as { code?: string }).code === "ER_BAD_FIELD_ERROR"
  )
}

/**
 * The franchise's brand name from the POS merchant record, which the document
 * heading prints: `merchants.name`, not the legal company name (that is
 * `$.company`, and it belongs under Bill To).
 */
export async function franchiseNameFor(
  franchiseId: string,
  db: Queryable = getPool()
): Promise<string | null> {
  const [rows] = await db.query<RowDataPacket[]>(
    `SELECT name FROM merchants WHERE external_id = ? OR fid = ? ORDER BY id ASC LIMIT 1`,
    [franchiseId, franchiseId]
  )
  const name = (rows[0] as { name?: string | null } | undefined)?.name?.trim()
  return name && name.length > 0 ? name : null
}
