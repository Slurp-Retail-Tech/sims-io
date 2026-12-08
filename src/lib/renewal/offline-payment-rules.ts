/**
 * When staff may record a payment by hand, and how the amount-mismatch entry
 * in Actions Required tells them to recover.
 *
 * A callback whose amount does not match the invoice leaves the gateway
 * session `paid` and the invoice `payment_pending`, and a later correct
 * callback for that session is ignored as a duplicate. Payment confirmation
 * is deliberately left alone for that case; the way out is a person checking
 * the gateway and then either recording the payment with Mark paid offline
 * (the gateway reference as proof) or refunding it. So Mark paid offline must
 * work on a `payment_pending` invoice whose session is already closed.
 *
 * Pure and runtime-free so the rule is unit-tested; the page and the action
 * both read it, so the button and the server cannot disagree.
 */

import type { ActionReason } from "./actions-required.ts"

export type OfflinePaymentRefusal = { status: number; message: string }

/**
 * Why this invoice cannot be marked paid by hand, or null when it can. Every
 * open status can, `draft` and `payment_pending` included; the state of its
 * payment sessions never matters.
 */
export function offlinePaymentRefusal(invoice: { status: string; documentType: string }): OfflinePaymentRefusal | null {
  if (invoice.status === "paid") {
    return { status: 409, message: "This invoice is already paid." }
  }
  if (invoice.status === "cancelled" || invoice.status === "superseded") {
    return { status: 409, message: "This invoice is closed." }
  }
  if (invoice.documentType !== "proforma") {
    return { status: 409, message: "Only a proforma can be marked paid." }
  }
  return null
}

/** Entries a payment recorded by staff settles, so they close with it. */
export const ACTIONS_SETTLED_BY_OFFLINE_PAYMENT: readonly ActionReason[] = ["payment_amount_mismatch"]

/** What staff do about `payment_amount_mismatch`, as Actions Required shows it. */
export const PAYMENT_AMOUNT_MISMATCH_FIX =
  "The gateway took a payment that does not match this invoice, so SIMS left the invoice unpaid and will not accept that payment again. " +
  "1) Find the payment in the CommercePay portal using the reference on the invoice's timeline and check what was actually paid. " +
  "2) If the merchant paid what they owe, open the invoice, choose Mark paid offline and enter the gateway reference as the payment reference; the extension, tax invoice and receipt follow and this entry closes. " +
  "3) If the payment should not be kept, refund it in CommercePay and leave the invoice open for the merchant to pay the right amount."
