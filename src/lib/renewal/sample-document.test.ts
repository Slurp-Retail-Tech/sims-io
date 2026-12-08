import assert from "node:assert/strict"
import test from "node:test"

import { buildDocumentContent } from "./document-content.ts"
import {
  buildSampleDocumentSource,
  isSampleDocumentKind,
  SAMPLE_PROFORMA_NUMBER,
  SAMPLE_TAX_INVOICE_NUMBER,
} from "./sample-document.ts"

test("the sample proforma is dated today and bills an expiry 15 days out", () => {
  const source = buildSampleDocumentSource("proforma", { taxRatePercent: 0, today: "2026-12-20" })
  assert.equal(source.invoiceNumber, SAMPLE_PROFORMA_NUMBER)
  assert.equal(source.issueDate, "2026-12-20")
  assert.equal(source.dueDate, "2027-01-04")
  assert.equal(source.periodEnd, "2028-01-04")
  assert.equal(source.paidAt, null)
  assert.ok(source.lines.every((line) => line.newValidUntil === null))
})

test("paid samples carry their payment and each other's numbers", () => {
  const taxInvoice = buildSampleDocumentSource("tax_invoice", { taxRatePercent: 0, today: "2026-10-09" })
  assert.equal(taxInvoice.invoiceNumber, SAMPLE_TAX_INVOICE_NUMBER)
  assert.equal(taxInvoice.proformaNumber, SAMPLE_PROFORMA_NUMBER)
  assert.equal(taxInvoice.paidAt, "2026-10-09")

  const receipt = buildSampleDocumentSource("receipt", { taxRatePercent: 0, today: "2026-10-09" })
  assert.equal(receipt.invoiceNumber, SAMPLE_PROFORMA_NUMBER)
  assert.equal(receipt.taxInvoiceNumber, SAMPLE_TAX_INVOICE_NUMBER)
  assert.ok(receipt.lines.every((line) => line.newValidUntil === "2027-10-24"))
})

test("tax appears only when a rate is configured, and the totals add up", () => {
  const untaxed = buildDocumentContent(buildSampleDocumentSource("proforma", { taxRatePercent: 0, today: "2026-10-09" }))
  assert.equal(untaxed.taxVisible, false)
  // Two outlets at RM 1,200.00 catalog, the second at an agreed RM 1,000.00.
  assert.equal(untaxed.subtotal, "RM 2,200.00")
  assert.equal(untaxed.total, "RM 2,200.00")

  const source = buildSampleDocumentSource("proforma", { taxRatePercent: 8, today: "2026-10-09" })
  assert.equal(source.totals.taxMinor, 17_600)
  assert.equal(source.totals.totalMinor, 237_600)
  assert.equal(buildDocumentContent(source).taxVisible, true)
})

test("every name on the sample says it is a sample", () => {
  const content = buildDocumentContent(buildSampleDocumentSource("receipt", { taxRatePercent: 0, today: "2026-10-09" }))
  assert.match(content.billTo.name, /Sample/)
  assert.ok(content.lines.every((line) => /SAMPLE/.test(line.outlet)))
})

test("only the three document kinds are accepted", () => {
  assert.equal(isSampleDocumentKind("receipt"), true)
  assert.equal(isSampleDocumentKind("invoice"), false)
  assert.equal(isSampleDocumentKind(null), false)
})

test("the sample prints made-up SSM and TIN under Bill To, so the preview shows where they go", () => {
  const content = buildDocumentContent(buildSampleDocumentSource("proforma", { taxRatePercent: 0, today: "2026-10-22" }))
  assert.ok(content.billTo.lines.includes("SSM 202001000001 (1234567-A)"))
  assert.ok(content.billTo.lines.includes("TIN C00000000000"))
})

test("the sample shows the PIC, the outlet addresses and an agreed price", () => {
  const content = buildDocumentContent(buildSampleDocumentSource("proforma", { taxRatePercent: 0, today: "2026-10-22" }))
  assert.ok(content.billTo.lines.includes("Sample PIC"))
  assert.ok(content.billTo.lines.includes("012-345 6789"))
  // Grouped: the count is in Ship To, each outlet and its address on its line.
  assert.equal(content.shipTo.name, "2 outlets (see items)")
  assert.ok(content.lines[0].address?.includes("101, Jalan Sampel 1"))
  assert.ok(content.lines[1].address?.includes("202, Jalan Sampel 2"))
  assert.equal(content.lines[1].unitPrice, "RM 1,000.00")
  assert.equal(content.lines[1].amount, "RM 1,000.00")
})

test("the sample carries the payment term, sales agent and bank remarks it is given, and nothing when they are blank", () => {
  const withDetails = buildDocumentContent(
    buildSampleDocumentSource("proforma", {
      taxRatePercent: 0,
      today: "2026-10-22",
      paymentTerm: "NET30",
      salesAgent: "Sample Agent",
      bankTransferRemarks: "Bank: Sample Bank\nAccount: 0000 1111 2222",
    })
  )
  const meta = Object.fromEntries(withDetails.docMeta.map((row) => [row.label, row.value]))
  assert.equal(meta["Payment Term"], "NET30")
  assert.equal(meta["Sales Agent"], "Sample Agent")
  assert.deepEqual(withDetails.remarksLines, ["Bank: Sample Bank", "Account: 0000 1111 2222"])

  const blank = buildDocumentContent(buildSampleDocumentSource("proforma", { taxRatePercent: 0, today: "2026-10-22" }))
  assert.ok(!blank.docMeta.some((row) => row.label === "Payment Term"))
  assert.ok(!blank.docMeta.some((row) => row.label === "Sales Agent"))
  assert.deepEqual(blank.remarksLines, [])
})

test("the quotation sample is a QT- numbered proforma with a PO number", () => {
  const source = buildSampleDocumentSource("quotation", { taxRatePercent: 0, today: "2026-10-22" })
  assert.equal(source.kind, "proforma")
  const content = buildDocumentContent(source)
  assert.equal(content.docTypeTitle, "QUOTATION")
  assert.equal(content.docMeta[0].value, "QT-SAMPLE-0001")
  assert.ok(content.docMeta.some((row) => row.label === "PO No."))
  assert.equal(isSampleDocumentKind("quotation"), true)
})
