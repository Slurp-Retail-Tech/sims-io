import assert from "node:assert/strict"
import test from "node:test"

import {
  DEFAULT_NUMBER_PREFIXES,
  formatInvoiceNumber,
  isValidNumberPrefix,
  mintRenewalToken,
  prefixForSeries,
  toObjectKeySafeNumber,
} from "./numbering.ts"

test("formats a proforma number in Slurp's convention", () => {
  assert.equal(formatInvoiceNumber("PI", 2026, 9, 14), "PI-2026/09-014")
})

test("formats a tax invoice number in its own series", () => {
  assert.equal(formatInvoiceNumber("INV", 2026, 9, 1), "INV-2026/09-001")
})

test("formats a quotation number in its own series", () => {
  assert.equal(formatInvoiceNumber("QT", 2026, 10, 3), "QT-2026/10-003")
})

test("zero-pads the month and the counter", () => {
  assert.equal(formatInvoiceNumber("PI", 2026, 1, 7), "PI-2026/01-007")
  assert.equal(formatInvoiceNumber("PI", 2026, 12, 99), "PI-2026/12-099")
})

test("lets the counter overflow past three digits rather than wrapping", () => {
  // A busy month must not silently reuse 001.
  assert.equal(formatInvoiceNumber("PI", 2026, 9, 1000), "PI-2026/09-1000")
})

test("makes a number safe to use as an object key or a path segment", () => {
  // The slash in the number is the reason this exists.
  assert.equal(toObjectKeySafeNumber("PI-2026/09-014"), "PI-2026-09-014")
  assert.equal(toObjectKeySafeNumber("INV-2026/09-001"), "INV-2026-09-001")
})

test("mints a 43-character URL-safe token", () => {
  const token = mintRenewalToken()
  assert.equal(token.length, 43)
  assert.match(token, /^[A-Za-z0-9_-]+$/)
})

test("mints a different token every time", () => {
  // Unguessable is the only protection the public pages have.
  const tokens = new Set(Array.from({ length: 200 }, () => mintRenewalToken()))
  assert.equal(tokens.size, 200)
})

// ---------------------------------------------------------------------------
// Configurable prefixes (migration 046)
// ---------------------------------------------------------------------------

test("keeps PI, QT and INV until a prefix is set, so nothing changes on deploy", () => {
  assert.deepEqual(DEFAULT_NUMBER_PREFIXES, { proforma: "PI", quotation: "QT", taxInvoice: "INV" })
  assert.equal(prefixForSeries("PI", null), "PI")
  assert.equal(prefixForSeries("QT", undefined), "QT")
  assert.equal(prefixForSeries("INV", {}), "INV")
})

test("numbers each kind of document under the prefix set for it", () => {
  const configured = { proforma: "SPI", quotation: "SQT", taxInvoice: "SINV" }
  assert.equal(prefixForSeries("PI", configured), "SPI")
  assert.equal(prefixForSeries("QT", configured), "SQT")
  assert.equal(prefixForSeries("INV", configured), "SINV")
  assert.equal(formatInvoiceNumber(prefixForSeries("PI", configured), 2027, 2, 1), "SPI-2027/02-001")
})

test("falls back to the default for a stored prefix that is not a valid one", () => {
  assert.equal(prefixForSeries("PI", { proforma: "pi" }), "PI")
  assert.equal(prefixForSeries("PI", { proforma: "P" }), "PI")
  assert.equal(prefixForSeries("INV", { taxInvoice: "TOOLONGX" }), "INV")
})

test("accepts 2 to 6 capital letters and nothing else", () => {
  for (const value of ["PI", "QT", "INV", "SLURPI", "ABCDEF"]) {
    assert.equal(isValidNumberPrefix(value), true, value)
  }
  for (const value of ["P", "ABCDEFG", "pi", "P1", "PI-", "", " PI", null, 12]) {
    assert.equal(isValidNumberPrefix(value), false, String(value))
  }
})
