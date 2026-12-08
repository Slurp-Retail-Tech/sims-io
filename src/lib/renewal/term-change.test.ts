import assert from "node:assert/strict"
import test from "node:test"

import type { AssignmentRecord, PlanRecord } from "./plan-resolution.ts"
import { availableTermsForInvoice, repriceInvoiceForTerm, yearlyOnlyLine } from "./term-change.ts"
import type { LineContext } from "./term-change.ts"

const plan: PlanRecord = {
  id: "1",
  planCode: "ESS-STD",
  planName: "Essential Standard",
  licensePlan: "essential",
  priceAnnuallyMinor: 120000,
  priceBiAnnuallyMinor: 70000,
  isActive: true,
}

const annualOnly: PlanRecord = { ...plan, id: "2", priceBiAnnuallyMinor: null }

const assignment: AssignmentRecord = {
  id: "10",
  planId: "1",
  scope: "franchise",
  franchiseId: "501",
  outletId: null,
  overridePriceAnnuallyMinor: null,
  overridePriceBiAnnuallyMinor: null,
  overrideReason: null,
  defaultBillingPlan: "annually",
  approvalStatus: "not_required",
  isActive: true,
}

function line(overrides: Partial<LineContext> = {}): LineContext {
  return {
    itemId: "100",
    outletId: "3",
    plan,
    assignment,
    cycleOverrideMinor: null,
    previousValidUntilDate: "2026-10-15",
    ...overrides,
  }
}

test("both terms are offered when every line has both prices", () => {
  assert.deepEqual(availableTermsForInvoice([line()], "annually"), ["annually", "bi_annually"])
})

test("a plan with no six-month price removes six months from the whole invoice", () => {
  assert.deepEqual(
    availableTermsForInvoice(
      [line(), line({ itemId: "101", outletId: "4", plan: annualOnly })],
      "annually"
    ),
    ["annually"]
  )
})

test("a cycle override pins the invoice to its current term", () => {
  assert.deepEqual(
    availableTermsForInvoice(
      [line(), line({ itemId: "101", outletId: "4", cycleOverrideMinor: 100000 })],
      "annually"
    ),
    ["annually"]
  )
})

test("switching to six months reprices every line and moves the period", () => {
  const result = repriceInvoiceForTerm({
    lines: [line(), line({ itemId: "101", outletId: "4", previousValidUntilDate: "2026-10-20" })],
    term: "bi_annually",
    taxRatePercent: 0,
    thresholdPercent: 15,
  })
  assert.ok(result.ok)
  if (!result.ok) return
  assert.equal(result.termMonths, 6)
  assert.deepEqual(result.lines.map((entry) => entry.effectiveMinor), [70000, 70000])
  assert.deepEqual(result.lines.map((entry) => entry.newValidUntilDate), ["2027-04-15", "2027-04-20"])
  assert.equal(result.totals.subtotalMinor, 140000)
  assert.equal(result.totals.totalMinor, 140000)
  assert.equal(result.periodStart, "2026-10-15")
  assert.equal(result.periodEnd, "2027-04-15")
})

test("an agreed yearly price is honoured on the yearly term, with the adjustment recorded", () => {
  const discounted: AssignmentRecord = {
    ...assignment,
    overridePriceAnnuallyMinor: 110000,
    overrideReason: "Negotiated",
  }
  const result = repriceInvoiceForTerm({
    lines: [line({ assignment: discounted })],
    term: "annually",
    taxRatePercent: 0,
    thresholdPercent: 15,
  })
  assert.ok(result.ok)
  if (!result.ok) return
  assert.equal(result.lines[0].effectiveMinor, 110000)
  assert.equal(result.lines[0].adjustmentMinor, -10000)
  assert.equal(result.lines[0].priceSource, "assignment_override")
})

test("an outlet with an agreed price is yearly-only: no six-month offer, and a switch to six months is refused", () => {
  // Rehearsal O2: the page offered RM 650 for six months beside RM 600 agreed for a year.
  const agreed: AssignmentRecord = { ...assignment, overridePriceAnnuallyMinor: 60000, approvalStatus: "approved" }
  assert.deepEqual(availableTermsForInvoice([line({ assignment: agreed })], "annually"), ["annually"])
  assert.deepEqual(
    repriceInvoiceForTerm({ lines: [line({ assignment: agreed })], term: "bi_annually", taxRatePercent: 0, thresholdPercent: 15 }),
    { ok: false, reason: "yearly_only", outletId: "3" }
  )
  // A six-month agreed price counts as an agreed price too.
  const sixMonth: AssignmentRecord = { ...assignment, overridePriceBiAnnuallyMinor: 65000 }
  assert.deepEqual(availableTermsForInvoice([line({ assignment: sixMonth })], "annually"), ["annually"])
})

test("a grouped invoice with one agreed-price line is yearly-only for every outlet", () => {
  const agreed: AssignmentRecord = { ...assignment, id: "11", outletId: "4", scope: "outlet", overridePriceAnnuallyMinor: 100000 }
  const lines = [line(), line({ itemId: "101", outletId: "4", assignment: agreed }), line({ itemId: "102", outletId: "5" })]
  assert.deepEqual(availableTermsForInvoice(lines, "annually"), ["annually"])
  assert.equal(yearlyOnlyLine(lines, "bi_annually")?.outletId, "4")
  assert.equal(yearlyOnlyLine(lines, "annually"), null)
  assert.deepEqual(
    repriceInvoiceForTerm({ lines, term: "bi_annually", taxRatePercent: 0, thresholdPercent: 15 }),
    { ok: false, reason: "yearly_only", outletId: "4" }
  )
  // An invoice already on six months still lists it (it is what the document says) and offers 1 year.
  assert.deepEqual(availableTermsForInvoice(lines, "bi_annually"), ["bi_annually", "annually"])
  // Without the agreed line both terms come back.
  assert.deepEqual(availableTermsForInvoice([line(), line({ itemId: "102", outletId: "5" })], "annually"), ["annually", "bi_annually"])
})

test("tax is applied on the repriced subtotal", () => {
  const result = repriceInvoiceForTerm({
    lines: [line()],
    term: "bi_annually",
    taxRatePercent: 8,
    thresholdPercent: 15,
  })
  assert.ok(result.ok)
  if (!result.ok) return
  assert.equal(result.totals.taxMinor, 5600)
  assert.equal(result.totals.totalMinor, 75600)
})

test("a term no line can be priced on is refused, naming the outlet", () => {
  const result = repriceInvoiceForTerm({
    lines: [line(), line({ itemId: "101", outletId: "4", plan: annualOnly })],
    term: "bi_annually",
    taxRatePercent: 0,
    thresholdPercent: 15,
  })
  assert.deepEqual(result, { ok: false, reason: "term_unavailable", outletId: "4" })
})

test("a switch whose repriced line would need approval is refused", () => {
  // The yearly override is 40% off catalog: beyond the threshold, and it
  // was never approved, so the merchant cannot reach it by switching terms.
  const steep: AssignmentRecord = {
    ...assignment,
    overridePriceAnnuallyMinor: 72000,
    overrideReason: "Too steep",
    approvalStatus: "pending",
  }
  const result = repriceInvoiceForTerm({
    lines: [line({ assignment: steep })],
    term: "annually",
    taxRatePercent: 0,
    thresholdPercent: 15,
  })
  assert.deepEqual(result, { ok: false, reason: "requires_approval", outletId: "3" })
})

test("a switch onto an approved agreed price beyond the threshold is allowed", () => {
  // RM600.00 against RM1,200.00 is 50% off, and approved.
  const approved: AssignmentRecord = {
    ...assignment,
    overridePriceAnnuallyMinor: 60000,
    overrideReason: "Pilot price",
    approvalStatus: "approved",
  }
  const result = repriceInvoiceForTerm({
    lines: [line({ assignment: approved })],
    term: "annually",
    taxRatePercent: 0,
    thresholdPercent: 15,
  })
  assert.ok(result.ok)
  if (!result.ok) return
  assert.equal(result.lines[0].effectiveMinor, 60000)
  assert.equal(result.lines[0].adjustmentMinor, -60000)
})
