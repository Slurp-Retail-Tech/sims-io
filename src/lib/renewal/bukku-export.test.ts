import assert from "node:assert/strict"
import test from "node:test"

import {
  BUKKU_INVOICE_COLUMNS,
  DEFAULT_ITEM_DESCRIPTION,
  buildBukkuRows,
  buildBukkuSheet,
  bukkuDate,
  describeLine,
  exportFactsFor,
  formatBatchReference,
  invoicesMissingContactCode,
  previousMonthRange,
} from "./bukku-export.ts"
import type { ExportableLine } from "./bukku-export.ts"

const line: ExportableLine = {
  invoiceNumber: "INV-2026/09-008",
  proformaNumber: "PI-2026/09-031",
  centralId: "C-10442-01",
  paidAt: "2026-09-12 04:10:00.000",
  companyName: "Kopitiam Sentral",
  bukkuContactCode: "C-K0042",
  legalName: "Kopitiam Sentral Sdn Bhd",
  franchiseId: "10442",
  outletName: "Jalan Tuanku",
  outletId: "22201",
  planName: "Premium Standard",
  licensePlan: "premium",
  franchiseName: "Kopitiam Sentral",
  isGrouped: false,
  paymentTerm: "NET30",
  salesAgent: "Aisyah Contoh",
  billingPlan: "annually",
  previousValidUntil: "2026-09-28 00:00:00.000",
  effectiveMinor: 240000,
  taxRatePercent: 0,
  paidVia: "commercepay",
  capTransactionNumber: "2005671137F81FD81D89D8",
  paidReference: null,
}

const codes = { accountCode: "5000", taxCode: "SV8", classificationCode: "022" }

test("one row per line in the template's columns, dates as DD/MM/YYYY", () => {
  const [row] = buildBukkuRows([line], null, codes)
  assert.deepEqual(Object.keys(row), [...BUKKU_INVOICE_COLUMNS])
  assert.equal(row["Contact Code (1)"], "C-K0042")
  assert.equal(row["Legal Name (2)"], "Kopitiam Sentral Sdn Bhd")
  assert.equal(row["No. (3)"], "INV-2026/09-008")
  // Finance books the tax invoice; the proforma rides along for tracing.
  assert.equal(row["Reference No."], "PI-2026/09-031")
  assert.equal(row["Date (D) *"], "12/09/2026")
  assert.equal(row["Due Date (D) (5)"], "12/09/2026")
  assert.equal(row["Account (10) *"], "5000")
  // The heading the PDF prints, franchise @ outlet.
  assert.equal(row["Item Description *"], "(RN) KOPITIAM SENTRAL @ JALAN TUANKU - SLURP! PREMIUM LICENSE RENEWAL (YEARLY) · 2026-09-28 to 2027-09-28")
  assert.equal(row["Unit Price *"], "2400.00")
  assert.equal(row["Classification Code (16)"], "022")
  assert.equal(row["Field:outlet_id"], "22201")
  assert.equal(row.Title, "(RN) KOPITIAM SENTRAL @ JALAN TUANKU - SLURP! PREMIUM LICENSE RENEWAL (YEARLY)")
  // From the invoice's snapshot, as printed on its PDF.
  assert.equal(row["Payment Term (4)"], "NET30")
  assert.equal(row["Field:sales_agent"], "Aisyah Contoh")
  assert.equal(row.Description, "Paid by CommercePay, ref 2005671137F81FD81D89D8. Proforma PI-2026/09-031.")
})

test("the tax code is named only when the invoice carries tax", () => {
  assert.equal(buildBukkuRows([line], null, codes)[0]["Tax (15)"], "")
  assert.equal(buildBukkuRows([{ ...line, taxRatePercent: 8 }], null, codes)[0]["Tax (15)"], "SV8")
})

test("without a billing profile the customer is matched by company name, with no contact code", () => {
  const [row] = buildBukkuRows([{ ...line, bukkuContactCode: null, legalName: null }], null, codes)
  assert.equal(row["Contact Code (1)"], "")
  assert.equal(row["Legal Name (2)"], "Kopitiam Sentral")
})

test("a grouped invoice is one row per outlet, titled with the outlet count", () => {
  const rows = buildBukkuRows(
    [
      { ...line, isGrouped: true },
      { ...line, isGrouped: true, outletId: "22202", outletName: "Bangsar" },
    ],
    null,
    codes
  )
  assert.equal(rows.length, 2)
  assert.ok(rows.every((row) => row.Title === "(RN) KOPITIAM SENTRAL @ 2 OUTLETS - SLURP! PREMIUM LICENSE RENEWAL (YEARLY)"))
  // Each row names its own outlet, as each line of the grouped PDF does.
  assert.deepEqual(rows.map((row) => row["Item Description *"]), [
    "(RN) KOPITIAM SENTRAL @ JALAN TUANKU - SLURP! PREMIUM LICENSE RENEWAL (YEARLY) · 2026-09-28 to 2027-09-28",
    "(RN) KOPITIAM SENTRAL @ BANGSAR - SLURP! PREMIUM LICENSE RENEWAL (YEARLY) · 2026-09-28 to 2027-09-28",
  ])
  assert.deepEqual(rows.map((row) => row["Field:outlet_id"]), ["22201", "22202"])
})

test("a grouped invoice of one outlet still reads as a group, and mixed plans drop the plan name", () => {
  const [single] = buildBukkuRows([{ ...line, isGrouped: true }], null, codes)
  assert.equal(single.Title, "(RN) KOPITIAM SENTRAL @ 1 OUTLET - SLURP! PREMIUM LICENSE RENEWAL (YEARLY)")
  const mixed = buildBukkuRows([line, { ...line, outletId: "22202", licensePlan: "essential", billingPlan: "annually" }], null, codes)
  assert.equal(mixed[0].Title, "(RN) KOPITIAM SENTRAL @ 2 OUTLETS - SLURP! LICENSE RENEWAL (YEARLY)")
})

test("the heading falls back to the legal name when no franchise name is known, and a six-month term reads HALF-YEARLY", () => {
  const [row] = buildBukkuRows([{ ...line, franchiseName: null, billingPlan: "bi_annually" }], null, codes)
  assert.equal(row.Title, "(RN) KOPITIAM SENTRAL SDN BHD @ JALAN TUANKU - SLURP! PREMIUM LICENSE RENEWAL (HALF-YEARLY)")
})

test("payment term and sales agent come from the invoice's snapshot, live settings only for older invoices", () => {
  const live = { franchiseName: "Live Brand", paymentTerm: "NET14", salesAgent: " Live Agent " }
  const snapshot = { franchiseName: "Kopitiam Sentral", paymentTerm: "NET30", salesAgent: null, bankTransferRemarks: null }
  // A snapshot with no agent stays without one: the document went out without that row.
  assert.deepEqual(exportFactsFor(snapshot, live), { franchiseName: "Kopitiam Sentral", paymentTerm: "NET30", salesAgent: null })
  assert.deepEqual(exportFactsFor(null, live), { franchiseName: "Live Brand", paymentTerm: "NET14", salesAgent: "Live Agent" })
  assert.deepEqual(exportFactsFor(null, { franchiseName: null, paymentTerm: " ", salesAgent: null }), {
    franchiseName: null,
    paymentTerm: null,
    salesAgent: null,
  })

  const [blank] = buildBukkuRows([{ ...line, paymentTerm: null, salesAgent: null }], null, codes)
  assert.equal(blank["Payment Term (4)"], "")
  assert.equal(blank["Field:sales_agent"], "")
})

test("invoices without a contact code are listed once each for the export screen", () => {
  const missing = invoicesMissingContactCode([
    line,
    { ...line, invoiceNumber: "INV-2026/09-009", bukkuContactCode: null, legalName: null },
    { ...line, invoiceNumber: "INV-2026/09-009", bukkuContactCode: null, legalName: null, outletId: "22202" },
    { ...line, invoiceNumber: "INV-2026/09-010", bukkuContactCode: "  ", franchiseId: "10443" },
  ])
  assert.deepEqual(missing, [
    { invoiceNumber: "INV-2026/09-009", franchiseId: "10442", name: "Kopitiam Sentral" },
    { invoiceNumber: "INV-2026/09-010", franchiseId: "10443", name: "Kopitiam Sentral Sdn Bhd" },
  ])
})

test("the sheet is framed as Bukku reads it: comments, the $ column line, data from column two", () => {
  const sheet = buildBukkuSheet(buildBukkuRows([line], null, codes), "BKX-2026-09-001")
  const header = sheet.findIndex((cells) => cells[0] === "$")
  assert.ok(sheet.slice(0, header).every((cells) => cells[0] === "#"))
  assert.deepEqual(sheet[header].slice(1), [...BUKKU_INVOICE_COLUMNS])
  assert.equal(sheet[header + 1][0], "")
  assert.equal(sheet[header + 1][1], "C-K0042")
  assert.equal(sheet[header + 1].length, BUKKU_INVOICE_COLUMNS.length + 1)
})

test("the merchant's PO number is the reference when they gave one, and a quotation is named as one", () => {
  const [row] = buildBukkuRows([{ ...line, poNumber: "PO-88812", issuedAs: "quotation", proformaNumber: "QT-2026/09-004" }], null, codes)
  assert.equal(row["Reference No."], "PO-88812")
  assert.match(row.Description, /Quotation QT-2026\/09-004\.$/)
})

test("bukkuDate reads the date literally", () => {
  assert.equal(bukkuDate("2026-01-05 23:59:59.000"), "05/01/2026")
  assert.equal(bukkuDate(null), "")
})

test("the description is the line heading by default, or follows the configured format", () => {
  // Heading and period by default, as the manual proforma carries both.
  assert.equal(describeLine(null, line), "(RN) KOPITIAM SENTRAL @ JALAN TUANKU - SLURP! PREMIUM LICENSE RENEWAL (YEARLY) · 2026-09-28 to 2027-09-28")
  assert.equal(describeLine(null, line), describeLine(DEFAULT_ITEM_DESCRIPTION, line))
  assert.equal(describeLine("{heading}", line), "(RN) KOPITIAM SENTRAL @ JALAN TUANKU - SLURP! PREMIUM LICENSE RENEWAL (YEARLY)")
  assert.equal(describeLine("  ", line), describeLine(null, line))
  assert.equal(
    describeLine("{plan} · {outlet} · {period}", line),
    "Premium Standard · Jalan Tuanku · 2026-09-28 to 2027-09-28"
  )
  assert.equal(
    describeLine("{heading} · {period}", line),
    "(RN) KOPITIAM SENTRAL @ JALAN TUANKU - SLURP! PREMIUM LICENSE RENEWAL (YEARLY) · 2026-09-28 to 2027-09-28"
  )
  assert.equal(describeLine("{outlet} ({oid}) {term}", line), "Jalan Tuanku (22201) 1 year")
  // Unknown placeholders stay visible rather than vanishing.
  assert.equal(describeLine("{plan} {nope}", line), "Premium Standard {nope}")
})

test("a six-month line spans six months from the previous expiry", () => {
  assert.match(describeLine("{period}", { ...line, billingPlan: "bi_annually" }), /2026-09-28 to 2027-03-28$/)
})

test("an offline payment is noted as a bank transfer, with its bank reference", () => {
  const [row] = buildBukkuRows(
    [{ ...line, paidVia: "manual", capTransactionNumber: null, paidReference: "MBB-7781203" }],
    null,
    codes
  )
  assert.equal(row.Description, "Paid by bank transfer, ref MBB-7781203. Proforma PI-2026/09-031.")
})

test("batch references carry the month and a running number", () => {
  assert.equal(formatBatchReference("2026-08-31", 1), "BKX-2026-08-001")
  assert.equal(formatBatchReference("2026-08-31", 12), "BKX-2026-08-012")
})

test("the default period is the previous calendar month, across a year boundary too", () => {
  assert.deepEqual(previousMonthRange("2026-09-17"), { from: "2026-08-01", to: "2026-08-31" })
  assert.deepEqual(previousMonthRange("2026-03-01"), { from: "2026-02-01", to: "2026-02-28" })
  assert.deepEqual(previousMonthRange("2026-01-15"), { from: "2025-12-01", to: "2025-12-31" })
})
