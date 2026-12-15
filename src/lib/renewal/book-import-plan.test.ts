import assert from "node:assert/strict"
import test from "node:test"

import { BOOK_HOLD_PREFIX } from "./book-import-parse.ts"
import type { BookFlags, BookPerson, ParsedBookRow } from "./book-import-parse.ts"
import {
  IMPORT_REASON_PREFIX,
  WorkingState,
  buildFranchiseAliases,
  buildImportSummary,
  countSavedRows,
  planBookImport,
  planFranchise,
  resolveBookRows,
  resolveLicencePlan,
  summarizeOutcomes,
} from "./book-import-plan.ts"
import type {
  AssignmentSnapshot,
  BookImportOptions,
  BookImportState,
  ContactSnapshot,
  PlanSnapshot,
  PlannedOp,
  ProfileSnapshot,
  SubscriptionSnapshot,
} from "./book-import-plan.ts"

// Every company, person, number and address below is invented.

const ESSENTIAL = { id: "11", code: "ESSENTIAL", name: "Essential", licensePlan: "essential", priceAnnuallyMinor: 120000, priceBiAnnuallyMinor: 66000 }
const MEAL = { id: "12", code: "MEAL", name: "Meal", licensePlan: "meal", priceAnnuallyMinor: 120000, priceBiAnnuallyMinor: null }

const OPTIONS: BookImportOptions = {
  thresholdPercent: 15,
  importDate: "2026-12-08",
}

const ACTIVE: BookFlags = { reseller: null, activity: { kind: "none" }, hold: { kind: "none" }, saysActive: true }
const CLOSED: BookFlags = { reseller: null, activity: { kind: "off", reason: "Status CLOSED" }, hold: { kind: "none" }, saysActive: false }
const BLANK: BookFlags = { reseller: null, activity: { kind: "none" }, hold: { kind: "none" }, saysActive: false }

function person(slot: 1 | 2 | 3, email: string, mobiles: string[] = [], name: string | null = `Person ${slot}`): BookPerson {
  return { slot, name, email, mobiles }
}

let nextRow = 2
function row(overrides: Partial<ParsedBookRow> & { fid: string; oid: string }): ParsedBookRow {
  nextRow += 1
  return {
    rowNumber: nextRow,
    companyName: "CONTOH KOPI SDN BHD",
    franchiseName: "Kopi Contoh",
    outletName: `Outlet ${overrides.oid}`,
    expiryDate: "2027-06-30",
    term: "annually",
    licence: "ESSENTIAL",
    priceMinor: 120000,
    flags: ACTIVE,
    unknownStatus: null,
    people: [person(1, `owner${overrides.fid}@contoh.test`, [`+6012${overrides.fid.replace(/\D/g, "").padStart(7, "0")}`], "Aina Contoh")],
    billing: {
      legalName: "CONTOH KOPI SDN BHD",
      registrationNo: "202001000101",
      regNoType: "BRN",
      oldRegistrationNo: null,
      tin: "C12345678901",
      sstNo: null,
      street: "NO 1, JALAN CONTOH 2\n43000 KAJANG",
      postcode: "43000",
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

/** A live assignment; `overrideReason: null` is one a person made in SIMS. */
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
    catalogBiAnnuallyMinor: 66000,
    ...overrides,
  }
}

function state(overrides: Partial<BookImportState> = {}): BookImportState {
  return {
    subscriptions: [],
    assignments: [],
    plans: [ESSENTIAL, MEAL],
    contacts: [],
    picHolders: [],
    profiles: [],
    franchiseAliases: new Map(),
    ambiguousFids: new Map(),
    groupInvoice: new Map(),
    ...overrides,
  }
}

function kinds(ops: readonly PlannedOp[]): string[] {
  return ops.map((op) => op.kind)
}

/** Plan twice against the same working state: the second pass must find nothing to do. */
function planTwice(rows: ParsedBookRow[], snapshot: BookImportState, options: BookImportOptions = OPTIONS) {
  const work = new WorkingState(snapshot)
  const { groups } = resolveBookRows(rows, work)
  const first = groups.map((group) => planFranchise(group, work, options))
  const second = groups.map((group) => planFranchise(group, work, options))
  return { first, second }
}

test("a single-outlet franchise on the catalog price: franchise plan, new PIC, new profile", () => {
  const rows = [row({ fid: "9001", oid: "1" })]
  const plan = planBookImport(rows, state({ subscriptions: [subscription("9001", "1")] }), OPTIONS)

  const ops = plan.franchises[0].ops
  assert.deepEqual(kinds(ops), ["create_assignment", "create_contact", "add_mapping", "designate", "write_profile"])
  const assignment = ops[0]
  assert.equal(assignment.kind, "create_assignment")
  if (assignment.kind === "create_assignment") {
    assert.equal(assignment.scope, "franchise")
    assert.equal(assignment.planId, "11")
    assert.equal(assignment.overrideAnnuallyMinor, null, "the catalog price needs no override")
    assert.equal(assignment.overrideReason, `${IMPORT_REASON_PREFIX} 2026-12-08`, "a label for people; provenance is the run id the executor records")
    assert.equal(assignment.needsApproval, false)
  }
  const contact = ops[1]
  if (contact.kind === "create_contact") {
    assert.equal(contact.email, "owner9001@contoh.test")
    assert.deepEqual(contact.phones, ["+60120009001"])
    assert.deepEqual(contact.channels, [
      { channel: "email", isEnabled: true },
      { channel: "whatsapp", isEnabled: true },
    ])
  }
  const mapping = ops[2]
  if (mapping.kind === "add_mapping") assert.equal(mapping.outletId, null, "one outlet in the book: franchise-wide PIC")

  assert.equal(plan.rows[0].status, "create")
  assert.equal(plan.counts.create, 1)
  assert.equal(plan.counts.assignmentsCreated, 1)
  assert.equal(plan.counts.contactsCreated, 1)
  assert.equal(plan.counts.picsSet, 1)
  assert.equal(plan.counts.profilesWritten, 1)
})

test("re-planning the same book against the state it produced changes nothing", () => {
  const rows = [
    row({ fid: "9001", oid: "1", flags: { ...ACTIVE, hold: { kind: "set", reason: `${BOOK_HOLD_PREFIX}MIA` } }, shipToAddress: "LOT 5" }),
    row({ fid: "9001", oid: "2", priceMinor: 60000, people: [person(1, "a@contoh.test"), person(2, "cc@contoh.test")] }),
    row({ fid: "9002", oid: "1", people: [person(1, "shared@books.test"), person(2, "cc2@contoh.test", ["+60198765432"])] }),
    row({ fid: "9003", oid: "1", people: [person(1, "shared@books.test")], flags: { ...ACTIVE, reseller: "CONTOH RESELLER" } }),
    row({ fid: "9004", oid: "1", flags: CLOSED }),
  ]
  const snapshot = state({
    subscriptions: [
      subscription("9001", "1"),
      subscription("9001", "2"),
      subscription("9002", "1"),
      subscription("9003", "1"),
      subscription("9004", "1"),
    ],
  })
  const { first, second } = planTwice(rows, snapshot, OPTIONS)
  assert.ok(first.some((plan) => plan.ops.length > 0))
  for (const plan of second) {
    assert.deepEqual(kinds(plan.ops), [], `franchise ${plan.franchiseKey} planned again`)
  }
})

test("outlets of one franchise at the same price share a franchise assignment; different prices go per outlet", () => {
  const same = planBookImport(
    [row({ fid: "9001", oid: "1" }), row({ fid: "9001", oid: "2" })],
    state({ subscriptions: [subscription("9001", "1"), subscription("9001", "2")] }),
    OPTIONS
  )
  const sameAssignments = same.franchises[0].ops.filter((op) => op.kind === "create_assignment")
  assert.equal(sameAssignments.length, 1)
  assert.equal(sameAssignments[0].kind === "create_assignment" && sameAssignments[0].scope, "franchise")
  assert.deepEqual(sameAssignments[0].rows.length, 2)

  const differ = planBookImport(
    [row({ fid: "9001", oid: "1" }), row({ fid: "9001", oid: "2", priceMinor: 60000 })],
    state({ subscriptions: [subscription("9001", "1"), subscription("9001", "2")] }),
    OPTIONS
  )
  const perOutlet = differ.franchises[0].ops.filter((op) => op.kind === "create_assignment")
  assert.equal(perOutlet.length, 2)
  const [full, half] = perOutlet
  if (full.kind === "create_assignment" && half.kind === "create_assignment") {
    assert.equal(full.scope, "outlet")
    assert.equal(full.outletId, "1")
    assert.equal(full.overrideAnnuallyMinor, null)
    assert.equal(half.outletId, "2")
    assert.equal(half.overrideAnnuallyMinor, 60000)
    assert.equal(half.overrideReason, `${IMPORT_REASON_PREFIX} 2026-12-08`)
    assert.equal(half.needsApproval, true, "RM 600 against RM 1,200 is beyond 15%")
    assert.equal(half.approve, true, "the book's price is final: approved on commit")
  }
  assert.equal(differ.counts.assignmentsNeedingApproval, 0)
  assert.equal(differ.counts.assignmentsApproved, 1)
  assert.equal(differ.approvals.length, 1)
})

test("the book's price is final: overrides are approved on commit, and earlier imported pending ones too", () => {
  const rows = [row({ fid: "9001", oid: "1", priceMinor: 100000 })]
  const fresh = planBookImport(rows, state({ subscriptions: [subscription("9001", "1")] }), OPTIONS)
  const created = fresh.franchises[0].ops[0]
  assert.equal(created.kind === "create_assignment" && created.approve, true)
  assert.match(created.summary, /Over the variance threshold: approved on commit\./)
  assert.equal(fresh.counts.assignmentsApproved, 1)
  assert.equal(fresh.counts.assignmentsNeedingApproval, 0)

  // Within the threshold: an agreed price, nothing to approve.
  const near = planBookImport([row({ fid: "9001", oid: "1", priceMinor: 129000 })], state({ subscriptions: [subscription("9001", "1")] }), OPTIONS)
  const nearOp = near.franchises[0].ops[0]
  assert.equal(nearOp.kind === "create_assignment" && nearOp.overrideAnnuallyMinor, 129000)
  assert.equal(nearOp.kind === "create_assignment" && nearOp.approve, false)
  assert.equal(near.approvals.length, 0)

  const pending = assignment({
    id: "501",
    overrideAnnuallyMinor: 100000,
    approvalStatus: "pending",
    overrideReason: `${IMPORT_REASON_PREFIX} 2026-12-01`,
    importRunId: "41",
  })
  const later = planBookImport(rows, state({ subscriptions: [subscription("9001", "1")], assignments: [pending] }), OPTIONS)
  assert.deepEqual(
    later.franchises[0].ops.filter((op) => op.kind.endsWith("assignment")).map((op) => op.kind),
    ["approve_assignment"]
  )
  assert.equal(later.approvals.length, 1, "approving it needs the approve key too")

  // A pending price a person set is theirs to decide; one rejected in SIMS is not resubmitted.
  const notOurs = planBookImport(
    rows,
    state({ subscriptions: [subscription("9001", "1")], assignments: [{ ...pending, overrideReason: "Agreed by sales", importRunId: null }] }),
    OPTIONS
  )
  assert.equal(notOurs.franchises[0].ops.filter((op) => op.kind.endsWith("assignment")).length, 0)
  assert.match(notOurs.rows[0].warnings.join(" "), /was set in SIMS and needs approval/)
  assert.equal(notOurs.approvals.length, 0)

  const rejected = planBookImport(
    rows,
    state({ subscriptions: [subscription("9001", "1")], assignments: [{ ...pending, approvalStatus: "rejected" }] }),
    OPTIONS
  )
  assert.equal(rejected.franchises[0].ops.filter((op) => op.kind.endsWith("assignment")).length, 0)
  assert.match(rejected.rows[0].warnings.join(" "), /was rejected in SIMS, so it was kept/)
  assert.deepEqual(
    buildImportSummary(rejected.rows).find((group) => group.key === "info")?.items.map((item) => item.label),
    ["SIMS kept over the book: price rejected in SIMS"]
  )
})

test("an earlier imported assignment is superseded, and an outlet's own imported one ends under a franchise price", () => {
  const imported = `${IMPORT_REASON_PREFIX} 2026-11-01`
  const franchiseWide = assignment({ id: "601", planId: "12", planName: "Meal", overrideReason: imported, importRunId: "40" })
  const outletOwn = assignment({ id: "602", scope: "outlet", outletId: "2", overrideAnnuallyMinor: 90000, overrideReason: imported, importRunId: "40" })
  const plan = planBookImport(
    [row({ fid: "9001", oid: "1" }), row({ fid: "9001", oid: "2" })],
    state({ subscriptions: [subscription("9001", "1"), subscription("9001", "2")], assignments: [franchiseWide, outletOwn] }),
    OPTIONS
  )
  const ops = plan.franchises[0].ops.filter((op) => op.kind.endsWith("assignment"))
  assert.deepEqual(kinds(ops), ["create_assignment", "deactivate_assignment"])
  assert.equal(ops[0].effect, "update", "it supersedes the franchise's old plan")
  assert.match(ops[0].summary, /Replaces the earlier imported Meal, 1 year, RM 1,200.00/)
  assert.equal(ops[1].kind === "deactivate_assignment" && ops[1].assignmentId, "602")
  assert.equal(plan.counts.priceConflicts, 0)
})

test("a price staff set in SIMS is kept and reported, whether franchise-wide or the outlet's own", () => {
  // Franchise-wide, set by hand at RM 1,500: the book's RM 1,200 is a conflict.
  const staffFranchise = assignment({ id: "701", overrideAnnuallyMinor: 150000, overrideReason: "Agreed by sales" })
  const plan = planBookImport(
    [row({ fid: "9001", oid: "1" }), row({ fid: "9001", oid: "2" })],
    state({ subscriptions: [subscription("9001", "1"), subscription("9001", "2")], assignments: [staffFranchise] }),
    OPTIONS
  )
  assert.deepEqual(plan.franchises[0].ops.filter((op) => op.kind.endsWith("assignment")), [], "nothing replaces it")
  assert.match(
    plan.rows[0].warnings.join(" "),
    /SIMS price RM 1,500.00 kept \(the franchise's Essential, 1 year, RM 1,500.00, set in SIMS\); the book says RM 1,200.00/
  )
  assert.equal(plan.counts.priceConflicts, 2)
  assert.equal(plan.rows[0].status, "create", "the rest of the row still imports")

  // The outlet's own, set by hand with no override (catalog, other plan): kept; the other outlet is priced alone.
  const staffOutlet = assignment({ id: "702", scope: "outlet", outletId: "2", planId: "12", planName: "Meal" })
  const mixed = planBookImport(
    [row({ fid: "9001", oid: "1" }), row({ fid: "9001", oid: "2" })],
    state({ subscriptions: [subscription("9001", "1"), subscription("9001", "2")], assignments: [staffOutlet] }),
    OPTIONS
  )
  const created = mixed.franchises[0].ops.filter((op) => op.kind === "create_assignment")
  assert.deepEqual(
    created.map((op) => op.kind === "create_assignment" && [op.scope, op.outletId]),
    [["outlet", "1"]],
    "no franchise price over a conflict; outlet 2 keeps staff's plan"
  )
  assert.equal(mixed.franchises[0].ops.filter((op) => op.kind === "deactivate_assignment").length, 0)
  assert.match(mixed.rows[1].warnings.join(" "), /SIMS price RM 1,200.00 kept \(this outlet's Meal/)
  assert.equal(mixed.counts.priceConflicts, 1)
})

test("a billable SIMS outlet missing from the book keeps prices and PICs per outlet", () => {
  const plan = planBookImport(
    [row({ fid: "9001", oid: "1" })],
    state({ subscriptions: [subscription("9001", "1"), subscription("9001", "7"), subscription("9001", "8", { isActive: false })] }),
    OPTIONS
  )
  const created = plan.franchises[0].ops.find((op) => op.kind === "create_assignment")
  assert.deepEqual(created?.kind === "create_assignment" && [created.scope, created.outletId], ["outlet", "1"])
  const mapping = plan.franchises[0].ops.find((op) => op.kind === "add_mapping")
  assert.equal(mapping?.kind === "add_mapping" && mapping.outletId, "1", "outlet 7 is nobody's to assign")

  // An inactive outlet missing from the book does not count.
  const whole = planBookImport(
    [row({ fid: "9001", oid: "1" })],
    state({ subscriptions: [subscription("9001", "1"), subscription("9001", "8", { isActive: false })] }),
    OPTIONS
  )
  const wide = whole.franchises[0].ops.find((op) => op.kind === "create_assignment")
  assert.equal(wide?.kind === "create_assignment" && wide.scope, "franchise")
})

test("a Closed outlet the import switches off plans the same scope as one already off, so a re-run creates nothing", () => {
  // Rehearsal B1: outlet 1 active, outlet 2 Closed in the book but still on
  // in SIMS. Run 1 switched outlet 2 off yet still counted it as a billable
  // outlet missing from the book, so it priced outlet 1 on its own; run 2
  // saw outlet 2 off and added a franchise assignment beside it.
  const rows = [
    row({ fid: "9010", oid: "1", priceMinor: 100000 }),
    row({ fid: "9010", oid: "2", flags: CLOSED, priceMinor: null }),
  ]
  const scopes = (plan: ReturnType<typeof planBookImport>) =>
    plan.franchises[0].ops.flatMap((op) =>
      op.kind === "create_assignment" || op.kind === "add_mapping" ? [[op.kind, op.outletId]] : []
    )

  const fresh = planBookImport(rows, state({ subscriptions: [subscription("9010", "1"), subscription("9010", "2")] }), OPTIONS)
  assert.ok(kinds(fresh.franchises[0].ops).includes("update_subscription"), "run 1 switches outlet 2 off")

  const switchedOff = subscription("9010", "2", { isActive: false, activitySetBy: "staff" })
  const alreadyOff = planBookImport(rows, state({ subscriptions: [subscription("9010", "1"), switchedOff] }), OPTIONS)
  assert.deepEqual(scopes(fresh), scopes(alreadyOff), "same book, same assignments and PIC scope")
  assert.deepEqual(scopes(fresh), [
    ["create_assignment", null],
    ["add_mapping", null],
  ])

  // Re-run against what run 1 saved: the assignment exists, outlet 2 is off.
  const created = fresh.franchises[0].ops.find((op) => op.kind === "create_assignment")
  assert.ok(created?.kind === "create_assignment")
  const rerun = planBookImport(
    rows,
    state({
      subscriptions: [subscription("9010", "1"), switchedOff],
      assignments: [
        assignment({
          id: "501",
          franchiseId: "9010",
          scope: created.scope,
          outletId: created.outletId,
          overrideAnnuallyMinor: created.overrideAnnuallyMinor,
          approvalStatus: created.approve ? "approved" : "not_required",
          overrideReason: created.overrideReason,
          importRunId: "41",
        }),
      ],
    }),
    OPTIONS
  )
  const pricing = rerun.franchises[0].ops.filter((op) => op.kind === "create_assignment" || op.kind === "deactivate_assignment")
  assert.deepEqual(pricing, [], "a second run of the same book plans no assignment")
  assert.equal(rerun.counts.assignmentsCreated, 0)
})

test("rows are skipped, never guessed: blank OID, duplicates, unknown franchise or outlet", () => {
  const rows = [
    row({ fid: "9001", oid: "", errors: ["OID is blank, so the row cannot be matched to an outlet."] }),
    row({ fid: "9001", oid: "1" }),
    row({ fid: "9001", oid: "1" }),
    row({ fid: "7777", oid: "1" }),
    row({ fid: "9001", oid: "9" }),
    row({ fid: "9001", oid: "2" }),
  ]
  const plan = planBookImport(rows, state({ subscriptions: [subscription("9001", "1"), subscription("9001", "2")] }), OPTIONS)
  const [blank, dupA, dupB, unknownFranchise, unknownOutlet, good] = plan.rows
  assert.equal(blank.status, "error")
  assert.match(dupA.errors[0], new RegExp(`also on row ${rows[2].rowNumber}`))
  assert.match(dupB.errors[0], new RegExp(`also on row ${rows[1].rowNumber}`))
  assert.match(unknownFranchise.errors[0], /No franchise with FID 7777/)
  assert.match(unknownOutlet.errors[0], /no outlet with OID 9/)
  assert.equal(good.status, "create")
  assert.equal(plan.counts.error, 5)

  // The franchise has rows that could not be imported, so its price is not franchise-wide.
  const assignment = plan.franchises[0].ops.find((op) => op.kind === "create_assignment")
  assert.equal(assignment?.kind === "create_assignment" && assignment.scope, "outlet")
})

test("merchant fids: one merchant is an alias, several are ambiguous and never resolved", () => {
  const { aliases, ambiguous } = buildFranchiseAliases([
    { externalId: "9001", fid: "F-12" },
    { externalId: "9002", fid: "F-34" },
    { externalId: "9003", fid: "F-34" },
    { externalId: "9004", fid: "9004" },
    { externalId: null, fid: "F-56" },
  ])
  assert.deepEqual([...aliases], [["F-12", "9001"]])
  assert.deepEqual([...ambiguous], [["F-34", ["9002", "9003"]]])

  const plan = planBookImport(
    [row({ fid: "F-34", oid: "1" })],
    state({ subscriptions: [subscription("9002", "1"), subscription("9003", "1")], franchiseAliases: aliases, ambiguousFids: ambiguous }),
    OPTIONS
  )
  assert.equal(plan.rows[0].status, "error")
  assert.match(plan.rows[0].errors[0], /FID F-34 is the fid of more than one merchant in SIMS \(9002, 9003\)/)
  assert.equal(plan.franchises.length, 0, "neither merchant gets the row")
})

test("a book FID that is the merchant's fid resolves through the alias", () => {
  const plan = planBookImport(
    [row({ fid: "F-12", oid: "1" })],
    state({ subscriptions: [subscription("9001", "1")], franchiseAliases: new Map([["F-12", "9001"]]) }),
    OPTIONS
  )
  assert.equal(plan.rows[0].status, "create")
  assert.equal(plan.franchises[0].franchiseKey, "9001")
})

test("outlet flags only ever go out of billing; the book never switches an outlet on", () => {
  const rows = [
    row({ fid: "9001", oid: "1", flags: { ...ACTIVE, reseller: "CONTOH RESELLER" } }),
    row({ fid: "9002", oid: "1", flags: CLOSED }),
    row({ fid: "9003", oid: "1", flags: { ...ACTIVE, saysActive: false, hold: { kind: "set", reason: `${BOOK_HOLD_PREFIX}Freeze Acc/Temp Closed` } } }),
    row({ fid: "9004", oid: "1" }),
    row({ fid: "9005", oid: "1" }),
    row({ fid: "9006", oid: "1", shipToAddress: "LOT 5, PASAR UJI" }),
    row({ fid: "9007", oid: "1" }),
    row({ fid: "9008", oid: "1", flags: CLOSED }),
    row({ fid: "9009", oid: "1", flags: BLANK }),
    row({ fid: "9010", oid: "1" }),
  ]
  const plan = planBookImport(
    rows,
    state({
      subscriptions: [
        subscription("9001", "1"),
        subscription("9002", "1", { activitySetBy: "pos" }),
        subscription("9003", "1"),
        subscription("9004", "1", { billingHold: true, holdReason: `${BOOK_HOLD_PREFIX}MIA` }),
        subscription("9005", "1", { billingHold: true, holdReason: "Disputed invoice" }),
        subscription("9006", "1"),
        subscription("9007", "1", { isActive: false, activitySetBy: "pos" }),
        subscription("9008", "1", { activitySetBy: "staff" }),
        subscription("9009", "1", { isActive: false }),
        subscription("9010", "1", { billedBy: "reseller", resellerName: "OTHER RESELLER" }),
      ],
    }),
    OPTIONS
  )
  const updates = plan.franchises.map((franchise) => franchise.ops.find((op) => op.kind === "update_subscription"))
  const changes = (index: number) => (updates[index]?.kind === "update_subscription" ? updates[index].changes : undefined)
  const warnings = (index: number) => plan.rows[index].warnings.join(" ")

  // Branch: to a reseller.
  assert.deepEqual(changes(0), { billedBy: "reseller", resellerName: "CONTOH RESELLER" })
  // Status CLOSED: off.
  assert.deepEqual(changes(1), { isActive: false, offReason: "Status CLOSED" })
  assert.match(updates[1]?.summary ?? "", /switched off for renewals \(Status CLOSED\)/)
  // Freeze: on hold with the reason.
  assert.deepEqual(changes(2), { billingHold: true, holdReason: `${BOOK_HOLD_PREFIX}Freeze Acc/Temp Closed` })
  // Active in the book never lifts a hold, the import's own included; it is reported.
  assert.equal(changes(3), undefined)
  assert.match(warnings(3), /On billing hold in SIMS .*active in the book: lift the hold by hand/)
  assert.equal(changes(4), undefined)
  assert.match(warnings(4), /Disputed invoice/)
  assert.deepEqual(changes(5), { shipToAddress: "LOT 5, PASAR UJI" })
  // Active in the book, off in SIMS: never switched on, reported.
  assert.equal(changes(6), undefined)
  assert.match(warnings(6), /Off in SIMS, active in the book: switch it on by hand if that is right\./)
  // Staff pinned it on: the book's CLOSED does not switch it off.
  assert.equal(changes(7), undefined)
  assert.match(warnings(7), /staff set this outlet on in SIMS, so it was kept on/)
  // A blank Status changes nothing and claims nothing.
  assert.equal(changes(8), undefined)
  assert.deepEqual(plan.rows[8].warnings, [])
  // Back from a reseller to Slurp is a person's call.
  assert.equal(changes(9), undefined)
  assert.match(warnings(9), /billed by reseller OTHER RESELLER; the book's Branch names no reseller/)

  for (const update of updates) {
    if (update?.kind !== "update_subscription") continue
    assert.notEqual(update.changes.isActive, true, "never on")
    assert.ok(!("billingHold" in update.changes) || update.changes.billingHold === true, "never lifts a hold")
    assert.ok(!("billedBy" in update.changes) || update.changes.billedBy === "reseller", "never back to Slurp")
  }

  // Reseller-billed and switched-off outlets get no price, PIC or profile from the import.
  assert.deepEqual(kinds(plan.franchises[0].ops), ["update_subscription"])
  assert.deepEqual(kinds(plan.franchises[1].ops), ["update_subscription"])
})

test("each Status maps to off, hold or nothing", () => {
  for (const status of ["CLOSED", "SWITCHED SYSTEM", "DISCONTINUED", "MIA"]) {
    const plan = planBookImport(
      [row({ fid: "9001", oid: "1", flags: { ...CLOSED, activity: { kind: "off", reason: `Status ${status}` } } })],
      state({ subscriptions: [subscription("9001", "1")] }),
      OPTIONS
    )
    const update = plan.franchises[0].ops.find((op) => op.kind === "update_subscription")
    assert.deepEqual(update?.kind === "update_subscription" && update.changes, { isActive: false, offReason: `Status ${status}` }, status)
  }
})

test("expiry is compared with SIMS and reported, never written", () => {
  const plan = planBookImport(
    [row({ fid: "9001", oid: "1", expiryDate: "2027-07-15" }), row({ fid: "9002", oid: "1" })],
    state({ subscriptions: [subscription("9001", "1"), subscription("9002", "1", { validUntilDate: null })] }),
    OPTIONS
  )
  assert.match(plan.rows[0].warnings.join(" "), /book says 2027-07-15, SIMS \(from POS\) says 2027-06-30/)
  assert.match(plan.rows[1].warnings.join(" "), /SIMS has no expiry date/)
  assert.equal(plan.counts.expiryMismatches, 2)
  for (const franchise of plan.franchises) {
    for (const op of franchise.ops) {
      assert.ok(op.kind !== "update_subscription" || !("validUntil" in op.changes))
    }
  }
})

/** The seven licences in the renewal book, with PLUS sold at two prices. Invented prices. */
const CATALOG: PlanSnapshot[] = [
  { id: "21", code: "ESSENTIAL", name: "Essential", licensePlan: "ESSENTIAL", priceAnnuallyMinor: 120000, priceBiAnnuallyMinor: 66000 },
  { id: "22", code: "MEAL", name: "Meal", licensePlan: "MEAL", priceAnnuallyMinor: 120000, priceBiAnnuallyMinor: null },
  { id: "23", code: "PREMIUM", name: "Premium", licensePlan: "PREMIUM", priceAnnuallyMinor: 180000, priceBiAnnuallyMinor: 99000 },
  { id: "24", code: "FEAST", name: "Feast", licensePlan: "FEAST", priceAnnuallyMinor: 240000, priceBiAnnuallyMinor: null },
  { id: "25", code: "SNACK", name: "Snack", licensePlan: "SNACK", priceAnnuallyMinor: 120000, priceBiAnnuallyMinor: null },
  // Listed in reverse code order, so a tie must be broken by code, not by position.
  { id: "27", code: "PLUS-2200", name: "Plus 2200", licensePlan: "plus", priceAnnuallyMinor: 220000, priceBiAnnuallyMinor: null },
  { id: "26", code: "PLUS-2000", name: "Plus 2000", licensePlan: "PLUS", priceAnnuallyMinor: 200000, priceBiAnnuallyMinor: null },
  { id: "28", code: "2ND-CENTRAL", name: "2nd Central", licensePlan: "2ND CENTRAL", priceAnnuallyMinor: 60000, priceBiAnnuallyMinor: null },
]

test("resolveLicencePlan: each of the book's seven licences finds its plan", () => {
  const cases: Array<[string, number, string]> = [
    ["ESSENTIAL", 120000, "21"],
    ["MEAL", 120000, "22"],
    ["PREMIUM", 180000, "23"],
    ["FEAST", 240000, "24"],
    ["SNACK", 129000, "25"],
    ["PLUS", 200000, "26"],
    ["PLUS", 220000, "27"],
    ["2ND CENTRAL", 60000, "28"],
  ]
  for (const [licence, price, planId] of cases) {
    const resolved = resolveLicencePlan(licence, "annually", price, CATALOG)
    assert.equal(resolved.kind === "plan" && resolved.plan.id, planId, `${licence} at ${price}`)
  }
})

test("resolveLicencePlan ignores case, spaces and punctuation", () => {
  for (const licence of ["2ND CENTRAL", "2nd-Central", "2ndcentral", " 2nd  central ", "2ND_CENTRAL"]) {
    const resolved = resolveLicencePlan(licence, "annually", 60000, CATALOG)
    assert.equal(resolved.kind === "plan" && resolved.plan.id, "28", licence)
  }
  const meal = resolveLicencePlan("Meal", "annually", 150000, CATALOG)
  assert.equal(meal.kind === "plan" && meal.plan.id, "22", "one plan per licence: the book price only sets the agreed price")
})

test("resolveLicencePlan: plans sharing a licence take the book's price, else the closest", () => {
  const pick = (price: number, plans: PlanSnapshot[] = CATALOG, term: "annually" | "bi_annually" = "annually") => {
    const resolved = resolveLicencePlan("PLUS", term, price, plans)
    return resolved.kind === "plan" ? [resolved.plan.id, resolved.closest !== null] : [resolved.code, null]
  }
  assert.deepEqual(pick(200000), ["26", false], "exactly RM 2,000")
  assert.deepEqual(pick(220000), ["27", false], "exactly RM 2,200")
  assert.deepEqual(pick(195000), ["26", true], "closest to RM 2,000")
  assert.deepEqual(pick(215000), ["27", true], "closest to RM 2,200")
  assert.deepEqual(pick(250000), ["27", true], "above both: the higher")
  assert.deepEqual(pick(210000), ["26", true], "halfway: the tie goes to the lowest plan code, PLUS-2000")

  const closest = resolveLicencePlan("PLUS", "annually", 210000, CATALOG)
  assert.equal(
    closest.kind === "plan" && closest.closest,
    "No PLUS plan is at the book's RM 2,100.00 for 1 year; Plus 2000 (RM 2,000.00) is the closest (others: Plus 2200 RM 2,200.00), so it was used with RM 2,100.00 as the agreed price."
  )

  // Two plans at the same price: the lowest plan code.
  const twins = [...CATALOG, { ...CATALOG[6], id: "29", code: "PLUS-1000-PROMO", name: "Plus Promo" }]
  assert.deepEqual(pick(200000, twins), ["29", false])

  // Only plans that price the row's term count; none of them does: no plan.
  const halfYear = CATALOG.map((plan) => (plan.id === "27" ? { ...plan, priceBiAnnuallyMinor: 120000 } : plan))
  assert.deepEqual(pick(110000, halfYear, "bi_annually"), ["27", true])
  assert.deepEqual(pick(110000, CATALOG, "bi_annually"), ["no_term_price", null])
})

test("resolveLicencePlan: no plan for a blank cell or a licence SIMS lacks", () => {
  const unknown = resolveLicencePlan("GOLD", "annually", 120000, CATALOG)
  assert.equal(unknown.kind === "none" && unknown.code, "unknown_licence")
  assert.match(unknown.kind === "none" ? unknown.message : "", /Licence Plan "GOLD" has no plan in SIMS/)

  const blank = resolveLicencePlan(null, "annually", 120000, CATALOG)
  assert.equal(blank.kind === "none" && blank.code, "blank_licence")
})

test("plan lookup in the planner: licences, unknown and blank licences, a missing price or term price", () => {
  const rows = [
    row({ fid: "9001", oid: "1", licence: "Snack" }),
    row({ fid: "9002", oid: "1", licence: null }),
    row({ fid: "9003", oid: "1", priceMinor: null }),
    row({ fid: "9004", oid: "1", licence: "MEAL", term: "bi_annually" }),
    row({ fid: "9005", oid: "1", licence: "GOLD" }),
    row({ fid: "9006", oid: "1", licence: "2nd-central", priceMinor: 60000 }),
    row({ fid: "9007", oid: "1", licence: "PLUS", priceMinor: 220000 }),
    row({ fid: "9008", oid: "1", licence: "PLUS", priceMinor: 210000 }),
  ]
  const plan = planBookImport(rows, state({ plans: CATALOG, subscriptions: rows.map((entry) => subscription(entry.fid, "1")) }), OPTIONS)
  const planIds = plan.franchises.map((franchise) => {
    const op = franchise.ops.find((entry) => entry.kind === "create_assignment")
    return op?.kind === "create_assignment" ? op.planId : null
  })
  assert.deepEqual(planIds, ["25", null, null, null, null, "28", "27", "26"])
  assert.deepEqual(plan.rows[0].warnings, [], "SNACK at its catalog price")
  assert.match(plan.rows[1].warnings.join(" "), /Licence Plan is blank, so no plan was assigned/)
  assert.match(plan.rows[2].warnings.join(" "), /No price in the book/)
  assert.match(plan.rows[3].warnings.join(" "), /Meal has no 6 months price/)
  assert.match(plan.rows[4].warnings.join(" "), /Licence Plan "GOLD" has no plan in SIMS/)
  assert.match(plan.rows[7].warnings.join(" "), /Plus 2000 \(RM 2,000\.00\) is the closest/)
  const closestOp = plan.franchises[7].ops.find((entry) => entry.kind === "create_assignment")
  assert.equal(closestOp?.kind === "create_assignment" && closestOp.overrideAnnuallyMinor, 210000, "the book's price is the agreed price")

  // A row with no plan still imports its contacts, billing profile and flags.
  const gold = plan.franchises[4]
  assert.deepEqual(
    kinds(gold.ops).filter((kind) => kind !== "create_assignment"),
    ["create_contact", "add_mapping", "designate", "write_profile"]
  )
  assert.equal(plan.rows[4].status, "create")
})

test("summary: rows grouped under Fix before commit, Will change and For information", () => {
  const rows = [
    row({ fid: "9001", oid: "1", licence: "SNACK" }),
    row({ fid: "9002", oid: "1", licence: "Snack" }),
    row({ fid: "9003", oid: "1", licence: "PLUS", priceMinor: 210000 }),
    row({ fid: "9004", oid: "1", licence: null }),
    row({ fid: "9005", oid: "1" }),
    row({ fid: "9005", oid: "1" }),
    row({ fid: "9006", oid: "", errors: ["OID is blank, so the row cannot be matched to an outlet."] }),
    row({ fid: "7777", oid: "1" }),
    row({ fid: "9007", oid: "1", people: [], expiryDate: "2027-01-31", unknownStatus: "EXPIRED" }),
    row({ fid: "9008", oid: "1", flags: { ...CLOSED, activity: { kind: "off", reason: "Status TERMINATED" } } }),
    row({ fid: "9009", oid: "1", priceMinor: null }),
  ]
  const catalog = CATALOG.filter((plan) => plan.licensePlan !== "SNACK")
  const subscriptions = ["9001", "9002", "9003", "9004", "9005", "9006", "9007", "9008", "9009"].map((fid) => subscription(fid, "1"))
  const plan = planBookImport(rows, state({ plans: catalog, subscriptions }), OPTIONS)
  const summary = buildImportSummary(plan.rows)
  const ref = (entry: ParsedBookRow) => ({ rowNumber: entry.rowNumber, fid: entry.fid, oid: entry.oid })
  const item = (group: string, label: string) =>
    summary.find((entry) => entry.key === group)?.items.find((candidate) => candidate.label === label)

  assert.deepEqual(summary.map((group) => group.title), ["Fix before commit", "Will change", "For information"])
  // "SNACK" and "Snack" are one licence with no plan: listed once, with both rows.
  assert.deepEqual(item("fix", "Licence SNACK has no plan in SIMS")?.rows, [ref(rows[0]), ref(rows[1])])
  assert.equal(summary[0].items.some((entry) => entry.label.startsWith("PLUS")), false, "a PLUS price between plans is not a fix")
  assert.ok((item("info", "Agreed prices off the catalog (the book's price is final)")?.rows ?? []).some((entry) => entry.rowNumber === rows[2].rowNumber))
  assert.deepEqual(item("fix", "Licence Plan is blank")?.rows, [ref(rows[3])])
  assert.deepEqual(item("fix", "Duplicate FID:OID (every copy is skipped)")?.rows, [ref(rows[4]), ref(rows[5])])
  assert.deepEqual(item("fix", "OID is blank")?.rows, [ref(rows[6])])
  assert.deepEqual(item("fix", "FID or outlet not in SIMS")?.rows, [ref(rows[7])])
  assert.deepEqual(item("fix", "No renewal PIC email")?.rows, [ref(rows[8])])
  assert.deepEqual(item("fix", "No price in the book")?.rows, [ref(rows[10])])

  assert.deepEqual(item("change", "Outlets switched off for renewals")?.rows, [ref(rows[9])])
  assert.ok((item("change", "Plans and prices")?.rows ?? []).some((entry) => entry.rowNumber === rows[8].rowNumber))
  assert.ok((item("change", "Contacts, PICs and CCs")?.rows ?? []).some((entry) => entry.rowNumber === rows[0].rowNumber))

  assert.deepEqual(item("info", "Expiry differs from SIMS (from POS)")?.rows, [ref(rows[8])])
  assert.deepEqual(item("info", "Status EXPIRED is not one the import knows")?.rows, [ref(rows[8])])
  // Fix items come in the brief's order: licences first.
  assert.equal(summary[0].items[0].code, "unknown_licence")
})

test("summary: what SIMS kept over the book is listed for information", () => {
  const rows = [row({ fid: "9001", oid: "1", priceMinor: 100000 })]
  const plan = planBookImport(
    rows,
    state({
      subscriptions: [subscription("9001", "1")],
      assignments: [assignment({ id: "1", overrideAnnuallyMinor: 110000, overrideReason: "Agreed by sales" })],
    }),
    OPTIONS
  )
  const info = buildImportSummary(plan.rows).find((group) => group.key === "info")
  assert.deepEqual(
    info?.items.map((entry) => entry.label),
    ["SIMS kept over the book: price"]
  )
  // A saved run from before the summary existed has no notes: an empty summary, not an error.
  const legacy = buildImportSummary([{ ...plan.rows[0], notes: undefined }])
  assert.ok(legacy.every((group) => group.items.length === 0))
})

test("status TERMINATED switches the outlet off like Closed, unless staff pinned it on", () => {
  const terminated: BookFlags = { reseller: null, activity: { kind: "off", reason: "Status TERMINATED" }, hold: { kind: "none" }, saysActive: false }
  const rows = [row({ fid: "9001", oid: "1", flags: terminated }), row({ fid: "9002", oid: "1", flags: terminated })]
  const plan = planBookImport(
    rows,
    state({ subscriptions: [subscription("9001", "1"), subscription("9002", "1", { activitySetBy: "staff" })] }),
    OPTIONS
  )
  const off = plan.franchises[0].ops.find((op) => op.kind === "update_subscription")
  assert.deepEqual(off?.kind === "update_subscription" && off.changes, { isActive: false, offReason: "Status TERMINATED" })
  assert.equal(off?.summary, "Outlet: switched off for renewals (Status TERMINATED).")
  assert.equal(kinds(plan.franchises[0].ops).includes("create_assignment"), false, "an outlet switched off is not priced")

  assert.equal(kinds(plan.franchises[1].ops).includes("update_subscription"), false)
  assert.match(plan.rows[1].warnings.join(" "), /The book says Status TERMINATED, but staff set this outlet on in SIMS, so it was kept on/)
})

test("contacts are reused by email across franchises, and a known phone is not copied", () => {
  const existing: ContactSnapshot = {
    id: "301",
    name: "Bookkeeper",
    email: "shared@books.test",
    phones: [],
    channels: [],
    mappings: [],
  }
  const phoneOwner: ContactSnapshot = {
    id: "302",
    name: "Someone Else",
    email: "else@contoh.test",
    phones: ["0198765432"],
    channels: [{ channel: "whatsapp", isEnabled: true }],
    mappings: [],
  }
  const rows = [
    row({ fid: "9001", oid: "1", people: [person(1, "shared@books.test", ["+60123456789"])] }),
    row({ fid: "9002", oid: "1", people: [person(1, "shared@books.test")] }),
    row({ fid: "9003", oid: "1", people: [person(1, "new@contoh.test", ["+60198765432"])] }),
  ]
  const plan = planBookImport(
    rows,
    state({ subscriptions: rows.map((entry) => subscription(entry.fid, "1")), contacts: [existing, phoneOwner] }),
    OPTIONS
  )
  const [first, second, third] = plan.franchises
  assert.deepEqual(
    kinds(first.ops).filter((kind) => kind.includes("contact") || kind.includes("mapping") || kind === "designate"),
    ["add_contact_phones", "set_contact_channels", "add_mapping", "designate"]
  )
  assert.deepEqual(
    kinds(second.ops).filter((kind) => kind.includes("contact") || kind.includes("mapping") || kind === "designate"),
    ["add_mapping", "designate"],
    "the shared mailbox is reused, not created twice"
  )
  const created = third.ops.find((op) => op.kind === "create_contact")
  assert.equal(created?.kind === "create_contact" && created.phones.length, 0)
  assert.deepEqual(created?.kind === "create_contact" && created.channels, [{ channel: "email", isEnabled: true }])
  assert.match(plan.rows[2].warnings.join(" "), /already belongs to Someone Else/)
  assert.equal(plan.counts.contactsCreated, 1)
})

test("an existing contact without channels gets WhatsApp only when its primary phone is a mobile", () => {
  const contact = (id: string, email: string, phones: string[]): ContactSnapshot => ({
    id,
    name: `Contact ${id}`,
    email,
    phones,
    channels: [],
    mappings: [],
  })
  const rows = [
    row({ fid: "9001", oid: "1", people: [person(1, "landline@contoh.test")] }),
    row({ fid: "9002", oid: "1", people: [person(1, "mobile@contoh.test")] }),
    row({ fid: "9003", oid: "1", people: [person(1, "singapore@contoh.test")] }),
    row({ fid: "9004", oid: "1", people: [person(1, "sgdesk@contoh.test")] }),
  ]
  const plan = planBookImport(
    rows,
    state({
      subscriptions: rows.map((entry) => subscription(entry.fid, "1")),
      contacts: [
        // Landline first, a mobile second: the primary decides, as when designating a PIC.
        contact("501", "landline@contoh.test", ["0312345678", "0123456789"]),
        contact("502", "mobile@contoh.test", ["0123456789"]),
        contact("503", "singapore@contoh.test", ["+6591234567"]),
        contact("504", "sgdesk@contoh.test", ["+6561234567"]),
      ],
    }),
    OPTIONS
  )
  const channels = plan.franchises.map((franchise) => {
    const op = franchise.ops.find((entry) => entry.kind === "set_contact_channels")
    return op?.kind === "set_contact_channels" ? op.channels.map((entry) => entry.channel) : null
  })
  assert.deepEqual(channels, [["email"], ["email", "whatsapp"], ["email", "whatsapp"], ["email"]])
})

test("a PIC slot held by someone else is kept; CCs are added beside it", () => {
  const holder: ContactSnapshot = {
    id: "401",
    name: "Current PIC",
    email: "current@contoh.test",
    phones: ["+60123456789"],
    channels: [{ channel: "email", isEnabled: true }],
    mappings: [{ id: "801", franchiseId: "9001", outletId: null, isRenewalPic: true, isRenewalCc: false }],
  }
  const rows = [row({ fid: "9001", oid: "1", people: [person(1, "book@contoh.test"), person(2, "cc@contoh.test")] })]
  const plan = planBookImport(
    rows,
    state({
      subscriptions: [subscription("9001", "1")],
      contacts: [holder],
      picHolders: [{ mappingId: "801", contactId: "401", contactName: "Current PIC", franchiseId: "9001", outletId: null }],
    }),
    OPTIONS
  )
  const contactOps = plan.franchises[0].ops.filter((op) => op.kind === "create_contact")
  assert.equal(contactOps.length, 1, "only the CC is created")
  assert.equal(contactOps[0].kind === "create_contact" && contactOps[0].email, "cc@contoh.test")
  const designations = plan.franchises[0].ops.filter((op) => op.kind === "designate")
  assert.deepEqual(
    designations.map((op) => op.kind === "designate" && [op.isRenewalPic, op.isRenewalCc]),
    [[false, true]]
  )
  assert.match(plan.rows[0].warnings.join(" "), /Current PIC is already the renewal PIC/)
})

test("an outlet's PIC never shadows the franchise PIC staff designated", () => {
  const holder: ContactSnapshot = {
    id: "402",
    name: "Franchise PIC",
    email: "franchise@contoh.test",
    phones: [],
    channels: [{ channel: "email", isEnabled: true }],
    mappings: [{ id: "802", franchiseId: "9001", outletId: null, isRenewalPic: true, isRenewalCc: false }],
  }
  const plan = planBookImport(
    [
      row({ fid: "9001", oid: "1", people: [person(1, "one@contoh.test")] }),
      row({ fid: "9001", oid: "2", people: [person(1, "two@contoh.test")] }),
    ],
    state({
      subscriptions: [subscription("9001", "1"), subscription("9001", "2")],
      contacts: [holder],
      picHolders: [{ mappingId: "802", contactId: "402", contactName: "Franchise PIC", franchiseId: "9001", outletId: null }],
    }),
    OPTIONS
  )
  assert.deepEqual(plan.franchises[0].ops.filter((op) => op.kind === "designate" || op.kind === "create_contact"), [])
  assert.match(plan.rows[0].warnings.join(" "), /Franchise PIC is the renewal PIC for the whole franchise; the book names one@contoh.test/)
})

test("a contact mapped franchise-wide is not designated for one outlet through that mapping", () => {
  const wide: ContactSnapshot = {
    id: "403",
    name: "Wide Contact",
    email: "wide@contoh.test",
    phones: [],
    channels: [{ channel: "email", isEnabled: true }],
    mappings: [{ id: "803", franchiseId: "9001", outletId: null, isRenewalPic: false, isRenewalCc: false }],
  }
  const plan = planBookImport(
    [
      row({ fid: "9001", oid: "1", people: [person(1, "wide@contoh.test")] }),
      row({ fid: "9001", oid: "2", people: [person(1, "two@contoh.test")] }),
    ],
    state({ subscriptions: [subscription("9001", "1"), subscription("9001", "2")], contacts: [wide] }),
    OPTIONS
  )
  const designations = plan.franchises[0].ops.filter((op) => op.kind === "designate")
  assert.ok(designations.every((op) => op.kind === "designate" && op.mappingId !== "803"), "803 would cover every outlet")
  assert.match(plan.rows[0].warnings.join(" "), /Wide Contact is mapped to the whole franchise in Contacts/)
})

test("the same PIC on every outlet is franchise-wide; different PICs are per outlet", () => {
  const shared = planBookImport(
    [row({ fid: "9001", oid: "1" }), row({ fid: "9001", oid: "2" })],
    state({ subscriptions: [subscription("9001", "1"), subscription("9001", "2")] }),
    OPTIONS
  )
  const sharedMappings = shared.franchises[0].ops.filter((op) => op.kind === "add_mapping")
  assert.deepEqual(sharedMappings.map((op) => op.kind === "add_mapping" && op.outletId), [null])

  const split = planBookImport(
    [
      row({ fid: "9001", oid: "1", people: [person(1, "one@contoh.test")] }),
      row({ fid: "9001", oid: "2", people: [person(1, "two@contoh.test")] }),
    ],
    state({ subscriptions: [subscription("9001", "1"), subscription("9001", "2")] }),
    OPTIONS
  )
  const splitMappings = split.franchises[0].ops.filter((op) => op.kind === "add_mapping")
  assert.deepEqual(splitMappings.map((op) => op.kind === "add_mapping" && op.outletId), ["1", "2"])
})

test("billing profiles: a kept address that differs only in formatting is not reported; a real difference is", () => {
  const bukku: ProfileSnapshot = {
    franchiseId: "9001",
    legalName: "CONTOH KOPI SDN BHD",
    registrationNo: "202001000101",
    regNoType: "BRN",
    oldRegistrationNo: null,
    tin: "C12345678901",
    sstNo: null,
    street: "No. 1 Jalan Contoh 2",
    city: "Kajang",
    postcode: "43000",
    state: "Selangor",
    source: "bukku",
    matchStatus: "confirmed",
  }
  const withStreet = (street: string) => {
    const base = row({ fid: "9001", oid: "1" })
    return { ...base, billing: { ...base.billing, street } }
  }
  const run = (street: string) =>
    planBookImport([withStreet(street)], state({ subscriptions: [subscription("9001", "1")], profiles: [bukku] }), OPTIONS)

  for (const street of [
    "NO 1, JALAN CONTOH 2\n43000 KAJANG\nSELANGOR",
    "No.1,  Jalan Contoh 2, 43000 Kajang, Selangor Darul Ehsan, Malaysia",
    "no 1 jalan contoh 2",
  ]) {
    const plan = run(street)
    assert.doesNotMatch(plan.rows[0].warnings.join(" "), /billing address/, street)
    assert.equal(plan.franchises[0].ops.some((op) => op.kind === "write_profile"), false, street)
    assert.equal(
      buildImportSummary(plan.rows).find((group) => group.key === "info")?.items.length,
      0,
      `${street}: nothing kept to report`
    )
  }

  for (const street of [
    "NO 3, JALAN CONTOH 2\n43000 KAJANG\nSELANGOR",
    "NO 1, JALAN CONTOH 2\n43200 CHERAS\nSELANGOR",
    "NO 1, JALAN LAIN\n43000 KAJANG",
  ]) {
    const plan = run(street)
    assert.match(plan.rows[0].warnings.join(" "), /linked to Bukku, so SIMS was kept for billing address "No\. 1 Jalan Contoh 2"/, street)
    assert.deepEqual(
      buildImportSummary(plan.rows).find((group) => group.key === "info")?.items.map((entry) => entry.label),
      ["SIMS kept over the book: billing profile"],
      street
    )
  }
})

test("billing profiles: the book's own is kept current; manual, Bukku and confirmed ones are only filled", () => {
  const profile = (overrides: Partial<ProfileSnapshot>): ProfileSnapshot => ({
    franchiseId: "9001",
    legalName: "OLD NAME SDN BHD",
    registrationNo: null,
    regNoType: null,
    oldRegistrationNo: null,
    tin: null,
    sstNo: null,
    street: null,
    postcode: null,
    state: null,
    source: "renewal_book",
    matchStatus: "auto",
    ...overrides,
  })
  const subs = { subscriptions: [subscription("9001", "1"), subscription("9001", "2")] }
  const writes = (plan: ReturnType<typeof planBookImport>) => plan.franchises[0].ops.filter((op) => op.kind === "write_profile")

  const disagree = planBookImport(
    [
      row({ fid: "9001", oid: "1" }),
      row({ fid: "9001", oid: "2", billing: { ...row({ fid: "x", oid: "x" }).billing, tin: "C99999999999" } }),
    ],
    state(subs),
    OPTIONS
  )
  assert.equal(writes(disagree).length, 0)
  assert.match(disagree.rows[0].warnings.join(" "), /disagree on TIN/)

  const rows = [row({ fid: "9001", oid: "1" })]
  const kept = [
    { snapshot: profile({ source: "manual", matchStatus: "manual" }), who: /entered by hand/ },
    { snapshot: profile({ source: "bukku", matchStatus: "confirmed" }), who: /linked to Bukku/ },
    { snapshot: profile({ matchStatus: "confirmed" }), who: /confirmed by staff/ },
  ]
  for (const { snapshot, who } of kept) {
    const plan = planBookImport(rows, state({ ...subs, profiles: [snapshot] }), OPTIONS)
    const [write] = writes(plan)
    assert.equal(write?.kind === "write_profile" && write.mode, "fill")
    assert.ok(write?.kind === "write_profile" && !("legalName" in write.fields), "the name staff set is kept")
    assert.deepEqual(write?.kind === "write_profile" && Object.keys(write.fields).sort(), [
      "postcode",
      "regNoType",
      "registrationNo",
      "state",
      "street",
      "tin",
    ])
    const warning = plan.rows[0].warnings.join(" ")
    assert.match(warning, who)
    assert.match(warning, /SIMS was kept for company name "OLD NAME SDN BHD" \(the book says "CONTOH KOPI SDN BHD"\)/)
  }

  // Nothing empty to fill: no write, only the report.
  const full = profile({
    source: "manual",
    matchStatus: "manual",
    registrationNo: "201901000005",
    tin: "C00000000001",
    street: "NO 9, JALAN LAIN",
  })
  const nothing = planBookImport(rows, state({ ...subs, profiles: [full] }), OPTIONS)
  assert.equal(writes(nothing).length, 0)
  assert.match(nothing.rows[0].warnings.join(" "), /TIN "C00000000001" \(the book says "C12345678901"\)/)

  const ours = planBookImport(rows, state({ ...subs, profiles: [profile({})] }), OPTIONS)
  const [update] = writes(ours)
  assert.equal(update?.effect, "update")
  assert.equal(update?.kind === "write_profile" && update.mode, "update")
  assert.match(update?.summary ?? "", /company name, registration no, TIN, billing address/)

  // A blank in the book never clears what the profile holds.
  const blankTin = planBookImport(
    [row({ fid: "9001", oid: "1", billing: { ...row({ fid: "x", oid: "x" }).billing, tin: null } })],
    state({ ...subs, profiles: [profile({ tin: "C11111111111" })] }),
    OPTIONS
  )
  const [blankWrite] = writes(blankTin)
  assert.ok(blankWrite?.kind === "write_profile" && !("tin" in blankWrite.fields))

  // A new profile carries only the fields the book has.
  const fresh = planBookImport(rows, state(subs), OPTIONS)
  const [create] = writes(fresh)
  assert.equal(create?.kind === "write_profile" && create.mode, "create")
  assert.ok(create?.kind === "write_profile" && !("sstNo" in create.fields) && !("state" in create.fields))
})

test("summarizeOutcomes turns a rolled-back franchise's rows into errors", () => {
  const rows = [row({ fid: "9001", oid: "1" }), row({ fid: "9002", oid: "1" })]
  const work = new WorkingState(state({ subscriptions: [subscription("9001", "1"), subscription("9002", "1")] }))
  const { groups, rejected } = resolveBookRows(rows, work)
  const plans = groups.map((group) => planFranchise(group, work, OPTIONS))
  const result = summarizeOutcomes(rows, rejected, plans, new Map([["9001", "Deadlock found"]]))
  assert.equal(result.rows[0].status, "error")
  assert.deepEqual(result.rows[0].errors, ["Not saved: Deadlock found"])
  assert.deepEqual(result.rows[0].changes, [])
  assert.equal(result.rows[1].status, "create")
  assert.equal(result.counts.contactsCreated, 1, "only the saved franchise counts")
})

test("approvals: every price over the threshold is listed, and off-catalog prices are listed for information", () => {
  const rows = [
    row({ fid: "9001", oid: "1", priceMinor: 100000 }),
    row({ fid: "9002", oid: "1", priceMinor: 90000 }),
    row({ fid: "9003", oid: "1", priceMinor: 125000 }),
  ]
  const snapshot = () =>
    state({ subscriptions: [subscription("9001", "1", { outletName: "Contoh Kajang" }), subscription("9002", "1"), subscription("9003", "1")] })

  const dry = planBookImport(rows, snapshot(), OPTIONS)
  assert.equal(dry.approvals.length, 2, "RM 1,250 is within 15% of RM 1,200")
  const [first, second] = dry.approvals
  assert.deepEqual(first, {
    franchiseId: "9001",
    outletId: null,
    outletName: null,
    planName: "Essential",
    term: "annually",
    catalogMinor: 120000,
    agreedMinor: 100000,
    variancePercent: -16.7,
    rows: [rows[0].rowNumber],
  })
  assert.equal(second.variancePercent, -25)

  const agreed = buildImportSummary(dry.rows)
    .find((group) => group.key === "info")
    ?.items.find((item) => item.code === "agreed_price")
  assert.deepEqual(agreed?.rows, [
    {
      rowNumber: rows[0].rowNumber,
      fid: "9001",
      oid: "1",
      price: { planName: "Essential", catalogMinor: 120000, bookMinor: 100000, variancePercent: -16.7, overThreshold: true },
    },
    {
      rowNumber: rows[1].rowNumber,
      fid: "9002",
      oid: "1",
      price: { planName: "Essential", catalogMinor: 120000, bookMinor: 90000, variancePercent: -25, overThreshold: true },
    },
    {
      rowNumber: rows[2].rowNumber,
      fid: "9003",
      oid: "1",
      price: { planName: "Essential", catalogMinor: 120000, bookMinor: 125000, variancePercent: 4.2, overThreshold: false },
    },
  ])

  // Per-outlet approvals name the outlet.
  const perOutlet = planBookImport(
    [row({ fid: "9001", oid: "1", priceMinor: 100000 }), row({ fid: "9001", oid: "2", priceMinor: 90000 })],
    state({ subscriptions: [subscription("9001", "1", { outletName: "Contoh Kajang" }), subscription("9001", "2")] }),
    OPTIONS
  )
  assert.deepEqual(
    perOutlet.approvals.map((approval) => [approval.outletId, approval.outletName]),
    [
      ["1", "Contoh Kajang"],
      ["2", "Outlet 2"],
    ]
  )
})

test("countSavedRows counts what an interrupted run saved", () => {
  const counts = countSavedRows([
    { rowNumber: 3, fid: "9001", oid: "1", outletName: null, status: "create", changes: [], warnings: ["w"], errors: [], expiryMismatch: true },
    { rowNumber: 4, fid: "9001", oid: "2", outletName: null, status: "unchanged", changes: [], warnings: [], errors: [], expiryMismatch: false },
    { rowNumber: 5, fid: "9002", oid: "1", outletName: null, status: "error", changes: [], warnings: [], errors: ["e"], expiryMismatch: false },
  ])
  assert.equal(counts.rows, 3)
  assert.equal(counts.franchises, 2)
  assert.deepEqual([counts.create, counts.update, counts.unchanged, counts.error, counts.warning, counts.expiryMismatches], [1, 0, 1, 1, 1, 1])
})
