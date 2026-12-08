import assert from "node:assert/strict"
import test from "node:test"

import { BOOK_HOLD_PREFIX } from "./book-import-parse.ts"
import type { BookFlags, BookPerson, ParsedBookRow } from "./book-import-parse.ts"
import {
  IMPORT_REASON_PREFIX,
  WorkingState,
  approvalKey,
  buildFranchiseAliases,
  countSavedRows,
  defaultPlanByTier,
  parseImportOptionsInput,
  planBookImport,
  planFranchise,
  resolveBookRows,
  summarizeOutcomes,
  validateImportOptions,
} from "./book-import-plan.ts"
import type {
  AssignmentSnapshot,
  BookImportOptions,
  BookImportState,
  ContactSnapshot,
  PlannedOp,
  ProfileSnapshot,
  SubscriptionSnapshot,
} from "./book-import-plan.ts"

// Every company, person, number and address below is invented.

const ESSENTIAL = { id: "11", name: "Essential", licensePlan: "essential", priceAnnuallyMinor: 120000, priceBiAnnuallyMinor: 66000 }
const MEAL = { id: "12", name: "Meal", licensePlan: "meal", priceAnnuallyMinor: 120000, priceBiAnnuallyMinor: null }

const OPTIONS: BookImportOptions = {
  planByTier: { essential: "11", meal: "12" },
  defaultPlanId: "11",
  approvePrices: false,
  approvedKeys: null,
  fileSha256: "a".repeat(64),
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
    tier: "essential",
    unknownTier: null,
    priceMinor: 120000,
    flags: ACTIVE,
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
    assert.equal(assignment.overrideReason, `${IMPORT_REASON_PREFIX} 2026-12-08`, "marks it as the import's, so a later import may supersede it")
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
  const { first, second } = planTwice(rows, snapshot, { ...OPTIONS, approvePrices: true })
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
    assert.equal(half.approve, false)
  }
  assert.equal(differ.counts.assignmentsNeedingApproval, 1)
})

test("approve imported prices: new overrides are approved on creation, and earlier imported ones too", () => {
  const rows = [row({ fid: "9001", oid: "1", priceMinor: 100000 })]
  const fresh = planBookImport(rows, state({ subscriptions: [subscription("9001", "1")] }), { ...OPTIONS, approvePrices: true })
  const created = fresh.franchises[0].ops[0]
  assert.equal(created.kind === "create_assignment" && created.approve, true)
  assert.equal(fresh.counts.assignmentsApproved, 1)
  assert.equal(fresh.counts.assignmentsNeedingApproval, 0)

  const pending = assignment({
    id: "501",
    overrideAnnuallyMinor: 100000,
    approvalStatus: "pending",
    overrideReason: `${IMPORT_REASON_PREFIX} 2026-12-01`,
  })
  const later = planBookImport(rows, state({ subscriptions: [subscription("9001", "1")], assignments: [pending] }), {
    ...OPTIONS,
    approvePrices: true,
  })
  assert.deepEqual(
    later.franchises[0].ops.filter((op) => op.kind.endsWith("assignment")).map((op) => op.kind),
    ["approve_assignment"]
  )

  const notOurs = planBookImport(
    rows,
    state({ subscriptions: [subscription("9001", "1")], assignments: [{ ...pending, overrideReason: "Agreed by sales" }] }),
    { ...OPTIONS, approvePrices: true }
  )
  assert.equal(notOurs.franchises[0].ops.filter((op) => op.kind.endsWith("assignment")).length, 0)
  assert.match(notOurs.rows[0].warnings.join(" "), /still waiting for approval/)

  const rejected = planBookImport(
    rows,
    state({ subscriptions: [subscription("9001", "1")], assignments: [{ ...pending, approvalStatus: "rejected" }] }),
    OPTIONS
  )
  assert.equal(rejected.franchises[0].ops.filter((op) => op.kind.endsWith("assignment")).length, 0)
  assert.match(rejected.rows[0].warnings.join(" "), /rejected before/)
})

test("an earlier imported assignment is superseded, and an outlet's own imported one ends under a franchise price", () => {
  const imported = `${IMPORT_REASON_PREFIX} 2026-11-01`
  const franchiseWide = assignment({ id: "601", planId: "12", planName: "Meal", overrideReason: imported })
  const outletOwn = assignment({ id: "602", scope: "outlet", outletId: "2", overrideAnnuallyMinor: 90000, overrideReason: imported })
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
          approvalStatus: created.needsApproval ? "pending" : "not_required",
          overrideReason: created.overrideReason,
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
  assert.deepEqual(changes(1), { isActive: false })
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
    assert.deepEqual(update?.kind === "update_subscription" && update.changes, { isActive: false }, status)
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

test("plan lookup: tiers, the default plan, unknown tiers, a missing price or term price", () => {
  const rows = [
    row({ fid: "9001", oid: "1", tier: null, unknownTier: "Snack" }),
    row({ fid: "9002", oid: "1", tier: null }),
    row({ fid: "9003", oid: "1", priceMinor: null }),
    row({ fid: "9004", oid: "1", tier: "meal", term: "bi_annually" }),
    row({ fid: "9005", oid: "1", tier: "premium" }),
  ]
  const plan = planBookImport(rows, state({ subscriptions: rows.map((entry) => subscription(entry.fid, "1")) }), OPTIONS)
  const planIds = plan.franchises.map((franchise) => {
    const op = franchise.ops.find((entry) => entry.kind === "create_assignment")
    return op?.kind === "create_assignment" ? op.planId : null
  })
  assert.deepEqual(planIds, ["11", "11", null, null, "11"])
  assert.match(plan.rows[0].warnings.join(" "), /"Snack" is not a SIMS licence plan/)
  assert.deepEqual(plan.rows[1].warnings, [])
  assert.match(plan.rows[2].warnings.join(" "), /No price in the book/)
  assert.match(plan.rows[3].warnings.join(" "), /Meal has no 6 months price/)
  assert.match(plan.rows[4].warnings.join(" "), /No plan was chosen for the premium tier/)

  const noDefault = planBookImport([rows[1]], state({ subscriptions: [subscription("9002", "1")] }), { ...OPTIONS, defaultPlanId: null })
  assert.match(noDefault.rows[0].warnings.join(" "), /No default plan was chosen/)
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

test("options: defaults per tier, and choices checked against the catalog", () => {
  assert.deepEqual(defaultPlanByTier([ESSENTIAL, MEAL, { ...MEAL, id: "13" }]), { essential: "11" })
  assert.deepEqual(validateImportOptions({ planByTier: { essential: "11" }, defaultPlanId: "11" }, [ESSENTIAL]), [])
  assert.deepEqual(validateImportOptions({ planByTier: { meal: "11" }, defaultPlanId: "99" }, [ESSENTIAL]), [
    "The default plan is not an active plan in the catalog.",
    "Essential is a essential plan, so it cannot price meal outlets.",
  ])
})

test("options from the request: digit ids only, known tiers only, approve only when true", () => {
  assert.deepEqual(parseImportOptionsInput({ planByTier: { essential: "11", meal: "" }, defaultPlanId: "12", approvePrices: true }), {
    ok: true,
    value: { planByTier: { essential: "11" }, defaultPlanId: "12", approvePrices: true, approvedKeys: null },
  })
  assert.deepEqual(parseImportOptionsInput({ approvePrices: "yes" }), {
    ok: true,
    value: { planByTier: {}, defaultPlanId: null, approvePrices: false, approvedKeys: null },
  })
  const keyed = parseImportOptionsInput({ approvePrices: true, approvedKeys: ["k1", "k2"] })
  assert.deepEqual(keyed.ok && keyed.value.approvedKeys, ["k1", "k2"])
  assert.equal(parseImportOptionsInput({ approvedKeys: "k1" }).ok, false)
  assert.equal(parseImportOptionsInput({ approvedKeys: [1] }).ok, false)
  assert.equal(parseImportOptionsInput({ approvedKeys: [""] }).ok, false)
  assert.equal(parseImportOptionsInput({ approvedKeys: ["x".repeat(401)] }).ok, false)
  assert.equal(parseImportOptionsInput({ approvedKeys: Array.from({ length: 5001 }, (_, index) => `k${index}`) }).ok, false)
  assert.equal(parseImportOptionsInput(null).ok, false)
  assert.equal(parseImportOptionsInput([]).ok, false)
  assert.equal(parseImportOptionsInput({ defaultPlanId: "1 OR 1=1" }).ok, false)
  assert.equal(parseImportOptionsInput({ defaultPlanId: 12 }).ok, false)
  assert.equal(parseImportOptionsInput({ planByTier: { gold: "11" } }).ok, false)
  assert.equal(parseImportOptionsInput({ planByTier: { meal: "x" } }).ok, false)
  assert.equal(parseImportOptionsInput({ planByTier: [] }).ok, false)
})

test("approvals: the dry run lists each price to approve; commit approves only the reviewed keys", () => {
  const rows = [row({ fid: "9001", oid: "1", priceMinor: 100000 }), row({ fid: "9002", oid: "1", priceMinor: 90000 })]
  const snapshot = () => state({ subscriptions: [subscription("9001", "1", { outletName: "Contoh Kajang" }), subscription("9002", "1")] })

  const dry = planBookImport(rows, snapshot(), { ...OPTIONS, approvePrices: true })
  assert.equal(dry.approvals.length, 2)
  const [first, second] = dry.approvals
  assert.deepEqual(
    { ...first, key: undefined },
    {
      key: undefined,
      franchiseId: "9001",
      outletId: null,
      outletName: null,
      planName: "Essential",
      term: "annually",
      catalogMinor: 120000,
      agreedMinor: 100000,
      variancePercent: -16.7,
      rows: [rows[0].rowNumber],
    }
  )
  assert.equal(first.key, approvalKey("a".repeat(64), "9001", null, { planId: "11", term: "annually", priceMinor: 100000 }))
  assert.equal(second.variancePercent, -25)

  // Nothing listed without the box ticked.
  assert.equal(planBookImport(rows, snapshot(), OPTIONS).approvals.length, 0)

  // Commit with only the first key: the second waits for approval.
  const commit = planBookImport(rows, snapshot(), { ...OPTIONS, approvePrices: true, approvedKeys: new Set([first.key]) })
  const approved = commit.franchises.map((franchise) => {
    const op = franchise.ops.find((entry) => entry.kind === "create_assignment")
    return op?.kind === "create_assignment" ? op.approve : null
  })
  assert.deepEqual(approved, [true, false])
  assert.match(commit.rows[1].warnings.join(" "), /was not in the approvals you reviewed, so it waits for approval/)
  assert.equal(commit.counts.assignmentsApproved, 1)
  assert.equal(commit.counts.assignmentsNeedingApproval, 1)

  // A key from another file approves nothing.
  const otherFile = planBookImport(rows, snapshot(), {
    ...OPTIONS,
    approvePrices: true,
    fileSha256: "b".repeat(64),
    approvedKeys: new Set(dry.approvals.map((approval) => approval.key)),
  })
  assert.equal(otherFile.counts.assignmentsApproved, 0)

  // Per-outlet approvals name the outlet.
  const perOutlet = planBookImport(
    [row({ fid: "9001", oid: "1", priceMinor: 100000 }), row({ fid: "9001", oid: "2", priceMinor: 90000 })],
    state({ subscriptions: [subscription("9001", "1", { outletName: "Contoh Kajang" }), subscription("9001", "2")] }),
    { ...OPTIONS, approvePrices: true }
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
