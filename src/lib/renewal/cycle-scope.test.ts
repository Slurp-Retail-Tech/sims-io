import assert from "node:assert/strict"
import test from "node:test"

import {
  cycleSkipReason,
  describeCycleScope,
  franchiseKey,
  isFranchiseInScope,
  isInCycleScope,
  isScopeActive,
  parseScopeFranchiseIds,
  planMissingExpiryEntries,
  resolveScopeFranchiseKeys,
  splitForCycle,
  UNSCOPED,
  validateScopeInput,
} from "./cycle-scope.ts"
import type { CycleScope, ScopeFieldError, ScopedSubscription } from "./cycle-scope.ts"

function sub(overrides: Partial<ScopedSubscription & { outletId: string }> = {}): ScopedSubscription & { outletId: string } {
  return {
    franchiseId: "501",
    outletId: "3",
    validUntilDate: "2027-02-10",
    billedBy: "slurp",
    billingHold: false,
    ...overrides,
  }
}

const FROM_FEB: CycleScope = { expiryFrom: "2027-02-01", franchiseIds: [] }

// ---------------------------------------------------------------------------
// The scope itself
// ---------------------------------------------------------------------------

test("an empty scope admits every outlet, which is how the cycle ran before", () => {
  assert.equal(isScopeActive(UNSCOPED), false)
  assert.equal(isInCycleScope(sub({ validUntilDate: "2020-01-01" }), UNSCOPED), true)
  assert.equal(cycleSkipReason(sub(), UNSCOPED), null)
})

test("the date half admits expiries on or after the date and refuses earlier ones", () => {
  assert.equal(isInCycleScope(sub({ validUntilDate: "2027-02-01" }), FROM_FEB), true, "on the date")
  assert.equal(isInCycleScope(sub({ validUntilDate: "2027-03-15" }), FROM_FEB), true, "after")
  assert.equal(isInCycleScope(sub({ validUntilDate: "2027-01-31" }), FROM_FEB), false, "the day before")
})

test("the date half compares the date of a DATETIME value", () => {
  assert.equal(isInCycleScope(sub({ validUntilDate: "2027-02-01 00:00:00.000" }), FROM_FEB), true)
})

test("the franchise half admits only listed franchises, and an empty list admits all", () => {
  const scope: CycleScope = { expiryFrom: null, franchiseIds: ["501", "777"] }
  assert.equal(isInCycleScope(sub({ franchiseId: "501" }), scope), true)
  assert.equal(isInCycleScope(sub({ franchiseId: "999" }), scope), false)
  assert.equal(isInCycleScope(sub({ franchiseId: "999" }), FROM_FEB), true)
})

test("both halves must hold when both are set", () => {
  const scope: CycleScope = { expiryFrom: "2027-02-01", franchiseIds: ["501"] }
  assert.equal(isInCycleScope(sub({ franchiseId: "501", validUntilDate: "2027-02-02" }), scope), true)
  assert.equal(isInCycleScope(sub({ franchiseId: "501", validUntilDate: "2027-01-02" }), scope), false)
  assert.equal(isInCycleScope(sub({ franchiseId: "502", validUntilDate: "2027-02-02" }), scope), false)
})

test("an outlet with no expiry passes the date half but not a franchise it is not in", () => {
  assert.equal(isInCycleScope(sub({ validUntilDate: null }), FROM_FEB), true)
  assert.equal(isInCycleScope(sub({ validUntilDate: null, franchiseId: "9" }), { expiryFrom: null, franchiseIds: ["501"] }), false)
})

test("a listed FID admits the franchise filed under its POS id, and the other way round", () => {
  const scope: CycleScope = { expiryFrom: null, franchiseIds: ["F-12"] }
  const keys = resolveScopeFranchiseKeys(scope, [
    { externalId: "501", fid: "F-12" },
    { externalId: "502", fid: "F-13" },
  ])
  assert.equal(isInCycleScope(sub({ franchiseId: "501" }), scope, keys), true)
  assert.equal(isInCycleScope(sub({ franchiseId: "502" }), scope, keys), false)

  const byId = resolveScopeFranchiseKeys({ expiryFrom: null, franchiseIds: ["502"] }, [{ externalId: "502", fid: "F-13" }])
  assert.deepEqual([...byId].sort(), ["502", "F-13", "f-13"])
})

test("matches franchise ids as trimmed strings without regard to case, whether typed or stored as numbers", () => {
  assert.equal(franchiseKey(" F-12 "), "f-12")
  assert.equal(franchiseKey(501), "501")

  // The list holds a number, the subscription a string, and the other way round.
  const numeric: CycleScope = { expiryFrom: null, franchiseIds: [501 as unknown as string] }
  assert.equal(isFranchiseInScope("501", numeric), true)
  assert.equal(isFranchiseInScope(" 501 ", { expiryFrom: null, franchiseIds: ["501"] }), true)
  assert.equal(isFranchiseInScope(501, { expiryFrom: null, franchiseIds: ["501"] }), true)

  // A differently cased FID is found by SQL (case-insensitive) and now widened in JS too.
  const scope: CycleScope = { expiryFrom: null, franchiseIds: ["f-12"] }
  const keys = resolveScopeFranchiseKeys(scope, [{ externalId: 501 as unknown as string, fid: "F-12" }])
  assert.equal(isInCycleScope(sub({ franchiseId: "501" }), scope, keys), true)
  assert.equal(isInCycleScope(sub({ franchiseId: "F-12" }), scope, keys), true)
  assert.equal(isInCycleScope(sub({ franchiseId: "502" }), scope, keys), false)
  assert.ok(keys.has("F-12") && keys.has("501"), "keeps the spellings for SQL IN lists")
})

test("de-duplicates typed and stored ids by the same rule, keeping the first spelling", () => {
  const errors: ScopeFieldError[] = []
  assert.deepEqual(validateScopeInput({ franchiseIds: "F-12, f-12 ,501" }, errors).franchiseIds, ["F-12", "501"])
  assert.deepEqual(validateScopeInput({ franchiseIds: [501, "501", " 501 "] }, errors).franchiseIds, ["501"])
  assert.deepEqual(errors, [])
  assert.deepEqual(parseScopeFranchiseIds([501, "501", "F-12", "f-12", { a: 1 }, null]), ["501", "F-12"])
})

// ---------------------------------------------------------------------------
// What the cycle skips
// ---------------------------------------------------------------------------

test("skips reseller-billed and held outlets before the scope, naming the reason a person acts on", () => {
  assert.equal(cycleSkipReason(sub({ billedBy: "reseller", validUntilDate: "2020-01-01" }), FROM_FEB), "reseller_billed")
  assert.equal(cycleSkipReason(sub({ billingHold: true, validUntilDate: "2020-01-01" }), FROM_FEB), "billing_hold")
  assert.equal(cycleSkipReason(sub({ validUntilDate: "2027-01-01" }), FROM_FEB), "out_of_scope")
  assert.equal(cycleSkipReason(sub(), FROM_FEB), null)
})

test("splits loaded subscriptions into processed and skipped, keeping every row", () => {
  const rows = [
    sub({ outletId: "1" }),
    sub({ outletId: "2", validUntilDate: "2027-01-20" }),
    sub({ outletId: "3", billingHold: true }),
    sub({ outletId: "4", billedBy: "reseller" }),
  ]
  const { eligible, skipped } = splitForCycle(rows, FROM_FEB)
  assert.deepEqual(eligible.map((row) => row.outletId), ["1"])
  assert.deepEqual(
    skipped.map((entry) => [entry.subscription.outletId, entry.reason]),
    [["2", "out_of_scope"], ["3", "billing_hold"], ["4", "reseller_billed"]]
  )
})

// ---------------------------------------------------------------------------
// Missing expiry
// ---------------------------------------------------------------------------

test("raises missing_valid_until for in-scope Slurp-billed outlets with no date, and nothing else", () => {
  const missing = [
    sub({ outletId: "1", validUntilDate: null }),
    sub({ outletId: "2", validUntilDate: null, billingHold: true }),
    sub({ outletId: "3", validUntilDate: null, billedBy: "reseller" }),
    sub({ outletId: "4", validUntilDate: null, franchiseId: "999" }),
  ]
  const plan = planMissingExpiryEntries(missing, [], { expiryFrom: "2027-02-01", franchiseIds: ["501"] })
  assert.deepEqual(plan.raise.map((row) => row.outletId), ["1"])
})

test("raises missing_valid_until for every Slurp-billed outlet with no date when no scope is set", () => {
  const missing = [
    sub({ outletId: "1", validUntilDate: null }),
    sub({ outletId: "2", validUntilDate: null, franchiseId: "999" }),
    sub({ outletId: "3", validUntilDate: null, billingHold: true }),
  ]
  const plan = planMissingExpiryEntries(missing, [], UNSCOPED)
  assert.deepEqual(plan.raise.map((row) => row.outletId), ["1", "2"])
})

test("a scope with a franchise list raises only for outlets of the listed franchises", () => {
  const missing = [
    sub({ outletId: "1", validUntilDate: null, franchiseId: "501" }),
    sub({ outletId: "2", validUntilDate: null, franchiseId: "999" }),
  ]
  const scope: CycleScope = { expiryFrom: null, franchiseIds: ["501"] }
  assert.deepEqual(planMissingExpiryEntries(missing, [], scope).raise.map((row) => row.outletId), ["1"])
  const widened = resolveScopeFranchiseKeys({ expiryFrom: null, franchiseIds: ["F-9"] }, [{ externalId: "999", fid: "F-9" }])
  assert.deepEqual(
    planMissingExpiryEntries(missing, [], { expiryFrom: null, franchiseIds: ["F-9"] }, widened).raise.map((row) => row.outletId),
    ["2"],
    "a listed FID admits the franchise filed under its POS id"
  )
})

test("a scope with a date and no franchise list raises nothing, and closes what is open", () => {
  const missing = [sub({ outletId: "1", validUntilDate: null }), sub({ outletId: "2", validUntilDate: null, franchiseId: "999" })]
  const open = [{ id: "10", franchiseId: "501", outletId: "1", invoiceId: null }]
  const plan = planMissingExpiryEntries(missing, open, FROM_FEB)
  assert.deepEqual(plan.raise, [])
  assert.deepEqual(plan.resolveIds, ["10"])
})

test("closes an entry once the date arrives or the outlet stops qualifying, and keeps one still missing", () => {
  const missing = [sub({ outletId: "1", validUntilDate: null })]
  const open = [
    { id: "10", franchiseId: "501", outletId: "1", invoiceId: null },
    { id: "11", franchiseId: "501", outletId: "2", invoiceId: null },
    { id: "12", franchiseId: "501", outletId: "3", invoiceId: "88" },
  ]
  const plan = planMissingExpiryEntries(missing, open, UNSCOPED)
  assert.deepEqual(plan.resolveIds, ["11"], "outlet 2 has its date now; outlet 3's entry belongs to post-payment")
})

// ---------------------------------------------------------------------------
// Wording and settings input
// ---------------------------------------------------------------------------

test("describes the scope the way the brief words it, or nothing when unset", () => {
  assert.equal(describeCycleScope(UNSCOPED), null)
  assert.equal(describeCycleScope(FROM_FEB), "Pilot scope: outlets expiring from 1 Feb 2027, all franchises")
  assert.equal(
    describeCycleScope({ expiryFrom: null, franchiseIds: ["501"] }),
    "Pilot scope: outlets of any expiry, franchise 501"
  )
  assert.equal(
    describeCycleScope({ expiryFrom: "2027-02-01", franchiseIds: ["1", "2", "3", "4", "5", "6"] }),
    "Pilot scope: outlets expiring from 1 Feb 2027, 6 franchises"
  )
})

test("accepts a date or blank, and a list typed with commas, spaces or newlines", () => {
  const errors: ScopeFieldError[] = []
  assert.deepEqual(validateScopeInput({ expiryFrom: "2027-02-01", franchiseIds: "501, 777\n501 ;12" }, errors), {
    expiryFrom: "2027-02-01",
    franchiseIds: ["501", "777", "12"],
  })
  assert.deepEqual(validateScopeInput({ expiryFrom: "", franchiseIds: "" }, errors), { expiryFrom: null, franchiseIds: [] })
  assert.deepEqual(validateScopeInput({ expiryFrom: null, franchiseIds: [501, "777"] }, errors), {
    expiryFrom: null,
    franchiseIds: ["501", "777"],
  })
  assert.deepEqual(errors, [])
})

test("refuses an impossible date and an id the module cannot key on", () => {
  const errors: ScopeFieldError[] = []
  validateScopeInput({ expiryFrom: "2027-02-30" }, errors)
  validateScopeInput({ expiryFrom: "01/02/2027" }, errors)
  validateScopeInput({ franchiseIds: "501|3" }, errors)
  validateScopeInput({ franchiseIds: { a: 1 } }, errors)
  assert.deepEqual(
    errors.map((error) => error.field),
    ["cycleScopeExpiryFrom", "cycleScopeExpiryFrom", "cycleScopeFranchiseIds", "cycleScopeFranchiseIds"]
  )
})

test("reads the stored list defensively", () => {
  assert.deepEqual(parseScopeFranchiseIds(["501", " 777 ", "501"]), ["501", "777"])
  assert.deepEqual(parseScopeFranchiseIds('["501"]'), ["501"])
  assert.deepEqual(parseScopeFranchiseIds(null), [])
  assert.deepEqual(parseScopeFranchiseIds("not json"), [])
})
