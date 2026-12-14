import assert from "node:assert/strict"
import test from "node:test"

import { copyItemForTaxInvoice } from "./invoice-item-copy.ts"
import type { InvoiceItemRecord } from "./invoices.ts"

function item(overrides: Partial<InvoiceItemRecord> = {}): InvoiceItemRecord {
  return {
    id: "9",
    outletSubscriptionId: "41",
    outletId: "24132",
    centralId: "C-1",
    outletName: "Teh Tarik House, Bangsar",
    shipToAddress: "12, Jalan Contoh 3\nTaman Sampel\n50480 Kuala Lumpur",
    planId: "3",
    assignmentId: "7",
    licensePlan: "essential",
    billingPlan: "annually",
    catalogAmountMinor: 120000,
    effectiveAmountMinor: 100000,
    adjustmentAmountMinor: -20000,
    priceSource: "assignment_override",
    cycleOverrideMinor: null,
    previousValidUntil: "2026-10-08 00:00:00.000",
    newValidUntil: null,
    ...overrides,
  }
}

const input = { franchiseId: "11007", taxRatePercent: 8, sortOrder: 2 }

test("the tax invoice copies every fact on the proforma's line, address included", () => {
  const copy = copyItemForTaxInvoice(item(), input)
  assert.deepEqual(copy, {
    outletSubscriptionId: "41",
    franchiseId: "11007",
    outletId: "24132",
    centralId: "C-1",
    outletName: "Teh Tarik House, Bangsar",
    shipToAddress: "12, Jalan Contoh 3\nTaman Sampel\n50480 Kuala Lumpur",
    planId: "3",
    assignmentId: "7",
    licensePlan: "essential",
    billingPlan: "annually",
    catalogAmountMinor: 120000,
    effectiveAmountMinor: 100000,
    adjustmentAmountMinor: -20000,
    priceSource: "assignment_override",
    cycleOverrideMinor: null,
    lineAmountMinor: 100000,
    taxRatePercent: "8.00",
    previousValidUntil: "2026-10-08 00:00:00.000",
    newValidUntil: null,
    sortOrder: 2,
  })
})

test("an outlet with no address on file copies as no address, not as an empty string", () => {
  const copy = copyItemForTaxInvoice(item({ shipToAddress: null }), input)
  assert.equal(copy.shipToAddress, null)
})

test("the line amount is what was charged, and the tax rate is the invoice's own", () => {
  const copy = copyItemForTaxInvoice(item({ effectiveAmountMinor: 100000, catalogAmountMinor: 120000 }), {
    franchiseId: "11007",
    taxRatePercent: 0,
    sortOrder: 0,
  })
  assert.equal(copy.lineAmountMinor, 100000)
  assert.equal(copy.taxRatePercent, "0.00")
  assert.equal(copy.sortOrder, 0)
})
