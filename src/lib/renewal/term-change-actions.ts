/**
 * Run a term change on an invoice, staff or merchant.
 *
 * The order matters for money: the change is decided in full first (see
 * `decideTermChange`), and only a change that will be written supersedes the
 * merchant's live payment session and puts a `payment_pending` invoice back to
 * issued. A refused term leaves the invoice, its session and its status
 * exactly as they were, so a merchant mid-payment is not cut off by a term
 * the invoice could never take.
 */

import getPool, { type Queryable } from "../db.ts"

import { setInvoiceStatus } from "./invoices.ts"
import { findLiveSession, supersedeOpenSessions } from "./payment-sessions.ts"
import type { BillingTerm } from "./plan-resolution.ts"
import { commitTermChange, decideInvoiceTermChange } from "./public-invoice.ts"
import type { LoadedPublicInvoice } from "./public-invoice.ts"
import type { TermChangeRefusal } from "./term-change.ts"

export type TermChangeResult =
  | { ok: true; changed: boolean }
  | { ok: false; reason: Exclude<TermChangeRefusal, "unchanged">; outletId: string | null }

export async function changeInvoiceTerm(
  loaded: LoadedPublicInvoice,
  term: BillingTerm,
  options: {
    actor: "merchant" | "staff"
    actorUserId?: string | null
    /** Timeline note when a pending invoice goes back to issued. */
    reopenReason: string
  },
  db: Queryable = getPool()
): Promise<TermChangeResult> {
  const live = await findLiveSession(loaded.invoice.id, db)
  const decision = decideInvoiceTermChange(loaded, term, live !== null)

  if (decision.kind === "refuse") {
    return { ok: false, reason: decision.reason, outletId: decision.outletId }
  }
  if (decision.kind === "unchanged") {
    return { ok: true, changed: false }
  }

  if (decision.supersedeSession) {
    // The gateway holds the old amount; its copy simply expires.
    await supersedeOpenSessions(loaded.invoice.id, db)
  }
  if (decision.reopenInvoice) {
    await setInvoiceStatus(loaded.invoice.id, "issued", options.actorUserId ?? null, options.reopenReason, db)
  }
  await commitTermChange(loaded, decision, { actor: options.actor, actorUserId: options.actorUserId ?? null })
  return { ok: true, changed: true }
}
