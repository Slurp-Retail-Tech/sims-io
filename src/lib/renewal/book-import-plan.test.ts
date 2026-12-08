import assert from "node:assert/strict"
import test from "node:test"

import { BOOK_HOLD_PREFIX } from "./book-import-parse.ts"
import type { BookFlags, BookPerson, ParsedBookRow } from "./book-import-parse.ts"
import {
  IMPORT_REASON_PREFIX,
  WorkingState,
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
  thresholdPercent: 15,
  importDate: "2026-12-08",
}

const ACTIVE: BookFlags = { billedBy: "slurp", resellerName: null, isActive: true, hold: { kind: "clear" } }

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
    shipToAddress: null,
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
    assert.equal(assignment.overrideReason, null)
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
    row({ fid: "9003", oid: "1", people: [person(1, "shared@books.test")], flags: { ...ACTIVE, billedBy: "reseller", resellerName: "CONTOH RESELLER" } }),
  ]
  const snapshot = state({
    subscriptions: [subscription("9001", "1"), subscription("9001", "2"), subscription("9002", "1"), subscription("9003", "1")],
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

  const pending: AssignmentSnapshot = {
    id: "501",
    planId: "11",
    scope: "franchise",
    franchiseId: "9001",
    outletId: null,
    term: "annually",
    overrideAnnuallyMinor: 100000,
    overrideBiAnnuallyMinor: null,
    approvalStatus: "pending",
    overrideReason: `${IMPORT_REASON_PREFIX} 2026-12-01`,
  }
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

test("a different existing assignment is replaced, and an outlet's own one ends under a franchise price", () => {
  const franchiseWide: AssignmentSnapshot = {
    id: "601",
    planId: "12",
    scope: "franchise",
    franchiseId: "9001",
    outletId: null,
    term: "annually",
    overrideAnnuallyMinor: null,
    overrideBiAnnuallyMinor: null,
    approvalStatus: "not_required",
    overrideReason: null,
  }
  const outletOwn: AssignmentSnapshot = { ...franchiseWide, id: "602", scope: "outlet", outletId: "2", planId: "11", overrideAnnuallyMinor: 90000 }
  const plan = planBookImport(
    [row({ fid: "9001", oid: "1" }), row({ fid: "9001", oid: "2" })],
    state({ subscriptions: [subscription("9001", "1"), subscription("9001", "2")], assignments: [franchiseWide, outletOwn] }),
    OPTIONS
  )
  const ops = plan.franchises[0].ops.filter((op) => op.kind.endsWith("assignment"))
  assert.deepEqual(kinds(ops), ["create_assignment", "deactivate_assignment"])
  assert.equal(ops[0].effect, "update", "it supersedes the franchise's old plan")
  assert.equal(ops[1].kind === "deactivate_assignment" && ops[1].assignmentId, "602")
})

test("the franchise price warns about SIMS outlets the book does not list", () => {
  const plan = planBookImport(
    [row({ fid: "9001", oid: "1" })],
    state({ subscriptions: [subscription("9001", "1"), subscription("9001", "7"), subscription("9001", "8", { isActive: false })] }),
    OPTIONS
  )
  assert.match(plan.rows[0].warnings.join(" "), /also applies to 1 outlet in SIMS .*OID 7\)/)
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

test("a book FID that is the merchant's fid resolves through the alias", () => {
  const plan = planBookImport(
    [row({ fid: "F-12", oid: "1" })],
    state({ subscriptions: [subscription("9001", "1")], franchiseAliases: new Map([["F-12", "9001"]]) }),
    OPTIONS
  )
  assert.equal(plan.rows[0].status, "create")
  assert.equal(plan.franchises[0].franchiseKey, "9001")
})

test("outlet flags follow Branch and Status, and staff holds are never lifted", () => {
  const rows = [
    row({ fid: "9001", oid: "1", flags: { ...ACTIVE, billedBy: "reseller", resellerName: "CONTOH RESELLER" } }),
    row({ fid: "9002", oid: "1", flags: { ...ACTIVE, isActive: false, hold: { kind: "keep" } } }),
    row({ fid: "9003", oid: "1", flags: { ...ACTIVE, hold: { kind: "set", reason: `${BOOK_HOLD_PREFIX}Freeze Acc/Temp Closed` } } }),
    row({ fid: "9004", oid: "1" }),
    row({ fid: "9005", oid: "1" }),
    row({ fid: "9006", oid: "1", shipToAddress: "LOT 5, PASAR UJI" }),
  ]
  const plan = planBookImport(
    rows,
    state({
      subscriptions: [
        subscription("9001", "1"),
        subscription("9002", "1"),
        subscription("9003", "1"),
        subscription("9004", "1", { billingHold: true, holdReason: `${BOOK_HOLD_PREFIX}MIA` }),
        subscription("9005", "1", { billingHold: true, holdReason: "Disputed invoice" }),
        subscription("9006", "1"),
      ],
    }),
    OPTIONS
  )
  const updates = plan.franchises.map((franchise) => franchise.ops.find((op) => op.kind === "update_subscription"))
  assert.deepEqual(updates[0]?.kind === "update_subscription" && updates[0].changes, { billedBy: "reseller", resellerName: "CONTOH RESELLER" })
  assert.deepEqual(updates[1]?.kind === "update_subscription" && updates[1].changes, { isActive: false })
  assert.deepEqual(updates[2]?.kind === "update_subscription" && updates[2].changes, {
    billingHold: true,
    holdReason: `${BOOK_HOLD_PREFIX}Freeze Acc/Temp Closed`,
  })
  assert.deepEqual(updates[3]?.kind === "update_subscription" && updates[3].changes, { billingHold: false, holdReason: null })
  assert.equal(updates[4], undefined)
  assert.match(plan.rows[4].warnings.join(" "), /Disputed invoice/)
  assert.deepEqual(updates[5]?.kind === "update_subscription" && updates[5].changes, { shipToAddress: "LOT 5, PASAR UJI" })

  // Reseller-billed and inactive outlets get no price, PIC or profile from the import.
  assert.deepEqual(kinds(plan.franchises[0].ops), ["update_subscription"])
  assert.deepEqual(kinds(plan.franchises[1].ops), ["update_subscription"])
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

test("billing profiles: disagreeing rows, hand-entered and Bukku profiles are left alone", () => {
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

  const disagree = planBookImport(
    [
      row({ fid: "9001", oid: "1" }),
      row({ fid: "9001", oid: "2", billing: { ...row({ fid: "x", oid: "x" }).billing, tin: "C99999999999" } }),
    ],
    state(subs),
    OPTIONS
  )
  assert.equal(disagree.franchises[0].ops.filter((op) => op.kind === "write_profile").length, 0)
  assert.match(disagree.rows[0].warnings.join(" "), /disagree on TIN/)

  const rows = [row({ fid: "9001", oid: "1" })]
  const manual = planBookImport(rows, state({ ...subs, profiles: [profile({ source: "manual", matchStatus: "manual" })] }), OPTIONS)
  assert.equal(manual.franchises[0].ops.filter((op) => op.kind === "write_profile").length, 0)
  assert.match(manual.rows[0].warnings.join(" "), /entered by hand/)

  const bukku = planBookImport(rows, state({ ...subs, profiles: [profile({ source: "bukku", matchStatus: "confirmed" })] }), OPTIONS)
  assert.equal(bukku.franchises[0].ops.filter((op) => op.kind === "write_profile").length, 0)
  assert.match(bukku.rows[0].warnings.join(" "), /linked to Bukku/)

  const ours = planBookImport(rows, state({ ...subs, profiles: [profile({})] }), OPTIONS)
  const write = ours.franchises[0].ops.find((op) => op.kind === "write_profile")
  assert.equal(write?.effect, "update")
  assert.match(write?.summary ?? "", /company name, registration no, TIN, billing address/)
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
    value: { planByTier: { essential: "11" }, defaultPlanId: "12", approvePrices: true },
  })
  assert.deepEqual(parseImportOptionsInput({ approvePrices: "yes" }), {
    ok: true,
    value: { planByTier: {}, defaultPlanId: null, approvePrices: false },
  })
  assert.equal(parseImportOptionsInput(null).ok, false)
  assert.equal(parseImportOptionsInput([]).ok, false)
  assert.equal(parseImportOptionsInput({ defaultPlanId: "1 OR 1=1" }).ok, false)
  assert.equal(parseImportOptionsInput({ defaultPlanId: 12 }).ok, false)
  assert.equal(parseImportOptionsInput({ planByTier: { gold: "11" } }).ok, false)
  assert.equal(parseImportOptionsInput({ planByTier: { meal: "x" } }).ok, false)
  assert.equal(parseImportOptionsInput({ planByTier: [] }).ok, false)
})
