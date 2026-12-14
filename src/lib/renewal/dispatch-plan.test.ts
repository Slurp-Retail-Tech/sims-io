import assert from "node:assert/strict"
import test from "node:test"

import {
  cancelReason,
  dropWhatsapp,
  isInsideSendWindow,
  nextSendableAt,
  planDispatches,
  rechecksOutletsBeforeSending,
  reminderSkipReason,
  reminderTypeForNight,
  retryDelayMinutes,
  WHATSAPP_TERM_SKIP_NOTE,
  whatsappReminderSkip,
} from "./dispatch-plan.ts"
import type { ReminderOutletState } from "./dispatch-plan.ts"
import { resolveScopeFranchiseKeys, UNSCOPED } from "./cycle-scope.ts"
import { getTemplate, templateForSend } from "./message-templates.ts"
import type { TemplateKey } from "./message-templates.ts"
import type { ResolvedRecipient } from "./pic-resolution.ts"

function recipient(overrides: Partial<ResolvedRecipient> & { contactId: string }): ResolvedRecipient {
  return {
    name: `Contact ${overrides.contactId}`,
    role: "pic",
    source: "outlet",
    usable: [],
    unusable: [],
    ...overrides,
  }
}

test("a new proforma announces itself with the first reminder, whatever the night", () => {
  assert.equal(reminderTypeForNight({ daysToExpiry: 9, offsets: [15, 5, 1], createdTonight: true }), "reminder_first")
  // Raised on the T-5 night: one message, not the first and the second.
  assert.equal(reminderTypeForNight({ daysToExpiry: 5, offsets: [15, 5, 1], createdTonight: true }), "reminder_first")
})

test("after that, reminders follow the offsets: furthest first, nearest final", () => {
  const night = (daysToExpiry: number) => reminderTypeForNight({ daysToExpiry, offsets: [1, 15, 5], createdTonight: false })
  assert.equal(night(15), "reminder_first")
  assert.equal(night(5), "reminder_second")
  assert.equal(night(1), "reminder_final")
  assert.equal(night(9), null)
  // Two offsets: first and final, no second.
  assert.equal(reminderTypeForNight({ daysToExpiry: 3, offsets: [10, 3], createdTonight: false }), "reminder_final")
})

test("every recipient gets every usable channel, PIC first", () => {
  const plan = planDispatches("reminder_first", {
    pic: recipient({
      contactId: "1",
      usable: [
        { channel: "whatsapp", address: "+60162207781" },
        { channel: "email", address: "pic@merchant.my" },
      ],
    }),
    ccs: [recipient({ contactId: "2", role: "cc", usable: [{ channel: "email", address: "cc@merchant.my" }] })],
  })
  assert.deepEqual(
    plan.map((row) => [row.recipientKey, row.channel, row.status]),
    [
      ["contact:1", "whatsapp", "queued"],
      ["contact:1", "email", "queued"],
      ["contact:2", "email", "queued"],
    ]
  )
})

test("one address never receives the same message twice", () => {
  const plan = planDispatches("reminder_second", {
    pic: recipient({ contactId: "1", usable: [{ channel: "email", address: "Owner@Merchant.my" }] }),
    ccs: [recipient({ contactId: "2", role: "cc", name: "Aisyah", usable: [{ channel: "email", address: "owner@merchant.my " }] })],
  })
  assert.equal(plan[1].status, "suppressed")
  assert.match(plan[1].statusNote ?? "", /Same address as Contact 1/)
})

test("the payer's address is not sent an email receipt; their WhatsApp receipt still goes", () => {
  const plan = planDispatches(
    "receipt",
    {
      pic: recipient({
        contactId: "1",
        usable: [
          { channel: "whatsapp", address: "+60162207781" },
          { channel: "email", address: "pic@merchant.my" },
        ],
      }),
      ccs: [recipient({ contactId: "2", role: "cc", usable: [{ channel: "email", address: "cc@merchant.my" }] })],
    },
    { payerEmail: "PIC@merchant.my" }
  )
  assert.deepEqual(
    plan.map((row) => [row.recipientKey, row.channel, row.status]),
    [
      ["contact:1", "whatsapp", "queued"],
      ["contact:1", "email", "suppressed"],
      ["contact:2", "email", "queued"],
    ]
  )
})

test("the same contact designated twice is one person", () => {
  const pic = recipient({ contactId: "1", usable: [{ channel: "email", address: "pic@merchant.my" }] })
  const plan = planDispatches("reminder_first", { pic, ccs: [{ ...pic, role: "cc" }] })
  assert.equal(plan.length, 1)
})

test("retries widen, then stop at the last gap", () => {
  assert.deepEqual([1, 2, 3, 4].map(retryDelayMinutes), [5, 30, 120, 120])
})

test("the send window is Kuala Lumpur time and may run overnight", () => {
  assert.equal(isInsideSendWindow("09:00:00", "09:00:00", "18:00:00"), true)
  assert.equal(isInsideSendWindow("18:00:00", "09:00:00", "18:00:00"), false)
  assert.equal(isInsideSendWindow("23:30:00", "22:00", "06:00"), true)
  assert.equal(isInsideSendWindow("12:00:00", "22:00", "06:00"), false)
})

test("outside the window, a reminder waits for the next opening", () => {
  // 20:00 in Kuala Lumpur is 12:00 UTC; the next 09:00 KL is 01:00 UTC tomorrow.
  const evening = new Date("2026-09-23T12:00:00.000Z")
  assert.equal(nextSendableAt(evening, "09:00:00", "18:00:00").toISOString(), "2026-09-24T01:00:00.000Z")
  // 07:00 KL (23:00 UTC the day before) opens at 09:00 KL the same morning.
  const early = new Date("2026-09-22T23:00:00.000Z")
  assert.equal(nextSendableAt(early, "09:00:00", "18:00:00").toISOString(), "2026-09-23T01:00:00.000Z")
  // Inside the window: now.
  const midday = new Date("2026-09-23T04:00:00.000Z")
  assert.equal(nextSendableAt(midday, "09:00:00", "18:00:00").toISOString(), midday.toISOString())
})

test("reminders stop once the invoice closes or the licence expires; receipts need a payment", () => {
  const today = "2026-09-23"
  assert.equal(cancelReason({ dispatchType: "reminder_second" }, { status: "sent", dueDate: "2026-09-28" }, today), null)
  assert.match(cancelReason({ dispatchType: "reminder_final" }, { status: "paid", dueDate: "2026-09-28" }, today) ?? "", /paid/)
  assert.match(cancelReason({ dispatchType: "reminder_final" }, { status: "issued", dueDate: "2026-09-22" }, today) ?? "", /expired/)
  assert.equal(cancelReason({ dispatchType: "receipt" }, { status: "paid", dueDate: "2026-09-22" }, today), null)
  assert.match(cancelReason({ dispatchType: "receipt" }, { status: "cancelled", dueDate: null }, today) ?? "", /not paid/)
})

// ---------------------------------------------------------------------------
// Send-time re-check of queued reminders (review fix 4)
// ---------------------------------------------------------------------------

function outletState(overrides: Partial<ReminderOutletState> = {}): ReminderOutletState {
  return {
    outletId: "3",
    franchiseId: "501",
    found: true,
    isActive: true,
    billingHold: false,
    billedBy: "slurp",
    validUntilDate: "2027-02-10",
    ...overrides,
  }
}

test("sends a queued reminder whose outlets are all still billed and in scope", () => {
  assert.equal(reminderSkipReason([outletState(), outletState({ outletId: "4" })], UNSCOPED), null)
  assert.equal(reminderSkipReason([], UNSCOPED), null, "an invoice with no item outlets keeps the old behaviour")
})

test("skips a queued reminder once an outlet on it is held, switched off or reseller-billed", () => {
  assert.equal(
    reminderSkipReason([outletState(), outletState({ outletId: "4", billingHold: true })], UNSCOPED),
    "Skipped: Outlet 4 is on billing hold."
  )
  assert.equal(reminderSkipReason([outletState({ isActive: false })], UNSCOPED), "Skipped: Outlet 3 was switched off for renewals.")
  assert.equal(reminderSkipReason([outletState({ billedBy: "reseller" })], UNSCOPED), "Skipped: Outlet 3 is billed by a reseller.")
  assert.equal(reminderSkipReason([outletState({ found: false })], UNSCOPED), "Skipped: Outlet 3 no longer has a subscription in SIMS.")
})

test("skips a queued reminder once its outlet falls out of the pilot scope, by the cycle's own rule", () => {
  assert.equal(
    reminderSkipReason([outletState({ validUntilDate: "2027-01-20" })], { expiryFrom: "2027-02-01", franchiseIds: [] }),
    "Skipped: Outlet 3 is outside the pilot scope."
  )
  assert.equal(
    reminderSkipReason([outletState()], { expiryFrom: null, franchiseIds: ["777"] }),
    "Skipped: Outlet 3 is outside the pilot scope."
  )
  const scope = { expiryFrom: null, franchiseIds: ["F-12"] }
  const keys = resolveScopeFranchiseKeys(scope, [{ externalId: "501", fid: "F-12" }])
  assert.equal(reminderSkipReason([outletState()], scope, keys), null, "a listed FID keeps its POS-id outlets in scope")
})

test("re-checks reminders against their outlets but never a receipt for a payment already made", () => {
  for (const type of ["reminder_first", "reminder_second", "reminder_final"] as const) {
    assert.equal(rechecksOutletsBeforeSending(type), true, type)
  }
  assert.equal(rechecksOutletsBeforeSending("receipt"), false)
  // A receipt's only gate stays the invoice being paid, held outlet or not.
  assert.equal(cancelReason({ dispatchType: "receipt" }, { status: "paid", dueDate: "2020-01-01" }, "2027-02-01"), null)
})

test("while _v3 is off, an agreed-term invoice gets the first and second reminders by email only", () => {
  for (const key of ["reminder_first", "reminder_second"] as const) {
    assert.equal(
      whatsappReminderSkip({ template: getTemplate(key), v3Enabled: false, termsLimitedByAgreedPrice: true }),
      WHATSAPP_TERM_SKIP_NOTE
    )
  }
  assert.equal(WHATSAPP_TERM_SKIP_NOTE, "WhatsApp skipped: approved template offers a term this outlet cannot take")
})

test("the final reminder and the receipt offer no term choice, so they always go on WhatsApp", () => {
  for (const key of ["reminder_final", "receipt"] as const) {
    assert.equal(whatsappReminderSkip({ template: getTemplate(key), v3Enabled: false, termsLimitedByAgreedPrice: true }), null)
  }
})

test("a catalog-priced invoice is unchanged: every reminder still goes on WhatsApp", () => {
  for (const key of ["reminder_first", "reminder_second", "reminder_final"] as const) {
    assert.equal(whatsappReminderSkip({ template: getTemplate(key), v3Enabled: false, termsLimitedByAgreedPrice: false }), null)
  }
})

test("once the _v3 switch is on, agreed-term invoices get WhatsApp reminders again", () => {
  for (const key of ["reminder_first", "reminder_second"] as const) {
    assert.equal(whatsappReminderSkip({ template: getTemplate(key), v3Enabled: true, termsLimitedByAgreedPrice: true }), null)
    // What the sender checks is the copy it will send: _v3 offers no choice.
    const sent = templateForSend(getTemplate(key), true)
    assert.equal(whatsappReminderSkip({ template: sent, v3Enabled: true, termsLimitedByAgreedPrice: true }), null)
  }
})

test("a skip drops the WhatsApp rows only; email rows stay as planned", () => {
  const planned = planDispatches("reminder_first", {
    pic: recipient({
      contactId: "1",
      usable: [
        { channel: "email", address: "pic@example.com" },
        { channel: "whatsapp", address: "+60123456789" },
      ],
    }),
    ccs: [recipient({ contactId: "2", role: "cc", usable: [{ channel: "whatsapp", address: "+60198765432" }] })],
  })
  const kept = dropWhatsapp(planned, WHATSAPP_TERM_SKIP_NOTE)
  assert.deepEqual(
    kept.planned.map((row) => row.channel),
    ["email"]
  )
  assert.deepEqual(
    kept.skipped.map((row) => row.recipientName),
    ["Contact 1", "Contact 2"]
  )
  const untouched = dropWhatsapp(planned, null)
  assert.equal(untouched.planned.length, planned.length)
  assert.equal(untouched.skipped.length, 0)
})

test("the setting switches the first and second reminders to _v3 and leaves the rest alone", () => {
  const keys: TemplateKey[] = ["reminder_first", "reminder_second", "reminder_final", "receipt"]
  for (const key of keys) {
    assert.equal(templateForSend(getTemplate(key), false), getTemplate(key))
  }
  assert.equal(templateForSend(getTemplate("reminder_first"), true).whatsappTemplate, "renewal_reminder_first_v3")
  assert.equal(templateForSend(getTemplate("reminder_second"), true).whatsappTemplate, "renewal_reminder_second_v3")
  assert.equal(templateForSend(getTemplate("reminder_final"), true).whatsappTemplate, "renewal_reminder_final_v2")
  assert.equal(templateForSend(getTemplate("receipt"), true).whatsappTemplate, "renewal_payment_receipt_v2")
})
