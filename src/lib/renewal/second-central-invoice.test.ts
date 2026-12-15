/**
 * A franchise's main licence and its 2nd Central on one renewal document.
 *
 * A 2nd Central is its own outlet (its own OID in POS) on a plan whose
 * Licence is "2ND CENTRAL". These tests pin when it lands on the same
 * proforma as the main licence, and how that document reads:
 *
 * - Nightly cycle: one document per franchise and expiry date only when the
 *   franchise has grouped invoicing switched on
 *   (`renewal_franchise_settings.group_invoice_enabled`, off by default),
 *   and only for outlets on the same term. Otherwise one document per outlet.
 *   Since 4.50.1 the renewal book import switches it on for a franchise with
 *   a billed 2nd Central, unless a person switched it off.
 * - Manual renewal: staff choose the outlets; any outlets of one franchise
 *   with the same expiry go on one document, whatever the grouping switch.
 *
 * Every name, id and price below is invented.
 */

import assert from "node:assert/strict"
import test from "node:test"

import type { ParsedBookRow } from "./book-import-parse.ts"
import { planBookImport } from "./book-import-plan.ts"
import { buildDocumentContent } from "./document-content.ts"
import type { DocumentSource } from "./document-content.ts"
import { buildInvoiceDraft, groupDueSubscriptions, splitGroupByTerm } from "./invoice-build.ts"
import type { DueSubscription, InvoiceDraft, PricedLine } from "./invoice-build.ts"
import { checkSelection, manualGroupKey, priceOutletForTerm } from "./manual-renewal.ts"
import type { AssignmentRecord, BillingTerm, PlanRecord } from "./plan-resolution.ts"

const FRANCHISE = "9100"
const EXPIRY = "2027-03-31"

function outlet(outletId: string, name: string, overrides: Partial<DueSubscription> = {}): DueSubscription {
  return {
    outletSubscriptionId: `s-${outletId}`,
    franchiseId: FRANCHISE,
    outletId,
    centralId: null,
    outletName: name,
    companyName: "Contoh Makan Sdn Bhd",
    validUntilDate: EXPIRY,
    billedBy: "slurp",
    billingHold: false,
    ...overrides,
  }
}

const MAIN = outlet("501", "Contoh Makan, Kajang")
const SECOND = outlet("502", "Contoh Makan, Kajang (2nd Central)")

const MEAL: PlanRecord = {
  id: "p-meal",
  planCode: "MEAL",
  planName: "Meal",
  licensePlan: "MEAL",
  priceAnnuallyMinor: 120000,
  priceBiAnnuallyMinor: 66000,
  isActive: true,
}
const SECOND_CENTRAL: PlanRecord = {
  id: "p-2nd",
  planCode: "2ND-CENTRAL",
  planName: "2nd Central",
  licensePlan: "2ND CENTRAL",
  priceAnnuallyMinor: 60000,
  priceBiAnnuallyMinor: null,
  isActive: true,
}
const PLANS = new Map([
  [MEAL.id, MEAL],
  [SECOND_CENTRAL.id, SECOND_CENTRAL],
])

/** Outlet-scope assignments, as the renewal book import makes them for two outlets at different prices. */
function assignmentFor(outletId: string, planId: string, term: BillingTerm = "annually"): AssignmentRecord {
  return {
    id: `a-${outletId}`,
    planId,
    scope: "outlet",
    franchiseId: FRANCHISE,
    outletId,
    overridePriceAnnuallyMinor: null,
    overridePriceBiAnnuallyMinor: null,
    overrideReason: "Imported from renewal book 2026-12-15",
    defaultBillingPlan: term,
    approvalStatus: "not_required",
    isActive: true,
  }
}
const ASSIGNMENTS = [assignmentFor(MAIN.outletId, MEAL.id), assignmentFor(SECOND.outletId, SECOND_CENTRAL.id)]

function priced(subscription: DueSubscription, term: BillingTerm = "annually"): PricedLine {
  const result = priceOutletForTerm({ subscription, assignments: ASSIGNMENTS, plans: PLANS, term, thresholdPercent: 15 })
  assert.ok(result.ok, `outlet ${subscription.outletId} prices on ${term}`)
  return result.line
}

/** The document a draft becomes, as the proforma page and PDF read it. */
function documentFor(draft: InvoiceDraft, members: readonly DueSubscription[]): DocumentSource {
  return {
    kind: "proforma",
    invoiceNumber: "PI-2027/03-001",
    issueDate: "2027-03-01",
    dueDate: draft.dueDate,
    paidAt: null,
    paidVia: null,
    paymentReference: null,
    companyName: "Contoh Makan Sdn Bhd",
    franchiseName: "Contoh Makan",
    franchiseId: draft.franchiseId,
    paymentEmail: null,
    isGrouped: draft.isGrouped,
    outletCount: draft.lines.length,
    term: draft.billingPlan,
    periodEnd: draft.periodEnd,
    currencyCode: "MYR",
    lines: draft.lines.map((line) => ({
      outletId: line.outletId,
      outletName: members.find((member) => member.outletId === line.outletId)?.outletName ?? null,
      licensePlan: line.licensePlan,
      previousValidUntil: line.previousValidUntilDate,
      newValidUntil: null,
      catalogMinor: line.catalogAmountMinor,
      adjustmentMinor: line.adjustmentAmountMinor,
      amountMinor: line.effectiveAmountMinor,
    })),
    totals: { subtotalMinor: draft.totals.subtotalMinor, taxRatePercent: 0, taxMinor: 0, totalMinor: draft.totals.totalMinor },
  }
}

/** What the nightly cycle would raise for these outlets: one draft per group part. */
function cycleDrafts(subscriptions: DueSubscription[], groupingOn: boolean, lines: PricedLine[]): InvoiceDraft[] {
  const byOutlet = new Map(lines.map((line) => [line.outletId, line]))
  const drafts: InvoiceDraft[] = []
  for (const group of groupDueSubscriptions(subscriptions, groupingOn ? new Set([FRANCHISE]) : new Set())) {
    const groupLines = group.members.map((member) => byOutlet.get(member.outletId)).filter((line): line is PricedLine => Boolean(line))
    for (const part of splitGroupByTerm(group, groupLines)) {
      drafts.push(buildInvoiceDraft({ group: part.group, lines: part.lines, billingPlan: part.lines[0].billingPlan, taxRatePercent: 0 }))
    }
  }
  return drafts
}

test("nightly cycle, grouped invoicing on, same expiry and term: one proforma with two lines", () => {
  const drafts = cycleDrafts([MAIN, SECOND], true, [priced(MAIN), priced(SECOND)])
  assert.equal(drafts.length, 1)
  const [draft] = drafts
  assert.equal(draft.isGrouped, true)
  assert.deepEqual(
    draft.lines.map((line) => [line.outletId, line.licensePlan, line.effectiveAmountMinor]),
    [
      ["501", "MEAL", 120000],
      ["502", "2ND CENTRAL", 60000],
    ]
  )
  assert.equal(draft.totals.totalMinor, 180000)

  const content = buildDocumentContent(documentFor(draft, [MAIN, SECOND]))
  // The licences differ, so the heading names none of them.
  assert.equal(content.docTitle, "(RN) CONTOH MAKAN @ 2 OUTLETS - SLURP! LICENSE RENEWAL (YEARLY)")
  assert.deepEqual(
    content.lines.map((line) => line.description),
    ["(RN) SLURP! MEAL LICENSE RENEWAL (YEARLY)", "(RN) SLURP! 2ND CENTRAL LICENSE RENEWAL (YEARLY)"]
  )
  assert.deepEqual(
    content.lines.map((line) => line.amount),
    ["RM 1,200.00", "RM 600.00"]
  )
  assert.equal(content.total, "RM 1,800.00")
})

test("nightly cycle, grouped invoicing off (the default): one proforma per outlet", () => {
  const drafts = cycleDrafts([MAIN, SECOND], false, [priced(MAIN), priced(SECOND)])
  assert.equal(drafts.length, 2)
  assert.deepEqual(
    drafts.map((draft) => buildDocumentContent(documentFor(draft, [MAIN, SECOND])).docTitle),
    [
      "(RN) CONTOH MAKAN @ CONTOH MAKAN, KAJANG - SLURP! MEAL LICENSE RENEWAL (YEARLY)",
      "(RN) CONTOH MAKAN @ CONTOH MAKAN, KAJANG (2ND CENTRAL) - SLURP! 2ND CENTRAL LICENSE RENEWAL (YEARLY)",
    ]
  )
})

test("nightly cycle, grouped invoicing on: a different expiry, a different term or an excluded outlet splits them", () => {
  // Expiry dates differ by a day: two groups.
  const later = { ...SECOND, validUntilDate: "2027-04-01" }
  assert.equal(cycleDrafts([MAIN, later], true, [priced(MAIN), { ...priced(SECOND), previousValidUntilDate: "2027-04-01" }]).length, 2)

  // The main licence renews for six months, the 2nd Central (yearly only) for a year: one document per term.
  const sixMonthMain = priced(MAIN, "bi_annually")
  const byTerm = cycleDrafts([MAIN, SECOND], true, [sixMonthMain, priced(SECOND)])
  assert.deepEqual(
    byTerm.map((draft) => [draft.billingPlan, draft.lines.map((line) => line.outletId)]),
    [
      ["bi_annually", ["501"]],
      ["annually", ["502"]],
    ]
  )

  // A 2nd Central on billing hold, or billed by a reseller, is left off the group.
  for (const excluded of [{ ...SECOND, billingHold: true }, { ...SECOND, billedBy: "reseller" as const }]) {
    const groups = groupDueSubscriptions([MAIN, excluded], new Set([FRANCHISE]))
    assert.equal(groups.length, 1)
    assert.deepEqual(groups[0].members.map((member) => member.outletId), ["501"])
  }
})

test("manual renewal: both outlets chosen together make one document, whatever the grouping switch", () => {
  const selection = checkSelection([MAIN, SECOND], ["501", "502"])
  assert.deepEqual(selection, { ok: true, validUntilDate: EXPIRY })
  for (const groupingEnabled of [false, true]) {
    assert.equal(
      manualGroupKey({ franchiseId: FRANCHISE, validUntilDate: EXPIRY, outletIds: ["501", "502"], term: "annually", groupingEnabled }),
      `${FRANCHISE}|${EXPIRY}|annually`
    )
  }
  const lines = [priced(MAIN), priced(SECOND)]
  const draft = buildInvoiceDraft({
    group: { groupKey: `${FRANCHISE}|${EXPIRY}|annually`, franchiseId: FRANCHISE, validUntilDate: EXPIRY, isGrouped: true, members: [MAIN, SECOND], excluded: [] },
    lines,
    billingPlan: "annually",
    taxRatePercent: 0,
  })
  const content = buildDocumentContent(documentFor(draft, [MAIN, SECOND]))
  assert.equal(content.lines.length, 2)
  assert.equal(content.docTitle, "(RN) CONTOH MAKAN @ 2 OUTLETS - SLURP! LICENSE RENEWAL (YEARLY)")

  // Different expiry dates are refused; a 6-month document cannot carry the yearly-only 2nd Central.
  assert.equal(checkSelection([MAIN, { ...SECOND, validUntilDate: "2027-04-01" }], ["501", "502"]).ok, false)
  const sixMonths = priceOutletForTerm({ subscription: SECOND, assignments: ASSIGNMENTS, plans: PLANS, term: "bi_annually", thresholdPercent: 15 })
  assert.deepEqual(sixMonths, { ok: false, reason: "2nd Central has no 6-month price." })
})

test("the renewal book import switches grouped invoicing on for the franchise, so its next proforma has both lines", () => {
  const bookRow = (oid: string, licence: string, priceMinor: number, rowNumber: number): ParsedBookRow => ({
    rowNumber,
    fid: FRANCHISE,
    oid,
    companyName: "Contoh Makan Sdn Bhd",
    franchiseName: "Contoh Makan",
    outletName: null,
    expiryDate: EXPIRY,
    term: "annually",
    licence,
    priceMinor,
    flags: { reseller: null, activity: { kind: "none" }, hold: { kind: "none" }, saysActive: true },
    unknownStatus: null,
    people: [],
    billing: { legalName: null, registrationNo: null, regNoType: null, oldRegistrationNo: null, tin: null, sstNo: null, street: null, postcode: null, state: null },
    shipToAddress: null,
    errors: [],
    warnings: [],
  })
  const snapshot = (subscription: DueSubscription) => ({
    id: subscription.outletSubscriptionId,
    franchiseId: FRANCHISE,
    outletId: subscription.outletId,
    outletName: subscription.outletName,
    validUntilDate: EXPIRY,
    billedBy: "slurp" as const,
    resellerName: null,
    billingHold: false,
    holdReason: null,
    isActive: true,
    activitySetBy: null,
    shipToAddress: null,
  })
  const plan = planBookImport(
    [bookRow("501", "MEAL", 120000, 2), bookRow("502", "2ND CENTRAL", 60000, 3)],
    {
      subscriptions: [snapshot(MAIN), snapshot(SECOND)],
      assignments: [],
      plans: [MEAL, SECOND_CENTRAL].map((entry) => ({
        id: entry.id,
        code: entry.planCode,
        name: entry.planName,
        licensePlan: entry.licensePlan,
        priceAnnuallyMinor: entry.priceAnnuallyMinor,
        priceBiAnnuallyMinor: entry.priceBiAnnuallyMinor,
      })),
      contacts: [],
      picHolders: [],
      profiles: [],
      franchiseAliases: new Map(),
      ambiguousFids: new Map(),
      groupInvoice: new Map(),
    },
    { thresholdPercent: 15, importDate: "2026-12-15" }
  )
  const groupingOn = plan.franchises[0].ops.some((op) => op.kind === "enable_group_invoice")
  assert.equal(groupingOn, true)
  // Each outlet priced at its own licence, as the import assigns them.
  assert.deepEqual(
    plan.franchises[0].ops.flatMap((op) => (op.kind === "create_assignment" ? [[op.outletId, op.planId]] : [])),
    [
      ["501", MEAL.id],
      ["502", SECOND_CENTRAL.id],
    ]
  )
  // With grouping on, the nightly cycle raises one proforma with two lines.
  const drafts = cycleDrafts([MAIN, SECOND], groupingOn, [priced(MAIN), priced(SECOND)])
  assert.equal(drafts.length, 1)
  assert.deepEqual(
    buildDocumentContent(documentFor(drafts[0], [MAIN, SECOND])).lines.map((line) => line.description),
    ["(RN) SLURP! MEAL LICENSE RENEWAL (YEARLY)", "(RN) SLURP! 2ND CENTRAL LICENSE RENEWAL (YEARLY)"]
  )
})
