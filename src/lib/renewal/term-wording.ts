/**
 * How merchant-facing text names the renewal terms an invoice can take.
 *
 * The proforma's HOW TO PAY block, the reminder emails and the term refusal
 * all say only what `availableTermsForInvoice` offers: an outlet whose agreed
 * price covers one term is never told it can choose the other (rehearsal 2,
 * N1). Pure and runtime-free so it is unit-tested.
 */

import type { BillingTerm } from "./plan-resolution.ts"

/** "1 year" / "6 months", as the messages write a term. */
export const TERM_LABEL: Record<BillingTerm, string> = {
  annually: "1 year",
  bi_annually: "6 months",
}

/** "1-year" / "6-month", before "term". */
const TERM_ADJECTIVE: Record<BillingTerm, string> = {
  annually: "1-year",
  bi_annually: "6-month",
}

const ORDER: readonly BillingTerm[] = ["annually", "bi_annually"]

/** The offered terms in a stable order, without duplicates. */
function ordered(offered: readonly BillingTerm[]): BillingTerm[] {
  return ORDER.filter((term) => offered.includes(term))
}

/**
 * The HOW TO PAY sentence on a proforma. Both terms: "choose a 1-year or
 * 6-month term". One term: "pay online for the 1-year term", with no choice
 * implied. An empty list reads as the current term.
 */
export function howToPayText(offered: readonly BillingTerm[], currentTerm: BillingTerm): string {
  const terms = ordered(offered.length > 0 ? offered : [currentTerm])
  const action =
    terms.length > 1
      ? `choose a ${terms.map((term) => TERM_ADJECTIVE[term]).join(" or ")} term and pay online`
      : `and pay online for the ${TERM_ADJECTIVE[terms[0]]} term`
  const joined = terms.length > 1 ? `, ${action}` : ` ${action}`
  return `Open the secure renewal link below to review the outlets${joined}. The licence extends automatically once payment is confirmed.`
}

/**
 * The refusal when a term is asked for that an agreed price does not cover.
 * With two terms, the agreed price covers the one not asked for.
 */
export function agreedTermOnlyMessage(requested: BillingTerm, scope: "outlet" | "renewal" | { outletId: string }): string {
  const covered = ORDER.find((term) => term !== requested) ?? requested
  const subject =
    scope === "outlet"
      ? "This outlet's agreed price"
      : scope === "renewal"
        ? "An outlet on this renewal has an agreed price that"
        : `Outlet ${scope.outletId}'s agreed price`
  return scope === "renewal"
    ? `${subject} is for ${TERM_LABEL[covered]} only, so ${TERM_LABEL[requested]} is not available.`
    : `${subject} is for ${TERM_LABEL[covered]} only.`
}
