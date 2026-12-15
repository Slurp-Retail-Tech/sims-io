import assert from "node:assert/strict"
import test from "node:test"

import {
  describeSwitchEvent,
  switchEventPayload,
  switchHistorySummary,
  groupInvoiceEvent,
  outletSwitchEvents,
  validateOutletSwitchPatch,
} from "./billing-switches-rules.ts"
import type { OutletSwitches } from "./billing-switches-rules.ts"

const OUTLET: OutletSwitches = {
  isActive: true,
  activitySetBy: null,
  billingHold: false,
  holdReason: null,
  billedBy: "slurp",
  resellerName: null,
}

function next(input: Record<string, unknown>, current: OutletSwitches = OUTLET): OutletSwitches {
  const result = validateOutletSwitchPatch(input, current)
  assert.ok(result.ok, JSON.stringify(result))
  return result.next
}

function errorFields(input: Record<string, unknown>, current: OutletSwitches = OUTLET): string[] {
  const result = validateOutletSwitchPatch(input, current)
  assert.equal(result.ok, false)
  return result.ok ? [] : result.errors.map((error) => error.field)
}

test("switching an outlet off by hand marks it as staff's, which the POS sync never changes", () => {
  assert.deepEqual(next({ isActive: false }), { ...OUTLET, isActive: false, activitySetBy: "staff" })
})

test("switching it back on by hand is staff's too, so POS cannot switch it off again", () => {
  assert.deepEqual(next({ isActive: true }, { ...OUTLET, isActive: false, activitySetBy: "pos" }), {
    ...OUTLET,
    activitySetBy: "staff",
  })
})

test("sending the current value pins it as staff's, and records that once", () => {
  const pinned = next({ isActive: true }, { ...OUTLET, activitySetBy: "pos" })
  assert.deepEqual(pinned, { ...OUTLET, activitySetBy: "staff" })
  const events = outletSwitchEvents({ ...OUTLET, activitySetBy: "pos" }, pinned)
  assert.deepEqual(events.map((event) => event.eventType), ["outlet_active_changed"])
  assert.equal(describeSwitchEvent("outlet_active_changed", events[0].to, events[0].from), "Kept on for renewals, whatever POS reports")
  assert.deepEqual(outletSwitchEvents(pinned, next({ isActive: true }, pinned)), [], "pinning again records nothing")
})

test("a billing hold needs a reason, and lifting it clears the reason", () => {
  assert.deepEqual(errorFields({ billingHold: true }), ["holdReason"])
  assert.deepEqual(errorFields({ billingHold: true, holdReason: "   " }), ["holdReason"])
  const held = next({ billingHold: true, holdReason: " Disputed invoice " })
  assert.deepEqual(held, { ...OUTLET, billingHold: true, holdReason: "Disputed invoice" })
  assert.deepEqual(next({ billingHold: false }, held), OUTLET)
})

test("the reason of a live hold can be changed but not cleared", () => {
  const held = { ...OUTLET, billingHold: true, holdReason: "Disputed" }
  assert.equal(next({ holdReason: "Awaiting PO" }, held).holdReason, "Awaiting PO")
  assert.deepEqual(errorFields({ holdReason: null }, held), ["holdReason"])
})

test("a reseller needs a name, and returning to Slurp billing clears it", () => {
  assert.deepEqual(errorFields({ billedBy: "reseller" }), ["resellerName"])
  const resold = next({ billedBy: "reseller", resellerName: "Acme POS" })
  assert.deepEqual(resold, { ...OUTLET, billedBy: "reseller", resellerName: "Acme POS" })
  assert.deepEqual(next({ billedBy: "slurp" }, resold), OUTLET)
})

test("refuses values of the wrong type", () => {
  assert.deepEqual(errorFields({ isActive: "no" }), ["isActive"])
  assert.deepEqual(errorFields({ billingHold: 1 }), ["billingHold"])
  assert.deepEqual(errorFields({ billedBy: "partner" }), ["billedBy"])
  assert.deepEqual(errorFields({ billingHold: true, holdReason: "x".repeat(501) }), ["holdReason", "holdReason"])
})

test("records one event per switch that changed, with before and after", () => {
  const changed = { ...OUTLET, isActive: false, activitySetBy: "staff" as const, billingHold: true, holdReason: "Disputed" }
  const events = outletSwitchEvents(OUTLET, changed)
  assert.deepEqual(events.map((event) => event.eventType), ["outlet_active_changed", "billing_hold_changed"])
  assert.deepEqual(events[1], {
    eventType: "billing_hold_changed",
    from: { billingHold: false, holdReason: null },
    to: { billingHold: true, holdReason: "Disputed" },
  })
  assert.deepEqual(outletSwitchEvents(OUTLET, OUTLET), [], "a no-op change records nothing")
})

test("records the grouped-invoice switch only when it changes", () => {
  assert.equal(groupInvoiceEvent(false, false), null)
  assert.deepEqual(groupInvoiceEvent(false, true), {
    eventType: "group_invoice_changed",
    from: { groupInvoiceEnabled: false },
    to: { groupInvoiceEnabled: true },
  })
})

test("describes each event in plain words for the history list", () => {
  assert.equal(describeSwitchEvent("outlet_active_changed", { isActive: false }), "Switched off for renewals")
  assert.equal(describeSwitchEvent("billing_hold_changed", { billingHold: true, holdReason: "Disputed" }), "Put on billing hold: Disputed")
  assert.equal(describeSwitchEvent("billed_by_changed", { billedBy: "reseller", resellerName: "Acme" }), "Billed by reseller Acme")
  assert.equal(describeSwitchEvent("group_invoice_changed", { groupInvoiceEnabled: true }), "Grouped invoice switched on")
})

test("a switch event keeps the bulk writer's reason, and the history shows it", () => {
  const off = { eventType: "outlet_active_changed" as const, from: { isActive: true }, to: { isActive: false }, reason: "Status TERMINATED" }
  const payload = switchEventPayload(off, "renewal_book_import")
  assert.deepEqual(payload, { from: { isActive: true }, to: { isActive: false }, source: "renewal_book_import", reason: "Status TERMINATED" })
  assert.equal(switchHistorySummary("outlet_active_changed", payload), "Switched off for renewals (Status TERMINATED) (renewal book import)")
  // A person's change carries neither.
  const manual = switchEventPayload({ eventType: "outlet_active_changed", from: { isActive: true }, to: { isActive: false } })
  assert.deepEqual(manual, { from: { isActive: true }, to: { isActive: false } })
  assert.equal(switchHistorySummary("outlet_active_changed", manual), "Switched off for renewals")
})
