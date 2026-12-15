import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import test from "node:test"

import { PDFArray, PDFDocument, PDFRawStream, decodePDFRawStream } from "pdf-lib"
import type { PDFObject } from "pdf-lib"

import { RENEWAL_TERMS_LINES, buildDocumentContent } from "../renewal/document-content.ts"
import type { DocumentSource } from "../renewal/document-content.ts"
import { formatDocumentDate, renderRenewalDocument } from "./renewal-documents.ts"
import type { RenewalDocument } from "./renewal-documents.ts"
import { sanitizePdfText } from "./layout.ts"

function source(overrides: Partial<DocumentSource> = {}): DocumentSource {
  return {
    kind: "proforma",
    invoiceNumber: "PI-2026/09-014",
    issueDate: "2026-09-17",
    dueDate: "2026-10-02",
    paidAt: null,
    paidVia: null,
    paymentReference: null,
    companyName: "Kedai Kopi Sdn Bhd",
    franchiseName: "Kedai Kopi",
    franchiseId: "501",
    paymentEmail: null,
    isGrouped: false,
    outletCount: 1,
    term: "annually",
    periodEnd: "2027-10-02",
    currencyCode: "MYR",
    lines: [
      {
        outletId: "3",
        outletName: "Outlet Three",
        licensePlan: "essential",
        previousValidUntil: "2026-10-02",
        newValidUntil: null,
        catalogMinor: 120000,
        adjustmentMinor: 0,
        amountMinor: 120000,
      },
    ],
    totals: { subtotalMinor: 120000, taxRatePercent: 0, taxMinor: 0, totalMinor: 120000 },
    ...overrides,
  }
}

function document(sourceOverrides: Partial<DocumentSource> = {}, overrides: Partial<RenewalDocument> = {}): RenewalDocument {
  const built = source(sourceOverrides)
  return {
    kind: built.kind,
    invoiceNumber: built.invoiceNumber,
    content: buildDocumentContent(built),
    seller: { name: "Slurp", lines: ["Renewals", "renewals@example.test"] },
    payLink: built.kind === "proforma" ? "https://sims.example.test/renew/abc" : null,
    ...overrides,
  }
}

test("renders a one-page proforma with the number in the title", async () => {
  const bytes = await renderRenewalDocument(document())
  assert.equal(Buffer.from(bytes.slice(0, 5)).toString(), "%PDF-")
  const parsed = await PDFDocument.load(bytes)
  assert.equal(parsed.getPageCount(), 1)
  assert.equal(parsed.getTitle(), "PROFORMA INVOICE PI-2026/09-014")
})

test("the Slurp logo is drawn when given, and a bad one never costs the document", async () => {
  const logo = new Uint8Array(readFileSync(new URL("../../../public/slurp-logo-basic-03.png", import.meta.url)))
  const withLogo = await renderRenewalDocument(document({}, { logo }))
  const without = await renderRenewalDocument(document())
  assert.ok(withLogo.byteLength > without.byteLength, "the embedded logo adds to the file")
  const broken = await renderRenewalDocument(document({}, { logo: new Uint8Array([1, 2, 3]) }))
  assert.equal(Buffer.from(broken.slice(0, 5)).toString(), "%PDF-")
})

test("a long grouped invoice breaks across pages rather than overflowing", async () => {
  const lines = Array.from({ length: 60 }, (_, index) => ({
    outletId: String(index + 1),
    outletName: `Outlet ${index + 1} with a deliberately long trading name to force wrapping`,
    licensePlan: "premium",
    previousValidUntil: "2026-10-02",
    newValidUntil: null,
    catalogMinor: 70000,
    adjustmentMinor: -5000,
    amountMinor: 65000,
  }))
  const bytes = await renderRenewalDocument(
    document({
      isGrouped: true,
      outletCount: 60,
      term: "bi_annually",
      lines,
      totals: { subtotalMinor: 65000 * 60, taxRatePercent: 0, taxMinor: 0, totalMinor: 65000 * 60 },
    })
  )
  const parsed = await PDFDocument.load(bytes)
  assert.ok(parsed.getPageCount() >= 2, `expected multiple pages, got ${parsed.getPageCount()}`)
})

test("a non-Latin outlet name does not abort the render", async () => {
  const bytes = await renderRenewalDocument(
    document({ lines: [{ ...source().lines[0], outletName: "咖啡店 ☕ Kopitiam" }] })
  )
  assert.equal(Buffer.from(bytes.slice(0, 5)).toString(), "%PDF-")
  assert.equal(sanitizePdfText("咖啡店 ☕ Kopitiam"), "??? ? Kopitiam")
})

test("typographic characters the standard font can encode are kept", async () => {
  assert.equal(sanitizePdfText("8 OCT 2026 – 8 OCT 2027 — “Kopi” ‘Ais’ … • € ™"), "8 OCT 2026 – 8 OCT 2027 — “Kopi” ‘Ais’ … • € ™")
  // And they really render: drawText throws on a character the font lacks.
  const bytes = await renderRenewalDocument(
    document({ lines: [{ ...source().lines[0], outletName: "Kedai “Kopi” – Bangsar … ™" }] })
  )
  assert.equal(Buffer.from(bytes.slice(0, 5)).toString(), "%PDF-")
})

test("receipt and tax invoice render with the titles the page uses", async () => {
  const receipt = await PDFDocument.load(
    await renderRenewalDocument(
      document({
        kind: "receipt",
        taxInvoiceNumber: "INV-2026/10-003",
        paidAt: "2026-10-01 06:12:00.000",
        paidVia: "commercepay",
        paymentReference: "2005671137F81FD81D89D8",
      })
    )
  )
  assert.equal(receipt.getTitle(), "OFFICIAL RECEIPT PI-2026/09-014")

  const tax = await PDFDocument.load(
    await renderRenewalDocument(
      document({ kind: "tax_invoice", invoiceNumber: "INV-2026/10-003", proformaNumber: "PI-2026/09-014" })
    )
  )
  assert.equal(tax.getTitle(), "TAX INVOICE INV-2026/10-003")
})

test("a discounted, six-month document with bank remarks renders as one page", async () => {
  const bytes = await renderRenewalDocument(
    document({
      term: "bi_annually",
      periodEnd: "2027-04-02",
      paymentTerm: "NET30",
      salesAgent: "Aisyah Contoh",
      bankTransferRemarks:
        "Bank transfer: Sample Bank 0000 1111 2222, Sample Company Sdn Bhd\nPut your outlet name in the reference.\nEmail proof to renewals@example.test.",
      lines: [
        {
          ...source().lines[0],
          outletName: "Outlet Three, Bangsar",
          shipToAddress: "12, Jalan Contoh 3\n50480 Kuala Lumpur",
          catalogMinor: 120000,
          adjustmentMinor: -20000,
          amountMinor: 100000,
        },
      ],
      totals: { subtotalMinor: 100000, taxRatePercent: 0, taxMinor: 0, totalMinor: 100000 },
    })
  )
  assert.equal(Buffer.from(bytes.slice(0, 5)).toString(), "%PDF-")
  const parsed = await PDFDocument.load(bytes)
  assert.equal(parsed.getPageCount(), 1)
})

test("a grouped invoice carries each outlet's address on its line and stays on the pages the items need", async () => {
  const lines = Array.from({ length: 20 }, (_, index) => ({
    outletId: String(index + 1),
    outletName: `Outlet ${index + 1}, Jalan Sampel`,
    licensePlan: "premium",
    previousValidUntil: "2026-10-02",
    newValidUntil: null,
    catalogMinor: 70000,
    adjustmentMinor: -5000,
    amountMinor: 65000,
    shipToAddress: `${index + 1}, Jalan Sampel ${index + 1}\nTaman Contoh\n50480 Kuala Lumpur`,
  }))
  const bytes = await renderRenewalDocument(
    document({
      isGrouped: true,
      outletCount: 20,
      lines,
      totals: { subtotalMinor: 65000 * 20, taxRatePercent: 0, taxMinor: 0, totalMinor: 65000 * 20 },
    })
  )
  const parsed = await PDFDocument.load(bytes)
  // Grouped Ship To no longer repeats twenty outlets and addresses above the
  // table, so the pages come from the items alone.
  assert.ok(parsed.getPageCount() <= 4, `expected at most 4 pages, got ${parsed.getPageCount()}`)
})

test("dates are read literally, never through the local timezone", () => {
  assert.equal(formatDocumentDate("2026-10-15"), "15 Oct 2026")
  assert.equal(formatDocumentDate("2026-10-15 00:30:00.000"), "15 Oct 2026")
  assert.equal(formatDocumentDate(null), "-")
  assert.equal(formatDocumentDate("not a date"), "not a date")
})

/** The text drawn on each page, one string per page (standard fonts write WinAnsi hex strings). */
async function pageTexts(bytes: Uint8Array): Promise<string[]> {
  const parsed = await PDFDocument.load(bytes)
  return parsed.getPages().map((page) => {
    const contents: PDFObject | undefined = page.node.Contents()
    const streams = contents instanceof PDFArray ? contents.asArray().map((ref) => parsed.context.lookup(ref)) : [contents]
    let operators = ""
    for (const stream of streams) {
      if (stream instanceof PDFRawStream) {
        operators += Buffer.from(decodePDFRawStream(stream).decode()).toString("latin1")
      }
    }
    return [...operators.matchAll(/<([0-9A-Fa-f]*)>\s*Tj/g)]
      .map((match) => Buffer.from(match[1], "hex").toString("latin1"))
      .join("\n")
  })
}

test("the TERMS & CONDITIONS heading always starts the page its first lines are on", async () => {
  // Rehearsal B3: on PIR-2027/02-025 the heading sat at the foot of page 1
  // and the terms began on page 2. Walk the bank remarks and the outlet
  // count through enough layouts that the heading lands at every height.
  const firstTerm = RENEWAL_TERMS_LINES[0].slice(0, 30)
  const remarks = Array.from({ length: 8 }, (_, index) => `Remark line ${index + 1}: Sample Bank 0000 1111 2222`)
  let checked = 0
  let spilled = 0
  for (let outlets = 1; outlets <= 12; outlets += 1) {
    for (let remarkCount = 0; remarkCount <= 8; remarkCount += 1) {
      const lines = Array.from({ length: outlets }, (_, index) => ({
        ...source().lines[0],
        outletId: String(index + 1),
        outletName: `Outlet ${index + 1}, Jalan Sampel`,
        shipToAddress: index % 3 === 0 ? `${index + 1}, Jalan Sampel\n50480 Kuala Lumpur` : null,
      }))
      const texts = await pageTexts(
        await renderRenewalDocument(
          document({
            isGrouped: outlets > 1,
            outletCount: outlets,
            bankTransferRemarks: remarks.slice(0, remarkCount).join("\n"),
            lines,
            totals: { subtotalMinor: 120000 * outlets, taxRatePercent: 0, taxMinor: 0, totalMinor: 120000 * outlets },
          })
        )
      )
      const headingPage = texts.findIndex((text) => text.includes("TERMS & CONDITIONS"))
      const termsPage = texts.findIndex((text) => text.includes(firstTerm))
      assert.ok(headingPage >= 0 && termsPage >= 0, "heading and terms are both drawn")
      assert.equal(
        headingPage,
        termsPage,
        `${outlets} outlet(s), ${remarkCount} remark line(s): heading on page ${headingPage + 1}, terms on page ${termsPage + 1}`
      )
      checked += 1
      if (texts.length > 1) spilled += 1
    }
  }
  assert.equal(checked, 108)
  assert.ok(spilled > 0, "some layouts run past page 1, so page breaks are exercised")
})
