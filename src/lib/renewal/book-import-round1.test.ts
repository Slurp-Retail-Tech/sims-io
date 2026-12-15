/**
 * Fix round 1 for 4.50.0 (independent review): each test reproduces a
 * finding against the pre-fix code and pins the fix.
 *
 * Every company, outlet, price and id below is invented.
 */

import assert from "node:assert/strict"
import test from "node:test"

import type { PoolConnection } from "mysql2/promise"

import { checkCatalogUnchanged, commitRunRecord, executeOps } from "./book-import.ts"
import type { ExecutionContext } from "./book-import.ts"
import type { BookFlags, BookPerson, ParsedBookRow } from "./book-import-parse.ts"
import {
  IMPORT_REASON_PREFIX,
  applyExecutionSkips,
  buildImportSummary,
  catalogDrift,
  groupInvoiceSnapshot,
  planBookImport,
  plansUsedBy,
  resolveLicencePlan,
} from "./book-import-plan.ts"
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
const MEAL: PlanSnapshot = { id: "12", code: "MEAL", name: "Meal", licensePlan: "MEAL", priceAnnuallyMinor: 120000, priceBiAnnuallyMinor: null }
const SECOND: PlanSnapshot = { id: "13", code: "2ND-CENTRAL", name: "2nd Central", licensePlan: "2ND CENTRAL", priceAnnuallyMinor: 60000, priceBiAnnuallyMinor: null }
const OPTIONS: BookImportOptions = { thresholdPercent: 15, importDate: "2026-12-15" }
const ACTIVE: BookFlags = { reseller: null, activity: { kind: "none" }, hold: { kind: "none" }, saysActive: true }

let rowNumber = 1
function row(overrides: Partial<ParsedBookRow> & { fid: string; oid: string }): ParsedBookRow {
  rowNumber += 1
  const person: BookPerson = { slot: 1, name: "Aina Contoh", email: `owner${overrides.fid}@contoh.test`, mobiles: [] }
  return {
    rowNumber,
    companyName: "CONTOH KOPI SDN BHD",
    franchiseName: "Kopi Contoh",
    outletName: `Outlet ${overrides.oid}`,
    expiryDate: "2027-06-30",
    term: "annually",
    licence: "ESSENTIAL",
    priceMinor: 120000,
    flags: ACTIVE,
    unknownStatus: null,
    people: [person],
    billing: {
      legalName: "CONTOH KOPI SDN BHD",
      registrationNo: null,
      regNoType: null,
      oldRegistrationNo: null,
      tin: null,
      sstNo: null,
      street: null,
      postcode: null,
      state: null,
    },
    shipToAddress: null,
    errors: [],
    warnings: [],
    ...overrides,
  }
}

function subscription(franchiseId: string, outletId: string, overrides: Partial<SubscriptionSnapshot> = {}): SubscriptionSnapshot {
  return {
    id: `s${franchiseId}-${outletId}`,
    franchiseId,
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

/** An assignment; `importRunId: null` is one a person made. */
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
    subscriptions: [],
    assignments: [],
    plans: [ESSENTIAL, MEAL, SECOND],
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

// --- Finding 1: approval at the scope that wins at invoicing ----------------

test("finding 1: an imported pending outlet price under a new franchise price is ended, not left pending", () => {
  const ownPending = assignment({
    id: "501",
    scope: "outlet",
    outletId: "1",
    overrideAnnuallyMinor: 100000,
    approvalStatus: "pending",
    importRunId: "40",
  })
  const plan = planBookImport(
    [row({ fid: "9001", oid: "1", priceMinor: 100000 })],
    state({ subscriptions: [subscription("9001", "1")], assignments: [ownPending] }),
    OPTIONS
  )
  const ops = pricingOps(plan)
  assert.deepEqual(
    ops.map((op) => [op.kind, op.kind === "deactivate_assignment" ? op.assignmentId : op.kind === "create_assignment" ? op.scope : null]),
    [
      ["create_assignment", "franchise"],
      ["deactivate_assignment", "501"],
    ],
    "the outlet's own pending price would otherwise win at invoicing and block it"
  )
})

test("finding 1: a rejected outlet price, or a person's pending one, is kept and reported, never overridden quietly", () => {
  for (const own of [
    assignment({ id: "502", scope: "outlet", outletId: "1", overrideAnnuallyMinor: 100000, approvalStatus: "rejected", importRunId: "40" }),
    assignment({ id: "503", scope: "outlet", outletId: "1", overrideAnnuallyMinor: 100000, approvalStatus: "pending", importRunId: null }),
  ]) {
    const plan = planBookImport(
      [row({ fid: "9001", oid: "1", priceMinor: 100000 })],
      state({ subscriptions: [subscription("9001", "1")], assignments: [own] }),
      OPTIONS
    )
    assert.equal(pricingOps(plan).some((op) => op.kind === "deactivate_assignment" || op.kind === "approve_assignment"), false, own.id)
    assert.match(plan.rows[0].warnings.join(" "), own.approvalStatus === "rejected" ? /was rejected in SIMS/ : /was set in SIMS and needs approval/)
    const info = buildImportSummary(plan.rows).find((group) => group.key === "info")
    assert.ok(info?.items.some((item) => item.code === "sims_kept"), own.id)
  }
})

test("finding 1, reverse: a pending franchise price that also prices an outlet outside the book is not approved", () => {
  const franchisePending = assignment({ id: "601", overrideAnnuallyMinor: 100000, approvalStatus: "pending", importRunId: "40" })
  const plan = planBookImport(
    [row({ fid: "9001", oid: "A", priceMinor: 100000 })],
    state({ subscriptions: [subscription("9001", "A"), subscription("9001", "B")], assignments: [franchisePending] }),
    OPTIONS
  )
  const ops = pricingOps(plan)
  assert.equal(ops.some((op) => op.kind === "approve_assignment"), false)
  const created = ops.find((op) => op.kind === "create_assignment")
  assert.equal(created?.kind === "create_assignment" && created.scope, "outlet", "outlet A gets its own price")
  assert.match(plan.rows[0].warnings.join(" "), /also prices outlet B/)

  // The same pending price with every outlet it prices in the book at that price is approved.
  const covered = planBookImport(
    [row({ fid: "9001", oid: "A", priceMinor: 100000 }), row({ fid: "9001", oid: "B", priceMinor: 100000 })],
    state({ subscriptions: [subscription("9001", "A"), subscription("9001", "B")], assignments: [franchisePending] }),
    OPTIONS
  )
  assert.deepEqual(
    pricingOps(covered).map((op) => op.kind),
    ["approve_assignment"]
  )
})

// --- Finding 2: re-evaluation on re-import -----------------------------------

test("finding 2: an imported price the catalog has since moved over the threshold needs the key, and committing approves it", () => {
  // Imported at RM 1,000 against RM 1,100 (9.1%, no approval needed); the catalog is now RM 1,200 (16.7%).
  const imported = assignment({ id: "701", overrideAnnuallyMinor: 100000, approvalStatus: "not_required", importRunId: "40" })
  const rows = [row({ fid: "9001", oid: "1", priceMinor: 100000 })]
  const plan = planBookImport(rows, state({ subscriptions: [subscription("9001", "1")], assignments: [imported] }), OPTIONS)
  assert.equal(plan.approvals.length, 1, "the commit gate counts it: the key is required")
  const [op] = pricingOps(plan)
  assert.deepEqual(op.kind === "approve_assignment" && [op.assignmentId, op.fromStatus, op.needsKey], ["701", "not_required", true])

  // After that commit it is approved: the same book again writes nothing and needs no key.
  const again = planBookImport(rows, state({ subscriptions: [subscription("9001", "1")], assignments: [{ ...imported, approvalStatus: "approved" }] }), OPTIONS)
  assert.equal(again.approvals.length, 0)
  assert.deepEqual(pricingOps(again), [])
})

test("finding 2: a threshold raised since leaves an imported pending price within it; it is approved without the key", () => {
  const imported = assignment({ id: "702", overrideAnnuallyMinor: 100000, approvalStatus: "pending", importRunId: "40" })
  const plan = planBookImport(
    [row({ fid: "9001", oid: "1", priceMinor: 100000 })],
    state({ subscriptions: [subscription("9001", "1")], assignments: [imported] }),
    { ...OPTIONS, thresholdPercent: 25 }
  )
  assert.equal(plan.approvals.length, 0)
  const [op] = pricingOps(plan)
  assert.deepEqual(op.kind === "approve_assignment" && [op.fromStatus, op.needsKey], ["pending", false])
})

// --- Finding 3: provenance, not reason text ---------------------------------

test("finding 3: an assignment a person made is never the import's, whatever its reason says", () => {
  const lookalike = `${IMPORT_REASON_PREFIX} 2026-12-01`
  const differing = assignment({ id: "801", overrideAnnuallyMinor: 150000, overrideReason: lookalike, importRunId: null })
  const plan = planBookImport(
    [row({ fid: "9001", oid: "1", priceMinor: 100000 })],
    state({ subscriptions: [subscription("9001", "1")], assignments: [differing] }),
    OPTIONS
  )
  assert.deepEqual(pricingOps(plan), [], "kept, not superseded")
  assert.equal(plan.counts.priceConflicts, 1)

  const pendingLookalike = assignment({ id: "802", overrideAnnuallyMinor: 100000, approvalStatus: "pending", overrideReason: lookalike, importRunId: null })
  const pending = planBookImport(
    [row({ fid: "9001", oid: "1", priceMinor: 100000 })],
    state({ subscriptions: [subscription("9001", "1")], assignments: [pendingLookalike] }),
    OPTIONS
  )
  assert.deepEqual(pricingOps(pending), [], "not approved in the committer's name")

  // The run id alone makes it the import's: superseded at the book's price.
  const ours = planBookImport(
    [row({ fid: "9001", oid: "1", priceMinor: 100000 })],
    state({ subscriptions: [subscription("9001", "1")], assignments: [{ ...differing, overrideReason: "Agreed by sales", importRunId: "40" }] }),
    OPTIONS
  )
  assert.deepEqual(pricingOps(ours).map((op) => op.kind), ["create_assignment"])
})

// --- Finding 10: Unicode licences --------------------------------------------

test("finding 10: licences differing only in non-Latin letters are different licences", () => {
  const plans: PlanSnapshot[] = [
    { id: "31", code: "PLUS-A", name: "Plus 甲", licensePlan: "PLUS甲", priceAnnuallyMinor: 200000, priceBiAnnuallyMinor: null },
    { id: "32", code: "PLUS-B", name: "Plus 乙", licensePlan: "PLUS乙", priceAnnuallyMinor: 220000, priceBiAnnuallyMinor: null },
  ]
  const resolved = resolveLicencePlan("PLUS甲", "annually", 220000, plans)
  assert.equal(resolved.kind === "plan" && resolved.plan.id, "31", "PLUS甲 at PLUS乙's price is still PLUS甲")
  const snack = resolveLicencePlan("小吃", "annually", 120000, [{ ...ESSENTIAL, id: "33", licensePlan: "小吃" }])
  assert.equal(snack.kind === "plan" && snack.plan.id, "33")
})

// --- Finding 11: independent fix items --------------------------------------

test("finding 11: a row with neither a licence nor a price is listed under both", () => {
  const plan = planBookImport([row({ fid: "9001", oid: "1", licence: null, priceMinor: null })], state({ subscriptions: [subscription("9001", "1")] }), OPTIONS)
  const fix = buildImportSummary(plan.rows).find((group) => group.key === "fix")
  assert.deepEqual(
    fix?.items.map((item) => item.code),
    ["blank_licence", "no_price"]
  )
  const unknown = planBookImport([row({ fid: "9001", oid: "1", licence: "GOLD", priceMinor: null })], state({ subscriptions: [subscription("9001", "1")] }), OPTIONS)
  assert.deepEqual(
    buildImportSummary(unknown.rows).find((group) => group.key === "fix")?.items.map((item) => item.code),
    ["unknown_licence", "no_price"]
  )
})

// --- Item 12: grouped invoicing for a 2nd Central ----------------------------

test("item 12: a franchise with a 2nd Central gets grouped invoicing switched on, once", () => {
  const rows = [row({ fid: "9100", oid: "501", licence: "MEAL" }), row({ fid: "9100", oid: "502", licence: "2nd Central", priceMinor: 60000 })]
  const subs = [subscription("9100", "501"), subscription("9100", "502")]
  const plan = planBookImport(rows, state({ subscriptions: subs }), OPTIONS)
  const grouping = plan.franchises[0].ops.filter((op) => op.kind === "enable_group_invoice")
  assert.equal(grouping.length, 1)
  assert.deepEqual(grouping[0].rows, [rows[1].rowNumber])
  assert.deepEqual(
    buildImportSummary(plan.rows)
      .find((group) => group.key === "change")
      ?.items.find((item) => item.code === "change_grouping")?.label,
    "Grouped invoicing switched on: franchise has a 2nd Central"
  )

  // Already on: nothing. Switched off by a person: kept and reported.
  const on = planBookImport(rows, state({ subscriptions: subs, groupInvoice: new Map([["9100", { enabled: true, switchedOffByStaff: false }]]) }), OPTIONS)
  assert.equal(on.franchises[0].ops.some((op) => op.kind === "enable_group_invoice"), false)
  const staffOff = planBookImport(rows, state({ subscriptions: subs, groupInvoice: new Map([["9100", { enabled: false, switchedOffByStaff: true }]]) }), OPTIONS)
  assert.equal(staffOff.franchises[0].ops.some((op) => op.kind === "enable_group_invoice"), false)
  assert.match(staffOff.rows[1].warnings.join(" "), /staff switched grouped invoicing off/)

  // A 2nd Central that will not be billed (on hold, or switched off by the book) does not switch it on.
  const held = planBookImport(rows, state({ subscriptions: [subs[0], subscription("9100", "502", { billingHold: true })] }), OPTIONS)
  assert.equal(held.franchises[0].ops.some((op) => op.kind === "enable_group_invoice"), false)
  const closed: BookFlags = { reseller: null, activity: { kind: "off", reason: "Status CLOSED" }, hold: { kind: "none" }, saysActive: false }
  const switchedOff = planBookImport([rows[0], { ...rows[1], flags: closed }], state({ subscriptions: subs }), OPTIONS)
  assert.equal(switchedOff.franchises[0].ops.some((op) => op.kind === "enable_group_invoice"), false)
})

test("item 12: off counts as a person's choice only when the audit shows someone switched it off", () => {
  assert.deepEqual(groupInvoiceSnapshot(null, undefined), { enabled: false, switchedOffByStaff: false })
  assert.deepEqual(groupInvoiceSnapshot(false, undefined), { enabled: false, switchedOffByStaff: false }, "a default row nobody switched")
  assert.deepEqual(groupInvoiceSnapshot(false, { groupInvoiceEnabled: false }), { enabled: false, switchedOffByStaff: true })
  assert.deepEqual(groupInvoiceSnapshot(true, { groupInvoiceEnabled: true }), { enabled: true, switchedOffByStaff: false })
})

// --- Executor, against a fake connection --------------------------------------

type Call = { sql: string; values: unknown[] }
type Reply = unknown[] | { affectedRows?: number; insertId?: number }

/** A connection that records each statement and answers from the first matching pattern. */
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

test("finding 3: every assignment the import creates records its run", async () => {
  const { connection, calls } = fakeConnection([[/SELECT price_annually, price_bi_annually FROM subscription_plans/, [{ price_annually: "1200.00", price_bi_annually: null }]]])
  await executeOps(
    connection,
    "9001",
    [
      op<"create_assignment">({
        kind: "create_assignment",
        scope: "franchise",
        outletId: null,
        planId: "11",
        term: "annually",
        overrideAnnuallyMinor: null,
        overrideBiAnnuallyMinor: null,
        overrideReason: `${IMPORT_REASON_PREFIX} 2026-12-15`,
        needsApproval: false,
        approve: false,
        rows: [2],
        effect: "create",
        summary: "Assign.",
      }),
    ],
    CONTEXT
  )
  const insert = calls.find((call) => /INSERT INTO subscription_plan_assignments/.test(call.sql))
  assert.match(insert?.sql ?? "", /import_run_id/)
  assert.ok(insert?.values.includes("77"), "the run id is written")
})

test("finding 7: an approval or an end someone else decided first rolls the franchise back", async () => {
  const approve = op<"approve_assignment">({
    kind: "approve_assignment",
    assignmentId: "701",
    fromStatus: "pending",
    needsKey: true,
    rows: [2],
    effect: "update",
    summary: "Approve.",
  })
  const lost = fakeConnection([[/SET approval_status = 'approved'/, { affectedRows: 0 }]])
  await assert.rejects(executeOps(lost.connection, "9001", [approve], CONTEXT), /approved, rejected or ended by someone else/)

  const ended = fakeConnection([[/SET is_active = 0, effective_to/, { affectedRows: 0 }]])
  await assert.rejects(
    executeOps(ended.connection, "9001", [op<"deactivate_assignment">({ kind: "deactivate_assignment", assignmentId: "702", rows: [2], effect: "update", summary: "End." })], CONTEXT),
    /changed or ended by someone else/
  )

  // The approval is conditional on the status the plan saw and on the import's provenance.
  const won = fakeConnection([])
  await executeOps(won.connection, "9001", [approve], CONTEXT)
  const update = won.calls.find((call) => /SET approval_status = 'approved'/.test(call.sql))
  assert.match(update?.sql ?? "", /approval_status = \? AND import_run_id IS NOT NULL/)
  assert.deepEqual(update?.values, ["5", "701", "pending"])
})

const OFF_OP = op<"update_subscription">({
  kind: "update_subscription",
  subscriptionId: "s1",
  outletId: "1",
  changes: { isActive: false, offReason: "Status TERMINATED" },
  expected: { isActive: true, activitySetBy: "pos", billingHold: false, billedBy: "slurp", shipToAddress: null },
  rows: [4],
  effect: "update",
  summary: "Outlet: switched off for renewals (Status TERMINATED).",
})

const outletRow = (overrides: Record<string, unknown> = {}) => [
  {
    is_active: 1,
    activity_set_by: "pos",
    billing_hold: 0,
    hold_reason: null,
    billed_by: "slurp",
    reseller_name: null,
    ship_to_address: null,
    ...overrides,
  },
]

test("finding 4: an outlet staff pinned on after the plan is left on, and the row says so", async () => {
  const pinned = fakeConnection([[/FROM outlet_subscriptions WHERE id = \?/, outletRow({ activity_set_by: "staff" })]])
  const skips = await executeOps(pinned.connection, "9001", [OFF_OP], CONTEXT)
  assert.equal(pinned.calls.some((call) => /UPDATE outlet_subscriptions/.test(call.sql)), false, "no write")
  assert.deepEqual(skips, [{ opIndex: 0, rows: [4], skipped: ["switch off"] }])

  const plan: FranchisePlan = {
    franchiseKey: "9001",
    ops: [OFF_OP],
    warnings: new Map(),
    errors: new Map(),
    notes: new Map(),
    expiryMismatches: new Set(),
    priceConflicts: new Set(),
    approvals: [],
  }
  const reported = applyExecutionSkips(plan, skips)
  assert.deepEqual(reported.ops, [], "nothing of the op was applied")
  assert.deepEqual(reported.warnings.get(4), ["Changed in SIMS during the import, so left as is: switch off."])

  // A ship-to address staff changed since the plan is kept too.
  const shipTo = op<"update_subscription">({ ...OFF_OP, changes: { shipToAddress: "LOT 9" } } as Extract<PlannedOp, { kind: "update_subscription" }>)
  const edited = fakeConnection([[/FROM outlet_subscriptions WHERE id = \?/, outletRow({ ship_to_address: "LOT 1, typed by staff" })]])
  assert.deepEqual(await executeOps(edited.connection, "9001", [shipTo], CONTEXT), [{ opIndex: 0, rows: [4], skipped: ["ship-to address"] }])
})

test("finding 12: switching an outlet off records the book's reason in the audit event", async () => {
  const { connection, calls } = fakeConnection([[/FROM outlet_subscriptions WHERE id = \?/, outletRow()]])
  assert.deepEqual(await executeOps(connection, "9001", [OFF_OP], CONTEXT), [])
  const event = calls.find((call) => /INSERT INTO renewal_subscription_events/.test(call.sql))
  const payload = JSON.parse(String(event?.values[4])) as { reason?: string; source?: string }
  assert.equal(payload.reason, "Status TERMINATED")
  assert.equal(payload.source, "renewal_book_import")
})

test("item 12: the executor switches grouping on with an audit event, unless a person switched it off meanwhile", async () => {
  const groupOp = op<"enable_group_invoice">({ kind: "enable_group_invoice", outletIds: ["502"], rows: [3], effect: "update", summary: "Grouped invoicing switched on." })
  const fresh = fakeConnection([
    [/SELECT group_invoice_enabled FROM renewal_franchise_settings/, [{ group_invoice_enabled: 0 }]],
    [/FROM outlet_subscriptions\s+WHERE franchise_id = \? AND outlet_id IN/, [{ outlet_id: "502", is_active: 1, billing_hold: 0, billed_by: "slurp" }]],
  ])
  await executeOps(fresh.connection, "9100", [groupOp], CONTEXT)
  assert.ok(fresh.calls.some((call) => /SET group_invoice_enabled = 1/.test(call.sql)))
  const event = fresh.calls.find((call) => /INSERT INTO renewal_subscription_events/.test(call.sql))
  assert.equal(event?.values[2], "group_invoice_changed")
  assert.deepEqual(JSON.parse(String(event?.values[4])), {
    from: { groupInvoiceEnabled: false },
    to: { groupInvoiceEnabled: true },
    source: "renewal_book_import",
    reason: "The franchise has a 2nd Central",
  })

  const staffOff = fakeConnection([
    [/SELECT group_invoice_enabled FROM renewal_franchise_settings/, [{ group_invoice_enabled: 0 }]],
    [/SELECT payload_json FROM renewal_subscription_events/, [{ payload_json: JSON.stringify({ to: { groupInvoiceEnabled: false } }) }]],
  ])
  const skips = await executeOps(staffOff.connection, "9100", [groupOp], CONTEXT)
  assert.equal(staffOff.calls.some((call) => /SET group_invoice_enabled = 1/.test(call.sql)), false)
  assert.equal(skips.length, 1)
})

// --- Finding 5: catalog and threshold locked and compared --------------------

test("finding 5: a catalog price or the threshold changed under the commit rolls the franchise back", async () => {
  const create = op<"create_assignment">({
    kind: "create_assignment",
    scope: "franchise",
    outletId: null,
    planId: "11",
    term: "annually",
    overrideAnnuallyMinor: null,
    overrideBiAnnuallyMinor: null,
    overrideReason: "label",
    needsApproval: false,
    approve: false,
    rows: [2],
    effect: "create",
    summary: "Assign.",
  })
  const prepared = { state: state(), options: OPTIONS }
  const plansAt = (price: string, threshold: string): Array<[RegExp, Reply]> => [
    [/FROM subscription_plans\s+WHERE id IN/, [{ id: 11, price_annually: price, price_bi_annually: null, is_active: 1, deleted_at: null }]],
    [/FROM renewal_settings WHERE id = 1 FOR UPDATE/, [{ override_variance_threshold_pct: threshold }]],
  ]

  const same = fakeConnection(plansAt("1200.00", "15.00"))
  await checkCatalogUnchanged(same.connection, [create], state(), prepared)
  assert.ok(same.calls.every((call) => !/subscription_plans|renewal_settings/.test(call.sql) || /FOR UPDATE/.test(call.sql)), "both read under lock")

  await assert.rejects(checkCatalogUnchanged(fakeConnection(plansAt("1500.00", "15.00")).connection, [create], state(), prepared), /catalog price of Essential changed/)
  await assert.rejects(checkCatalogUnchanged(fakeConnection(plansAt("1200.00", "10.00")).connection, [create], state(), prepared), /threshold changed from 15% to 10%/)

  assert.deepEqual(plansUsedBy([create], [], [ESSENTIAL]).map((plan) => plan.id), ["11"])
  assert.equal(
    catalogDrift([{ id: "99", name: "plan 99", priceAnnuallyMinor: 1, priceBiAnnuallyMinor: null, mustBeActive: true }], [ESSENTIAL], [], 15, 15),
    "The catalog price of plan 99 changed while the import ran, so nothing of this franchise was saved. Run the dry run again, then commit."
  )
})

// --- Finding 6: true history ---------------------------------------------------

test("finding 6: the run records the approvals actually written, and a stop for the key as refused", () => {
  const approving = (franchiseKey: string): FranchisePlan => ({
    franchiseKey,
    ops: [
      op<"approve_assignment">({ kind: "approve_assignment", assignmentId: "1", fromStatus: "pending", needsKey: true, rows: [2], effect: "update", summary: "" }),
    ],
    warnings: new Map(),
    errors: new Map(),
    notes: new Map(),
    expiryMismatches: new Set(),
    priceConflicts: new Set(),
    approvals: [],
  })
  assert.deepEqual(commitRunRecord([approving("A"), approving("B")], new Map([["B", "rolled back"]]), false), {
    status: "completed",
    approvePrices: true,
    approvalsWritten: 1,
  })
  assert.deepEqual(commitRunRecord([approving("A")], new Map([["A", "rolled back"]]), true), {
    status: "refused",
    approvePrices: false,
    approvalsWritten: 0,
  })
})
