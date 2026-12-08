import assert from "node:assert/strict"
import test from "node:test"

import {
  ACTIONS_SETTLED_BY_OFFLINE_PAYMENT,
  PAYMENT_AMOUNT_MISMATCH_FIX,
  offlinePaymentRefusal,
} from "./offline-payment-rules.ts"

test("an invoice left payment_pending by a mismatched gateway payment can be marked paid offline", () => {
  // Rehearsal O3: the session ended `paid`, the invoice stayed payment_pending.
  assert.equal(offlinePaymentRefusal({ status: "payment_pending", documentType: "proforma" }), null)
  for (const status of ["draft", "issued", "sent", "lapsed"]) {
    assert.equal(offlinePaymentRefusal({ status, documentType: "proforma" }), null, status)
  }
})

test("paid, voided, superseded and non-proforma documents are refused", () => {
  assert.deepEqual(offlinePaymentRefusal({ status: "paid", documentType: "proforma" }), {
    status: 409,
    message: "This invoice is already paid.",
  })
  assert.equal(offlinePaymentRefusal({ status: "cancelled", documentType: "proforma" })?.message, "This invoice is closed.")
  assert.equal(offlinePaymentRefusal({ status: "superseded", documentType: "proforma" })?.message, "This invoice is closed.")
  assert.equal(
    offlinePaymentRefusal({ status: "issued", documentType: "tax_invoice" })?.message,
    "Only a proforma can be marked paid."
  )
})

test("the mismatch entry tells staff to check the gateway, then mark paid offline with its reference, or refund", () => {
  const text = PAYMENT_AMOUNT_MISMATCH_FIX
  const gateway = text.indexOf("CommercePay portal")
  const markPaid = text.indexOf("Mark paid offline")
  const refund = text.indexOf("refund it in CommercePay")
  assert.ok(gateway >= 0 && markPaid > gateway && refund > markPaid, "check first, then the two ways out")
  assert.match(text, /gateway reference as the payment reference/)
  assert.deepEqual([...ACTIONS_SETTLED_BY_OFFLINE_PAYMENT], ["payment_amount_mismatch"], "recording the payment closes the entry")
})
