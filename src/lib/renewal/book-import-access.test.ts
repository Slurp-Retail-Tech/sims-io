import assert from "node:assert/strict"
import test from "node:test"

import { evaluateImportAccess } from "./book-import-access.ts"
import { getAccessKeysForPath, hasPageAccessForPath } from "../page-access.ts"

const ALL_COMMIT = [
  "/renewal-retention/plans/manage",
  "/renewal-retention/billing-profiles/manage",
  "/renewal-retention/subscriptions/manage",
  "/contacts",
]

test("a plan manager may dry-run but not commit without the other three keys", () => {
  const access = evaluateImportAccess({ role: "Staff", pageAccess: ["/renewal-retention/plans/manage"] })
  assert.equal(access.canDryRun, true)
  assert.equal(access.canCommit, false)
  assert.deepEqual(access.missingForCommit, [
    "Billing Profiles — import and edit",
    "Subscriptions — manage and designate renewal PIC",
    "Contacts",
  ])
  assert.equal(access.canApprovePrices, false)
})

test("all four keys commit; approving prices needs the approve key too", () => {
  const committer = evaluateImportAccess({ role: "Staff", pageAccess: ALL_COMMIT })
  assert.equal(committer.canCommit, true)
  assert.equal(committer.canApprovePrices, false)

  const approver = evaluateImportAccess({
    role: "Staff",
    pageAccess: [...ALL_COMMIT, "/renewal-retention/plans/approve-override"],
  })
  assert.equal(approver.canApprovePrices, true)

  const approveOnly = evaluateImportAccess({ role: "Staff", pageAccess: ["/renewal-retention/plans/approve-override"] })
  assert.equal(approveOnly.canDryRun, false)
  assert.equal(approveOnly.canApprovePrices, false, "approving needs the right to commit")
})

test("view grants and the legacy workspace grant do not open the import", () => {
  const viewer = evaluateImportAccess({
    role: "Staff",
    pageAccess: ["/renewal-retention", "/renewal-retention/plans", "/renewal-retention/billing-profiles"],
  })
  assert.equal(viewer.canDryRun, false)
  assert.equal(viewer.canCommit, false)
})

test("a Super Admin may do everything", () => {
  const admin = evaluateImportAccess({ role: "Super Admin", pageAccess: [] })
  assert.deepEqual(admin, { canDryRun: true, canCommit: true, missingForCommit: [], canApprovePrices: true })
})

test("the import page resolves to the plan manage key, not the workspace grant", () => {
  assert.deepEqual(getAccessKeysForPath("/renewal-retention/import"), ["/renewal-retention/plans/manage"])
  assert.equal(hasPageAccessForPath("/renewal-retention/import", ["/renewal-retention/plans/manage"]), true)
  assert.equal(hasPageAccessForPath("/renewal-retention/import", ["/renewal-retention"]), false)
  assert.equal(hasPageAccessForPath("/renewal-retention/import", ["/renewal-retention/plans"]), false)
})
