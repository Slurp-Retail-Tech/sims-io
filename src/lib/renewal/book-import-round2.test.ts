/**
 * Fix round 2 for 4.50.1 (bounded review): each test reproduces a remaining
 * finding against the 4.50.1 code and pins the fix.
 *
 * Every company, outlet, price and id below is invented.
 */

import assert from "node:assert/strict"
import test from "node:test"

import type { PoolConnection } from "mysql2/promise"

import { checkCatalogUnchanged, executeOps } from "./book-import.ts"
import type { ExecutionContext } from "./book-import.ts"
import type { BookFlags, ParsedBookRow } from "./book-import-parse.ts"
import { applyExecutionSkips, buildImportSummary, planBookImport, plansUsedBy, summarizeOutcomes } from "./book-import-plan.ts"
import type {
  AssignmentSnapshot,
  BookImportOptions,
  BookImportState,
  FranchisePlan,
  PlanSnapshot,
  PlannedOp,
  SubscriptionSnapshot,
} from "./book-import-plan.ts"

const ESSENTIAL: PlanSnapshot = { id: "11", code: "ESSENTIAL", name: "Essential", licensePlan: "ESSENTIAL", priceAnnuallyMinor: 120000, priceBiAnnuallyMinor: null }
const OPTIONS: BookImportOptions = { thresholdPercent: 15, importDate: "2026-12-15" }
const ACTIVE: BookFlags = { reseller: null, activity: { kind: "none" }, hold: { kind: "none" }, saysActive: true }

let rowNumber = 1
function row(overrides: Partial<ParsedBookRow> & { fid: string; oid: string }): ParsedBookRow {
  rowNumber += 1
  return {
    rowNumber,
    companyName: null,
    franchiseName: null,
    outletName: null,
    expiryDate: null,
    term: "annually",
    licence: "ESSENTIAL",
    priceMinor: 100000,
    flags: ACTIVE,
    unknownStatus: null,
    people: [],
    billing: { legalName: null, registrationNo: null, regNoType: null, oldRegistrationNo: null, tin: null, sstNo: null, street: null, postcode: null, state: null },
    shipToAddress: null,
    errors: [],
    warnings: [],
    ...overrides,
  }
}

function subscription(outletId: string, overrides: Partial<SubscriptionSnapshot> = {}): SubscriptionSnapshot {
  return {
    id: `s-${outletId}`,
    franchiseId: "9001",
    outletId,
    outletName: `Outlet ${outletId}`,
    validUntilDate: "2027-06-30",
    billedBy: "slurp",
    resellerName: null,
    billingHold: false,
    holdReason: null,
    isActive: true,
    activitySetBy: null,
    shipToAddress: null,
    ...overrides,
  }
}

function assignment(overrides: Partial<AssignmentSnapshot> & { id: string }): AssignmentSnapshot {
  return {
    planId: "11",
    scope: "franchise",
    franchiseId: "9001",
    outletId: null,
    term: "annually",
    overrideAnnuallyMinor: null,
    overrideBiAnnuallyMinor: null,
    approvalStatus: "not_required",
    overrideReason: null,
    importRunId: null,
    planName: "Essential",
    catalogAnnuallyMinor: 120000,
    catalogBiAnnuallyMinor: null,
    ...overrides,
  }
}

function state(overrides: Partial<BookImportState> = {}): BookImportState {
  return {
    subscriptions: [subscription("1")],
    assignments: [],
    plans: [ESSENTIAL],
    contacts: [],
    picHolders: [],
    profiles: [],
    franchiseAliases: new Map(),
    ambiguousFids: new Map(),
    groupInvoice: new Map(),
    ...overrides,
  }
}

const pricingOps = (plan: ReturnType<typeof planBookImport>) =>
  plan.franchises.flatMap((franchise) => franchise.ops).filter((op) => op.kind.endsWith("assignment"))

// --- Item 1: never end a price that invoices for one that does not ----------

const OWN_APPROVED = assignment({ id: "501", scope: "outlet", outletId: "1", overrideAnnuallyMinor: 100000, approvalStatus: "approved", importRunId: "40" })

test("item 1: an approved outlet price is kept when the franchise price it would fall back to is pending or rejected", () => {
  for (const status of ["pending", "rejected"] as const) {
    const franchise = assignment({ id: "601", overrideAnnuallyMinor: 100000, approvalStatus: status, importRunId: null })
    const plan = planBookImport([row({ fid: "9001", oid: "1" })], state({ assignments: [OWN_APPROVED, franchise] }), OPTIONS)
    assert.equal(
      pricingOps(plan).some((op) => op.kind === "deactivate_assignment"),
      false,
      `${status}: ending it would leave the outlet uninvoiceable`
    )
    const expected = status === "pending" ? /franchise price is waiting for approval in SIMS, so this outlet's own price .* was kept/ : /franchise price is rejected in SIMS, so this outlet's own price .* was kept/
    assert.match(plan.rows[0].warnings.join(" "), expected, status)
    assert.ok(
      buildImportSummary(plan.rows).find((group) => group.key === "info")?.items.some((item) => item.code === "sims_kept"),
      status
    )
  }
})

test("item 1: with an invoiceable franchise price, the import's own outlet price is still ended", () => {
  const franchise = assignment({ id: "602", overrideAnnuallyMinor: 100000, approvalStatus: "approved", importRunId: null })
  const plan = planBookImport([row({ fid: "9001", oid: "1" })], state({ assignments: [OWN_APPROVED, franchise] }), OPTIONS)
  const ended = pricingOps(plan).find((op) => op.kind === "deactivate_assignment")
  assert.deepEqual(ended?.kind === "deactivate_assignment" && ended.fallback, { assignmentId: "602", approvalStatus: "approved" })
})

test("item 1: a rejected imported outlet price at another price is reported as still deciding, and the book price is not claimed", () => {
  const rejected = assignment({ id: "503", scope: "outlet", outletId: "1", overrideAnnuallyMinor: 90000, approvalStatus: "rejected", importRunId: "40" })
  const plan = planBookImport([row({ fid: "9001", oid: "1" })], state({ assignments: [rejected] }), OPTIONS)
  assert.match(plan.rows[0].warnings.join(" "), /was rejected in SIMS and still decides its invoice, so the book's RM 1,000\.00 does not apply/)
  const summary = buildImportSummary(plan.rows)
  const claimed = summary.flatMap((group) => group.items).filter((item) => item.code === "change_price" || item.code === "agreed_price")
  assert.deepEqual(claimed, [], "no Will change or agreed price for a row whose rejected price still applies")
  assert.ok(summary.find((group) => group.key === "info")?.items.some((item) => item.label === "SIMS kept over the book: price rejected in SIMS"))
})

test("round 3: with every outlet keeping its own rejected price, no franchise price is written, approved or counted", () => {
  const rejected = assignment({ id: "505", scope: "outlet", outletId: "1", overrideAnnuallyMinor: 90000, approvalStatus: "rejected", importRunId: "40" })
  const plan = planBookImport([row({ fid: "9001", oid: "1" })], state({ assignments: [rejected] }), OPTIONS)
  assert.deepEqual(pricingOps(plan), [], "no franchise create_assignment for nobody")
  assert.deepEqual(plan.approvals, [], "nothing for the approve-key check")
  assert.equal(plan.counts.assignmentsCreated, 0)
  assert.equal(plan.counts.assignmentsApproved, 0)
  assert.equal(plan.rows[0].status, "unchanged")
})

test("round 3: a franchise price one outlet relies on carries exactly that row, in its op and its approval", () => {
  const rejected = assignment({ id: "506", scope: "outlet", outletId: "1", overrideAnnuallyMinor: 90000, approvalStatus: "rejected", importRunId: "40" })
  const keeps = row({ fid: "9001", oid: "1" })
  const relies = row({ fid: "9001", oid: "2" })
  const plan = planBookImport([keeps, relies], state({ subscriptions: [subscription("1"), subscription("2")], assignments: [rejected] }), OPTIONS)
  const ops = pricingOps(plan)
  assert.equal(ops.length, 1)
  const [created] = ops
  assert.deepEqual(
    created.kind === "create_assignment" && [created.scope, created.overrideAnnuallyMinor, created.approve, created.rows],
    ["franchise", 100000, true, [relies.rowNumber]]
  )
  assert.equal(plan.approvals.length, 1)
  assert.deepEqual(
    [plan.approvals[0].outletId, plan.approvals[0].agreedMinor, plan.approvals[0].rows],
    [null, 100000, [relies.rowNumber]]
  )
  assert.equal(plan.counts.assignmentsCreated, 1)
  assert.equal(plan.counts.assignmentsApproved, 1)
  assert.deepEqual(
    plan.rows.map((outcome) => outcome.status),
    ["unchanged", "create"]
  )
  assert.match(plan.rows[0].warnings.join(" "), /rejected in SIMS and still decides its invoice/)
})

// --- Item 2: the replacement's catalog price is locked --------------------------

test("item 2: ending an outlet price locks and checks the franchise plan it falls back to", async () => {
  const franchise = assignment({ id: "603", approvalStatus: "not_required" })
  const own = assignment({ id: "504", scope: "outlet", outletId: "1", overrideAnnuallyMinor: 100000, approvalStatus: "approved", importRunId: "40" })
  const fresh = state({ assignments: [franchise, own] })
  const plan = planBookImport([row({ fid: "9001", oid: "1", priceMinor: 120000 })], fresh, OPTIONS)
  const ops = plan.franchises[0].ops.filter((op) => op.kind.endsWith("assignment"))
  assert.deepEqual(
    ops.map((op) => op.kind),
    ["deactivate_assignment"]
  )
  assert.deepEqual(
    plansUsedBy(ops, fresh.assignments, fresh.plans),
    [{ id: "11", name: "Essential", priceAnnuallyMinor: 120000, priceBiAnnuallyMinor: null, mustBeActive: false }]
  )

  const at = (price: string) =>
    fakeConnection([
      [/FROM subscription_plans\s+WHERE id IN/, [{ id: 11, price_annually: price, price_bi_annually: null, is_active: 0, deleted_at: null }]],
      [/FROM renewal_settings WHERE id = 1 FOR UPDATE/, [{ override_variance_threshold_pct: "15.00" }]],
    ])
  const prepared = { state: fresh, options: OPTIONS }
  const unchanged = at("1200.00")
  await checkCatalogUnchanged(unchanged.connection, ops, fresh, prepared)
  assert.ok(unchanged.calls.some((call) => /FROM subscription_plans[\s\S]*FOR UPDATE/.test(call.sql)), "the fallback plan is locked")
  await assert.rejects(checkCatalogUnchanged(at("1500.00").connection, ops, fresh, prepared), /catalog price of Essential changed/)
})

test("item 2: the executor ends an outlet price only while the franchise fallback still holds as planned", async () => {
  const end = op<"deactivate_assignment">({
    kind: "deactivate_assignment",
    assignmentId: "504",
    fallback: { assignmentId: "603", approvalStatus: "not_required" },
    rows: [2],
    effect: "update",
    summary: "End.",
  })
  const rejectedSince = fakeConnection([[/SELECT approval_status FROM subscription_plan_assignments/, [{ approval_status: "rejected" }]]])
  await assert.rejects(executeOps(rejectedSince.connection, "9001", [end], CONTEXT), /franchise price changed while the import ran/)
  assert.equal(rejectedSince.calls.some((call) => /SET is_active = 0/.test(call.sql)), false)
  const gone = fakeConnection([])
  await assert.rejects(executeOps(gone.connection, "9001", [end], CONTEXT), /franchise price changed/)
  const holds = fakeConnection([[/SELECT approval_status FROM subscription_plan_assignments/, [{ approval_status: "not_required" }]]])
  await executeOps(holds.connection, "9001", [end], CONTEXT)
  assert.ok(holds.calls.some((call) => /SET is_active = 0/.test(call.sql)))
})

// --- Item 3: grouping only for a 2nd Central that is still billed --------------

test("item 3: grouping is not switched on when the 2nd Central stopped being billed after the plan", async () => {
  const groupOp = op<"enable_group_invoice">({ kind: "enable_group_invoice", outletIds: ["502"], rows: [3], effect: "update", summary: "Grouped invoicing switched on." })
  for (const outlet of [
    { outlet_id: "502", is_active: 1, billing_hold: 1, billed_by: "slurp" },
    { outlet_id: "502", is_active: 0, billing_hold: 0, billed_by: "slurp" },
    { outlet_id: "502", is_active: 1, billing_hold: 0, billed_by: "reseller" },
  ]) {
    const { connection, calls } = fakeConnection([
      [/SELECT group_invoice_enabled FROM renewal_franchise_settings/, [{ group_invoice_enabled: 0 }]],
      [/FROM outlet_subscriptions\s+WHERE franchise_id = \? AND outlet_id IN/, [outlet]],
    ])
    const skips = await executeOps(connection, "9100", [groupOp], CONTEXT)
    assert.equal(calls.some((call) => /SET group_invoice_enabled = 1/.test(call.sql)), false, JSON.stringify(outlet))
    assert.deepEqual(skips, [{ opIndex: 0, rows: [3], skipped: ["grouped invoicing (the 2nd Central is no longer billed)"] }])
    const locked = calls.find((call) => /FROM outlet_subscriptions\s+WHERE franchise_id = \? AND outlet_id IN/.test(call.sql))
    assert.match(locked?.sql ?? "", /FOR UPDATE/)
  }
})

// --- Item 4: reporting ---------------------------------------------------------------

test("item 4: a switch-off staff overrode is not listed as made when the ship-to write for the outlet goes ahead", () => {
  const update = op<"update_subscription">({
    kind: "update_subscription",
    subscriptionId: "s-1",
    outletId: "1",
    changes: { isActive: false, offReason: "Status CLOSED", shipToAddress: "LOT 5" },
    expected: { isActive: true, activitySetBy: "pos", billingHold: false, billedBy: "slurp", shipToAddress: null },
    rows: [7],
    effect: "update",
    summary: "Outlet: switched off for renewals (Status CLOSED), ship-to address.",
  })
  const plan: FranchisePlan = {
    franchiseKey: "9001",
    ops: [update],
    warnings: new Map(),
    errors: new Map(),
    notes: new Map(),
    expiryMismatches: new Set(),
    priceConflicts: new Set(),
    approvals: [],
  }
  const applied = applyExecutionSkips(plan, [{ opIndex: 0, rows: [7], skipped: ["switch off"] }])
  const [kept] = applied.ops
  assert.deepEqual(kept.kind === "update_subscription" && kept.changes, { shipToAddress: "LOT 5" })
  assert.equal(kept.summary, "Outlet: ship-to address. Changed in SIMS during the import, so left as is: switch off.")

  const outcome = summarizeOutcomes([row({ fid: "9001", oid: "1", rowNumber: 7 } as Partial<ParsedBookRow> & { fid: string; oid: string })], new Map(), [applied])
  const codes = (outcome.rows[0].notes ?? []).map((entry) => entry.code)
  assert.equal(codes.includes("change_outlet_off"), false)
  assert.ok(codes.includes("change_ship_to"))
})

test("item 4: a rolled-back row is neither counted nor listed as an expiry difference", () => {
  const rows = [row({ fid: "9001", oid: "1", expiryDate: "2027-01-31" })]
  const plan = planBookImport(rows, state(), OPTIONS)
  assert.equal(plan.counts.expiryMismatches, 1, "a dry run lists it")
  const failed = summarizeOutcomes(rows, new Map(), plan.franchises, new Map([["9001", "rolled back"]]))
  assert.equal(failed.counts.expiryMismatches, 0)
  assert.equal(failed.rows[0].expiryMismatch, false)
  assert.equal(
    buildImportSummary(failed.rows).some((group) => group.items.some((item) => item.code === "expiry_differs")),
    false
  )
})

// --- Fake connection ---------------------------------------------------------------

type Call = { sql: string; values: unknown[] }
type Reply = unknown[] | { affectedRows?: number; insertId?: number }

function fakeConnection(replies: Array<[RegExp, Reply]>): { connection: PoolConnection; calls: Call[] } {
  const calls: Call[] = []
  const connection = {
    async query(sql: string, values: unknown[] = []): Promise<[Reply, unknown[]]> {
      calls.push({ sql, values })
      const hit = replies.find(([pattern]) => pattern.test(sql))
      if (hit) return [hit[1], []]
      return [/^\s*SELECT/i.test(sql) ? [] : { affectedRows: 1, insertId: 900 }, []]
    },
  }
  return { connection: connection as unknown as PoolConnection, calls }
}

const CONTEXT: ExecutionContext = { userId: "5", thresholdPercent: 15, canApprovePrices: true, runId: "77" }

function op<K extends PlannedOp["kind"]>(fields: Extract<PlannedOp, { kind: K }>): PlannedOp {
  return fields
}
