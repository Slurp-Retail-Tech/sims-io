import assert from "node:assert/strict"
import test from "node:test"

import type { AssignmentRecord, PlanRecord } from "./plan-resolution.ts"
import {
  agreedTermLine,
  availableTermsForInvoice,
  decideTermChange,
  repriceInvoiceForTerm,
  termOptionsForInvoice,
  termsLimitedByAgreedPrice,
} from "./term-change.ts"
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

test("an agreed price is offered only on its terms: switches to the other term are refused", () => {
  // Rehearsal O2: the page offered RM 650 for six months beside RM 600 agreed for a year.
  const yearly: AssignmentRecord = { ...assignment, overridePriceAnnuallyMinor: 60000, approvalStatus: "approved" }
  assert.deepEqual(availableTermsForInvoice([line({ assignment: yearly })], "annually"), ["annually"])
  assert.deepEqual(
    repriceInvoiceForTerm({ lines: [line({ assignment: yearly })], term: "bi_annually", taxRatePercent: 0, thresholdPercent: 15 }),
    { ok: false, reason: "agreed_term_only", outletId: "3" }
  )

  // Six months only: six months at the agreed price, never the catalog year.
  const sixMonth: AssignmentRecord = { ...assignment, overridePriceBiAnnuallyMinor: 65000 }
  assert.deepEqual(availableTermsForInvoice([line({ assignment: sixMonth })], "bi_annually"), ["bi_annually"])
  assert.deepEqual(
    repriceInvoiceForTerm({ lines: [line({ assignment: sixMonth })], term: "annually", taxRatePercent: 0, thresholdPercent: 15 }),
    { ok: false, reason: "agreed_term_only", outletId: "3" }
  )
  const onSix = repriceInvoiceForTerm({ lines: [line({ assignment: sixMonth })], term: "bi_annually", taxRatePercent: 0, thresholdPercent: 15 })
  assert.ok(onSix.ok)
  if (onSix.ok) assert.equal(onSix.lines[0].effectiveMinor, 65000)

  // Both terms agreed: both offered, each at its agreed price.
  const both: AssignmentRecord = { ...assignment, overridePriceAnnuallyMinor: 110000, overridePriceBiAnnuallyMinor: 65000 }
  assert.deepEqual(availableTermsForInvoice([line({ assignment: both })], "annually"), ["annually", "bi_annually"])
  const toSix = repriceInvoiceForTerm({ lines: [line({ assignment: both })], term: "bi_annually", taxRatePercent: 0, thresholdPercent: 15 })
  assert.ok(toSix.ok)
  if (toSix.ok) {
    assert.equal(toSix.lines[0].effectiveMinor, 65000)
    assert.equal(toSix.lines[0].priceSource, "assignment_override")
  }
})

test("a grouped invoice is offered the terms every line can be offered at", () => {
  const yearly: AssignmentRecord = { ...assignment, id: "11", outletId: "4", scope: "outlet", overridePriceAnnuallyMinor: 110000 }
  const sixMonth: AssignmentRecord = { ...assignment, id: "12", outletId: "5", scope: "outlet", overridePriceBiAnnuallyMinor: 65000 }
  const catalog = line()

  // Catalog + yearly agreed: yearly only, and a switch to six months names the agreed outlet.
  const withYearly = [catalog, line({ itemId: "101", outletId: "4", assignment: yearly })]
  assert.deepEqual(availableTermsForInvoice(withYearly, "annually"), ["annually"])
  assert.equal(agreedTermLine(withYearly, "bi_annually")?.outletId, "4")
  assert.equal(agreedTermLine(withYearly, "annually"), null)
  assert.deepEqual(
    repriceInvoiceForTerm({ lines: withYearly, term: "bi_annually", taxRatePercent: 0, thresholdPercent: 15 }),
    { ok: false, reason: "agreed_term_only", outletId: "4" }
  )

  // Catalog + six-month agreed: six months only.
  const withSix = [catalog, line({ itemId: "102", outletId: "5", assignment: sixMonth })]
  assert.deepEqual(availableTermsForInvoice(withSix, "bi_annually"), ["bi_annually"])

  // Yearly agreed + six-month agreed: no common term, so only the current term
  // is listed (the cycle splits such a group by term; see splitGroupByTerm).
  const noCommon = [line({ itemId: "101", outletId: "4", assignment: yearly }), line({ itemId: "102", outletId: "5", assignment: sixMonth })]
  assert.deepEqual(availableTermsForInvoice(noCommon, "annually"), ["annually"])

  // Without agreed lines both terms come back.
  assert.deepEqual(availableTermsForInvoice([catalog, line({ itemId: "103", outletId: "6" })], "annually"), ["annually", "bi_annually"])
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

test("a switch whose repriced line would need approval is refused (yearly agreed price)", () => {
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

test("a switch onto an approved agreed price beyond the threshold is allowed (yearly agreed price)", () => {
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

// The three tests below are the pre-4.49.4 originals, restored unchanged: they
// switch onto a six-month agreed price, which the 4.49.5 rule still allows.

test("an assignment override on the target term is honoured, with the adjustment recorded", () => {
  const discounted: AssignmentRecord = {
    ...assignment,
    overridePriceBiAnnuallyMinor: 65000,
    overrideReason: "Negotiated",
    approvalStatus: "approved",
  }
  const result = repriceInvoiceForTerm({
    lines: [line({ assignment: discounted })],
    term: "bi_annually",
    taxRatePercent: 0,
    thresholdPercent: 15,
  })
  assert.ok(result.ok)
  if (!result.ok) return
  assert.equal(result.lines[0].effectiveMinor, 65000)
  assert.equal(result.lines[0].adjustmentMinor, -5000)
  assert.equal(result.lines[0].priceSource, "assignment_override")
})

test("a switch whose repriced line would need approval is refused", () => {
  // The six-month override is 40% off catalog: beyond the threshold, and it
  // was never approved, so the merchant cannot reach it by switching terms.
  const steep: AssignmentRecord = {
    ...assignment,
    overridePriceBiAnnuallyMinor: 42000,
    overrideReason: "Too steep",
    approvalStatus: "pending",
  }
  const result = repriceInvoiceForTerm({
    lines: [line({ assignment: steep })],
    term: "bi_annually",
    taxRatePercent: 0,
    thresholdPercent: 15,
  })
  assert.deepEqual(result, { ok: false, reason: "requires_approval", outletId: "3" })
})

test("a switch onto an approved agreed price beyond the threshold is allowed", () => {
  // RM350.00 against RM700.00 is 50% off; the approval covers both terms.
  const approved: AssignmentRecord = {
    ...assignment,
    overridePriceAnnuallyMinor: 60000,
    overridePriceBiAnnuallyMinor: 35000,
    overrideReason: "Pilot price",
    approvalStatus: "approved",
  }
  const result = repriceInvoiceForTerm({
    lines: [line({ assignment: approved })],
    term: "bi_annually",
    taxRatePercent: 0,
    thresholdPercent: 15,
  })
  assert.ok(result.ok)
  if (!result.ok) return
  assert.equal(result.lines[0].effectiveMinor, 35000)
  assert.equal(result.lines[0].adjustmentMinor, -35000)
})

// M1: a term change is decided in full before any side effect. A refusal must
// not supersede the merchant's live payment session or move the invoice back
// to issued; only an `apply` decision carries those steps.

function decide(overrides: Partial<Parameters<typeof decideTermChange>[0]> = {}): ReturnType<typeof decideTermChange> {
  return decideTermChange({
    invoice: { status: "payment_pending", dueDate: "2026-12-20" },
    currentTerm: "annually",
    lines: [line()],
    term: "bi_annually",
    hasLiveSession: true,
    graceWindowDays: 7,
    taxRatePercent: 0,
    thresholdPercent: 15,
    today: "2026-12-08",
    ...overrides,
  })
}

test("a refused agreed-term switch leaves the live session and the pending status alone", () => {
  // Yearly agreed price, merchant mid-payment, staff try six months.
  const agreedYearly: AssignmentRecord = { ...assignment, overridePriceAnnuallyMinor: 110000, overrideReason: "Agreed" }
  const decision = decide({ lines: [line({ assignment: agreedYearly })] })
  assert.deepEqual(decision, { kind: "refuse", reason: "agreed_term_only", outletId: "3" })
  assert.ok(!("supersedeSession" in decision))
  assert.ok(!("reopenInvoice" in decision))
})

test("every refusal is found before a session would be superseded", () => {
  const steep: AssignmentRecord = {
    ...assignment,
    overridePriceAnnuallyMinor: 120000,
    overridePriceBiAnnuallyMinor: 42000,
    overrideReason: "Too steep",
    approvalStatus: "pending",
  }
  const cases: Array<[string, ReturnType<typeof decideTermChange>]> = [
    ["term_unavailable", decide({ lines: [line({ plan: annualOnly })] })],
    ["requires_approval", decide({ lines: [line({ assignment: steep })] })],
    // A line with no plan offers only the current term.
    ["term_unavailable", decide({ lines: [line(), line({ itemId: "101", outletId: "4", plan: null })] })],
    ["not_payable", decide({ invoice: { status: "payment_pending", dueDate: "2026-11-01" } })],
    ["not_payable", decide({ invoice: { status: "cancelled", dueDate: "2026-12-20" } })],
  ]
  for (const [reason, decision] of cases) {
    assert.equal(decision.kind, "refuse", reason)
    if (decision.kind === "refuse") assert.equal(decision.reason, reason)
  }
})

test("an unchanged term touches nothing, even with a live session", () => {
  assert.deepEqual(decide({ term: "annually" }), { kind: "unchanged" })
})

test("an accepted switch supersedes the live session and reopens a pending invoice, in that order", () => {
  const decision = decide()
  assert.equal(decision.kind, "apply")
  if (decision.kind !== "apply") return
  assert.equal(decision.supersedeSession, true)
  assert.equal(decision.reopenInvoice, true)
  assert.equal(decision.fromTerm, "annually")
  assert.equal(decision.repriced.totals.totalMinor, 70000)
})

test("an accepted switch with no live session supersedes nothing and keeps the status", () => {
  const decision = decide({ hasLiveSession: false, invoice: { status: "issued", dueDate: "2026-12-20" } })
  assert.equal(decision.kind, "apply")
  if (decision.kind !== "apply") return
  assert.equal(decision.supersedeSession, false)
  assert.equal(decision.reopenInvoice, false)
})

test("the staff term options offer only the terms the switch would accept", () => {
  const base = {
    invoice: { status: "issued" as const, dueDate: "2026-12-20" },
    currentTerm: "annually" as const,
    currentTotalMinor: 120000,
    graceWindowDays: 7,
    taxRatePercent: 0,
    thresholdPercent: 15,
    today: "2026-12-08",
  }
  assert.deepEqual(termOptionsForInvoice({ ...base, lines: [line()] }), [
    { term: "annually", current: true, refusal: null, totalMinor: 120000 },
    { term: "bi_annually", current: false, refusal: null, totalMinor: 70000 },
  ])
  const agreedYearly: AssignmentRecord = { ...assignment, overridePriceAnnuallyMinor: 110000 }
  assert.deepEqual(termOptionsForInvoice({ ...base, currentTotalMinor: 110000, lines: [line({ assignment: agreedYearly })] }), [
    { term: "annually", current: true, refusal: null, totalMinor: 110000 },
    { term: "bi_annually", current: false, refusal: "agreed_term_only", totalMinor: null },
  ])
  assert.equal(
    termOptionsForInvoice({ ...base, lines: [line({ plan: annualOnly })] })[1].refusal,
    "term_unavailable"
  )
})

test("an invoice is limited by an agreed price when any line's agreed price covers one term", () => {
  assert.equal(termsLimitedByAgreedPrice([line()]), false, "catalog price")
  assert.equal(termsLimitedByAgreedPrice([line({ plan: annualOnly })]), false, "catalog annual-only plan is not an agreed price")
  const yearly: AssignmentRecord = { ...assignment, overridePriceAnnuallyMinor: 110000 }
  const both: AssignmentRecord = { ...assignment, overridePriceAnnuallyMinor: 110000, overridePriceBiAnnuallyMinor: 65000 }
  assert.equal(termsLimitedByAgreedPrice([line(), line({ itemId: "101", assignment: yearly })]), true)
  assert.equal(termsLimitedByAgreedPrice([line({ assignment: both })]), false, "both terms agreed")
  assert.equal(termsLimitedByAgreedPrice([]), false)
})
