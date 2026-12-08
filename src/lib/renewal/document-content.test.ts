import assert from "node:assert/strict"
import test from "node:test"

import {
  bankRemarkLines,
  buildDocumentContent,
  docMoney,
  docShortDate,
  printedAddressLines,
  RENEWAL_TERMS_LINES,
} from "./document-content.ts"
import type { DocumentSource } from "./document-content.ts"

const base: DocumentSource = {
  kind: "proforma",
  invoiceNumber: "PI-2026/09-002",
  issueDate: "2026-09-23",
  dueDate: "2026-10-08",
  paidAt: null,
  paidVia: null,
  paymentReference: null,
  companyName: "Teh Tarik House Holdings Sdn Bhd",
  franchiseName: "Teh Tarik House",
  franchiseId: "11007",
  paymentEmail: null,
  isGrouped: false,
  outletCount: 1,
  term: "annually",
  periodEnd: "2027-10-08",
  currencyCode: "MYR",
  lines: [
    {
      outletId: "24132",
      outletName: "Teh Tarik House, Bangsar",
      licensePlan: "essential",
      previousValidUntil: "2026-10-08",
      newValidUntil: null,
      catalogMinor: 120000,
      adjustmentMinor: 0,
      amountMinor: 120000,
      shipToAddress: "12, Jalan Contoh 3\nTaman Sampel\n50480 Kuala Lumpur",
    },
  ],
  totals: { subtotalMinor: 120000, taxRatePercent: 0, taxMinor: 0, totalMinor: 120000 },
}

test("a proforma reads as the page shows it", () => {
  const content = buildDocumentContent(base)
  assert.equal(content.docTypeTitle, "PROFORMA INVOICE")
  assert.deepEqual(
    content.docMeta.map((row) => [row.label, row.value]),
    [
      ["No.", "PI-2026/09-002"],
      ["Date", "23/09/2026"],
      ["Due date", "08/10/2026"],
      ["Term", "1 year"],
    ]
  )
  assert.equal(
    content.docTitle,
    "(RN) TEH TARIK HOUSE @ TEH TARIK HOUSE, BANGSAR - SLURP! ESSENTIAL LICENSE RENEWAL (YEARLY)"
  )
  assert.equal(content.shipTo.name, "Outlet Name: Teh Tarik House, Bangsar")
  assert.equal(content.lines[0].description, "(RN) SLURP! ESSENTIAL LICENSE RENEWAL (YEARLY)")
  assert.equal(content.lines[0].duration, "SUBSCRIPTION DURATION: 8 OCT 2026 - 8 OCT 2027")
  assert.equal(content.lines[0].unitPrice, "RM 1,200.00")
  assert.equal(content.lines[0].amount, "RM 1,200.00")
  assert.equal(content.total, "RM 1,200.00")
  assert.equal(content.totalLabel, "Total due")
  assert.equal(content.taxVisible, false)
  assert.deepEqual(content.remarksLines, [])
  assert.equal(content.termsLines, RENEWAL_TERMS_LINES)
})

test("the heading names the franchise and the outlet, not the billing entity", () => {
  const content = buildDocumentContent({
    ...base,
    companyName: "TEH TARIK HOUSE HOLDINGS SDN BHD",
    franchiseName: "Teh Tarik House",
  })
  assert.match(content.docTitle, /^\(RN\) TEH TARIK HOUSE @ TEH TARIK HOUSE, BANGSAR - /)
  // Without a franchise name it falls back to the company, so old rows still read sensibly.
  const legacy = buildDocumentContent({ ...base, franchiseName: null })
  assert.match(legacy.docTitle, /^\(RN\) TEH TARIK HOUSE HOLDINGS SDN BHD @ /)
})

test("a grouped proforma heads with the outlet count, and each line carries its own outlet and address", () => {
  const content = buildDocumentContent({
    ...base,
    isGrouped: true,
    outletCount: 2,
    lines: [
      base.lines[0],
      {
        ...base.lines[0],
        outletId: "24133",
        outletName: "Teh Tarik House, Subang",
        shipToAddress: "8, Jalan Contoh 4, 47500 Subang Jaya",
      },
    ],
    totals: { subtotalMinor: 240000, taxRatePercent: 0, taxMinor: 0, totalMinor: 240000 },
  })
  assert.equal(
    content.docTitle,
    "(RN) TEH TARIK HOUSE @ 2 OUTLETS - SLURP! ESSENTIAL LICENSE RENEWAL (YEARLY)"
  )
  // The grouped block counts the outlets rather than repeating all of them:
  // their names and addresses are on the lines themselves.
  assert.equal(content.shipTo.name, "2 outlets (see items)")
  assert.deepEqual(content.shipTo.lines, ["FID 11007"])
  assert.equal(content.lines[0].address, "12, Jalan Contoh 3, Taman Sampel, 50480 Kuala Lumpur")
  assert.equal(content.lines[1].address, "8, Jalan Contoh 4, 47500 Subang Jaya")
})

test("a grouped Ship To does not grow with the number of outlets", () => {
  const lines = Array.from({ length: 20 }, (_, index) => ({
    ...base.lines[0],
    outletId: String(index + 1),
    outletName: `Outlet ${index + 1}, Contoh`,
    shipToAddress: `${index + 1}, Jalan Sampel ${index + 1}\nTaman Contoh\n50000 Kuala Lumpur`,
  }))
  const content = buildDocumentContent({
    ...base,
    isGrouped: true,
    outletCount: 20,
    lines,
    totals: { subtotalMinor: 120000 * 20, taxRatePercent: 0, taxMinor: 0, totalMinor: 120000 * 20 },
  })
  assert.equal(content.shipTo.name, "20 outlets (see items)")
  assert.deepEqual(content.shipTo.lines, ["FID 11007"])
  assert.ok(content.lines.every((line) => line.address?.includes("50000 Kuala Lumpur")))
})

test("a single-outlet document leaves the address to Ship To, not to the line", () => {
  const content = buildDocumentContent(base)
  assert.equal(content.lines[0].address, null)
  assert.ok(content.shipTo.lines.includes("12, Jalan Contoh 3"))
})

test("a franchise whose outlets are on different plans heads without a plan name", () => {
  const content = buildDocumentContent({
    ...base,
    isGrouped: true,
    outletCount: 2,
    lines: [base.lines[0], { ...base.lines[0], outletId: "24133", licensePlan: "premium" }],
  })
  assert.match(content.docTitle, / - SLURP! LICENSE RENEWAL \(YEARLY\)$/)
})

test("Ship To prints the outlet street address, and omits it when the line has none", () => {
  const withAddress = buildDocumentContent(base)
  assert.deepEqual(withAddress.shipTo.lines, [
    "12, Jalan Contoh 3",
    "Taman Sampel",
    "50480 Kuala Lumpur",
    "OID 24132",
    "FID 11007",
  ])

  const without = buildDocumentContent({
    ...base,
    lines: [{ ...base.lines[0], shipToAddress: null }],
  })
  assert.deepEqual(without.shipTo.lines, ["OID 24132", "FID 11007"])
})

test("Payment Term and Sales Agent rows appear only when they are set", () => {
  const set = buildDocumentContent({
    ...base,
    paymentTerm: "NET30",
    salesAgent: "  Siti Nurhaliza  ",
  })
  const labels = set.docMeta.map((row) => [row.label, row.value])
  assert.deepEqual(labels.slice(0, 4), [
    ["No.", "PI-2026/09-002"],
    ["Date", "23/09/2026"],
    ["Payment Term", "NET30"],
    ["Sales Agent", "Siti Nurhaliza"],
  ])

  const unset = buildDocumentContent(base)
  assert.ok(!unset.docMeta.some((row) => row.label === "Payment Term"))
  assert.ok(!unset.docMeta.some((row) => row.label === "Sales Agent"))
})

test("the remarks block is the bank transfer text, one line per typed line", () => {
  const content = buildDocumentContent({
    ...base,
    bankTransferRemarks:
      "Bank transfer: Sample Bank 0000 0000 0000, Teh Tarik House Holdings Sdn Bhd\n\nPut your outlet name in the reference.\nEmail proof to renewals@tehtarik.example.",
  })
  assert.deepEqual(content.remarksLines, [
    "Bank transfer: Sample Bank 0000 0000 0000, Teh Tarik House Holdings Sdn Bhd",
    "Put your outlet name in the reference.",
    "Email proof to renewals@tehtarik.example.",
  ])
  assert.deepEqual(bankRemarkLines(null), [])
})

test("a receipt does not carry bank transfer remarks: the payment is already made", () => {
  const content = buildDocumentContent({
    ...base,
    kind: "receipt",
    paidVia: "manual",
    paidAt: "2026-09-23 04:47:00.000",
    bankTransferRemarks: "Sample Bank 0000 0000 0000",
  })
  assert.deepEqual(content.remarksLines, [])
})

test("the agreed price is the unit price and the amount, with no Disc column", () => {
  const agreed = buildDocumentContent({
    ...base,
    lines: [{ ...base.lines[0], catalogMinor: 120000, adjustmentMinor: -20000, amountMinor: 100000 }],
    totals: { subtotalMinor: 100000, taxRatePercent: 0, taxMinor: 0, totalMinor: 100000 },
  })
  // The catalog price and the difference stay in the data (staff reports,
  // Bukku) but never reach the merchant as a second figure to subtract.
  assert.equal(agreed.lines[0].unitPrice, "RM 1,000.00")
  assert.equal(agreed.lines[0].amount, "RM 1,000.00")
  assert.equal(agreed.total, "RM 1,000.00")
  assert.ok(!("discount" in agreed.lines[0]))
  assert.ok(!("discountVisible" in agreed))
})

test("a six-month renewal is titled HALF-YEARLY", () => {
  const content = buildDocumentContent({ ...base, term: "bi_annually", periodEnd: "2027-04-08" })
  assert.match(content.docTitle, /\(HALF-YEARLY\)$/)
  assert.equal(content.lines[0].description, "(RN) SLURP! ESSENTIAL LICENSE RENEWAL (HALF-YEARLY)")
  assert.equal(content.lines[0].duration, "SUBSCRIPTION DURATION: 8 OCT 2026 - 8 APR 2027")
})

test("a receipt cites the tax invoice and the payment, and is marked paid", () => {
  const content = buildDocumentContent({
    ...base,
    kind: "receipt",
    taxInvoiceNumber: "INV-2026/09-001",
    paidAt: "2026-09-23 04:47:00.000",
    paidVia: "manual",
    paymentReference: "MBB-7781203",
  })
  assert.equal(content.docTypeTitle, "OFFICIAL RECEIPT")
  assert.deepEqual(
    content.docMeta.map((row) => [row.label, row.value]),
    [
      ["No.", "PI-2026/09-002"],
      ["Tax invoice", "INV-2026/09-001"],
      ["Date", "23/09/2026"],
      ["Method", "Bank transfer"],
      ["Reference", "MBB-7781203"],
    ]
  )
  assert.match(content.docTitle, / - PAID$/)
  assert.equal(content.totalLabel, "Total paid")
})

test("a tax invoice carries its own number and the proforma it settles", () => {
  const content = buildDocumentContent({ ...base, kind: "tax_invoice", invoiceNumber: "INV-2026/09-001", proformaNumber: "PI-2026/09-002" })
  assert.equal(content.docTypeTitle, "TAX INVOICE")
  assert.deepEqual(content.docMeta.slice(0, 2).map((row) => row.value), ["INV-2026/09-001", "PI-2026/09-002"])
})

test("tax appears only when charged, and money is spaced as the design writes it", () => {
  const taxed = buildDocumentContent({ ...base, totals: { subtotalMinor: 120000, taxRatePercent: 8, taxMinor: 9600, totalMinor: 129600 } })
  assert.equal(taxed.taxVisible, true)
  assert.equal(taxed.taxLabel, "SST 8% (exclusive)")
  assert.equal(taxed.tax, "RM 96.00")
  assert.equal(docMoney(-500), "-RM 5.00")
  assert.equal(docMoney(null), "—")
  assert.equal(docShortDate("2026-10-08"), "08/10/2026")
  assert.equal(docShortDate("2026-10-08 03:14:00.000"), "08/10/2026")
  assert.equal(docShortDate(null), "—")
})

test("Bill To prints the registered name, SSM, TIN, the PIC and their phone", () => {
  const content = buildDocumentContent({
    ...base,
    paymentEmail: "accounts@tehtarik.example",
    billTo: {
      legalName: "TEH TARIK HOUSE SDN. BHD.",
      regNoType: "BRN",
      registrationNo: "202001000202",
      oldRegistrationNo: "1412345-X",
      tin: "C00000000202",
      sstNo: null,
      street: "LOT 2-2, CONTOH PLAZA,,\nEmail: accounts@tehtarik.example\nNO.2, JALAN CONTOH 2,",
      city: "KUALA LUMPUR",
      state: "Wilayah Persekutuan Kuala Lumpur",
      postcode: "50480",
      country: "MY",
      picName: "Aminah binti Contoh",
      picPhone: "012-345 6789",
    },
  })
  assert.equal(content.billTo.name, "TEH TARIK HOUSE SDN. BHD.")
  assert.deepEqual(content.billTo.lines, [
    "SSM 202001000202 (1412345-X)",
    "TIN C00000000202",
    "Aminah binti Contoh",
    "LOT 2-2, CONTOH PLAZA",
    "NO.2, JALAN CONTOH 2",
    "50480 KUALA LUMPUR",
    "Wilayah Persekutuan Kuala Lumpur",
    "012-345 6789",
    "accounts@tehtarik.example",
  ])
  // The heading still names the franchise, never the billing entity.
  assert.match(content.docTitle, /^\(RN\) TEH TARIK HOUSE @ /)
})

test("Bill To without a profile is the company name alone; the franchise ID stays on Ship To", () => {
  const content = buildDocumentContent({ ...base, franchiseName: null })
  assert.equal(content.billTo.name, "Teh Tarik House Holdings Sdn Bhd")
  assert.deepEqual(content.billTo.lines, [])
  assert.ok(content.shipTo.lines.includes("FID 11007"))
})

test("an NRIC registration is labelled as one, and a street that names its town is not repeated", () => {
  const content = buildDocumentContent({
    ...base,
    billTo: {
      legalName: "KEDAI KOPI AH SENG",
      regNoType: "NRIC",
      registrationNo: "800101-14-5555",
      oldRegistrationNo: null,
      tin: null,
      sstNo: null,
      street: "12, JALAN CONTOH,\nTAMAN SAMPEL,\n41100 KLANG,\nSELANGOR,",
      city: "Klang",
      state: "Selangor",
      postcode: "41100",
      country: null,
    },
  })
  assert.deepEqual(content.billTo.lines, ["NRIC 800101-14-5555", "12, JALAN CONTOH", "TAMAN SAMPEL", "41100 KLANG", "SELANGOR"])
})

test("a proforma issued as a quotation is titled QUOTATION, with its PO number and a validity date", () => {
  const content = buildDocumentContent({ ...base, invoiceNumber: "QT-2026/09-001", issuedAs: "quotation", poNumber: "PO-4471" })
  assert.equal(content.docTypeTitle, "QUOTATION")
  assert.deepEqual(
    content.docMeta.map((row) => [row.label, row.value]),
    [
      ["No.", "QT-2026/09-001"],
      ["PO No.", "PO-4471"],
      ["Date", "23/09/2026"],
      ["Valid until", "08/10/2026"],
      ["Term", "1 year"],
    ]
  )
})

test("the tax invoice names the quotation it settles and carries the PO number", () => {
  const content = buildDocumentContent({
    ...base,
    kind: "tax_invoice",
    invoiceNumber: "INV-2026/09-010",
    proformaNumber: "QT-2026/09-001",
    issuedAs: "quotation",
    poNumber: "PO-4471",
    paidAt: "2026-09-25 10:00:00",
    paidVia: "manual",
  })
  assert.equal(content.docTypeTitle, "TAX INVOICE")
  const meta = Object.fromEntries(content.docMeta.map((row) => [row.label, row.value]))
  assert.equal(meta.Quotation, "QT-2026/09-001")
  assert.equal(meta["PO No."], "PO-4471")
})

test("without a PO number no PO row is printed", () => {
  const content = buildDocumentContent(base)
  assert.ok(!content.docMeta.some((row) => row.label === "PO No."))
})

test("a free-text address is printed as at most four lines", () => {
  assert.deepEqual(printedAddressLines("1, Jalan A\n\n2, Jalan B\n3, Jalan C\n4, Jalan D\n5, Jalan E"), [
    "1, Jalan A",
    "2, Jalan B",
    "3, Jalan C",
    "4, Jalan D, 5, Jalan E",
  ])
  assert.deepEqual(printedAddressLines(null), [])
})
