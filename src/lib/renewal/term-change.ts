/**
 * Switching an invoice between terms.
 *
 * The merchant's page offers a term switcher. Choosing a term reprices every
 * line through the same resolution the nightly cycle used, so the number on
 * the page is the number the cycle would have produced had the assignment's
 * default been that term. Nothing here invents a price.
 *
 * Rules:
 *  - A term is offered only if EVERY line can be priced on it. A plan with no
 *    six-month price removes six months from the whole invoice, because a
 *    document cannot be half on one term.
 *  - A line carrying a one-off cycle override pins the invoice to its current
 *    term. Somebody set that price for that document; silently repricing it
 *    on another term would discard their decision.
 *  - An outlet with an agreed price is offered only the terms its agreed price
 *    covers, so an invoice is offered only the terms every line can be
 *    offered at, grouped or not (see `agreedTerms`).
 *  - A repriced line that would need approval blocks the switch. The variance
 *    threshold does not stop applying because the merchant is the one asking.
 *    An agreed price already approved on the assignment does not block: the
 *    approval covers both terms.
 *
 * Pure and runtime-free so it can be unit-tested under `node --test`.
 */

import { addMonths } from "./invoice-build.ts"
import type { InvoiceTotals } from "./invoice-build.ts"
import type { InvoiceStatus } from "./invoices.ts"
import { applyTaxExclusive, sumMinor } from "./money.ts"
import { payabilityOf } from "./public-invoice-rules.ts"
import {
  availableTerms,
  agreedTermRefusal,
  agreedTerms,
  resolvePriceForLine,
  TERM_MONTHS,
} from "./plan-resolution.ts"
import type {
  AssignmentRecord,
  BillingTerm,
  PlanRecord,
  PriceSource,
} from "./plan-resolution.ts"

/** One invoice line with everything needed to reprice it. */
export type LineContext = {
  itemId: string
  outletId: string
  plan: PlanRecord | null
  assignment: AssignmentRecord | null
  cycleOverrideMinor: number | null
  /** YYYY-MM-DD; what this outlet renews from. */
  previousValidUntilDate: string | null
}

export type RepricedLine = {
  itemId: string
  outletId: string
  billingPlan: BillingTerm
  catalogMinor: number
  effectiveMinor: number
  adjustmentMinor: number
  priceSource: PriceSource
  newValidUntilDate: string | null
}

export type RepriceResult =
  | {
      ok: true
      term: BillingTerm
      termMonths: number
      lines: RepricedLine[]
      totals: InvoiceTotals
      /** Earliest previous expiry across lines, or null when none is known. */
      periodStart: string | null
      periodEnd: string | null
    }
  | {
      ok: false
      reason: "term_unavailable" | "agreed_term_only" | "requires_approval" | "no_plan"
      outletId: string | null
    }

/**
 * The first line that keeps this invoice off `term` because its agreed price
 * covers other terms only, or null.
 */
export function agreedTermLine(lines: readonly LineContext[], term: BillingTerm): LineContext | null {
  return lines.find((line) => agreedTermRefusal(line.assignment, term) !== null) ?? null
}

/**
 * The terms every line can be priced on, or only the current term when a
 * line is pinned by a cycle override.
 */
export function availableTermsForInvoice(
  lines: readonly LineContext[],
  currentTerm: BillingTerm
): BillingTerm[] {
  if (lines.length === 0) {
    return [currentTerm]
  }
  if (lines.some((line) => line.cycleOverrideMinor !== null)) {
    return [currentTerm]
  }

  let terms: BillingTerm[] | null = null
  for (const line of lines) {
    if (!line.plan) {
      return [currentTerm]
    }
    const forLine = availableTerms(line.plan, line.assignment)
    terms = terms === null ? forLine : terms.filter((term) => forLine.includes(term))
  }
  const result = terms ?? []
  // The current term is always offered: it is what the invoice already says.
  return result.includes(currentTerm) ? result : [currentTerm, ...result]
}

/** Reprice every line on `term`. */
export function repriceInvoiceForTerm(input: {
  lines: readonly LineContext[]
  term: BillingTerm
  taxRatePercent: number
  thresholdPercent: number
}): RepriceResult {
  const { lines, term, taxRatePercent, thresholdPercent } = input
  const repriced: RepricedLine[] = []

  const pinned = agreedTermLine(lines, term)
  if (pinned) {
    return { ok: false, reason: "agreed_term_only", outletId: pinned.outletId }
  }

  for (const line of lines) {
    if (!line.plan) {
      return { ok: false, reason: "no_plan", outletId: line.outletId }
    }
    const price = resolvePriceForLine({
      plan: line.plan,
      assignment: line.assignment,
      term,
      cycleOverrideMinor: line.cycleOverrideMinor,
      thresholdPercent,
    })
    if (price.status === "plan_missing_term_price") {
      return { ok: false, reason: "term_unavailable", outletId: line.outletId }
    }
    if (price.awaitingApproval) {
      return { ok: false, reason: "requires_approval", outletId: line.outletId }
    }
    repriced.push({
      itemId: line.itemId,
      outletId: line.outletId,
      billingPlan: term,
      catalogMinor: price.catalogMinor,
      effectiveMinor: price.effectiveMinor,
      adjustmentMinor: price.adjustmentMinor,
      priceSource: price.source,
      newValidUntilDate: line.previousValidUntilDate
        ? addMonths(line.previousValidUntilDate, TERM_MONTHS[term])
        : null,
    })
  }

  const subtotalMinor = sumMinor(repriced.map((line) => line.effectiveMinor))
  const adjustmentMinor = sumMinor(repriced.map((line) => line.adjustmentMinor))
  const tax = applyTaxExclusive(subtotalMinor, taxRatePercent)

  const starts = lines
    .map((line) => line.previousValidUntilDate)
    .filter((date): date is string => Boolean(date))
    .sort()
  const periodStart = starts[0] ?? null

  return {
    ok: true,
    term,
    termMonths: TERM_MONTHS[term],
    lines: repriced,
    totals: {
      subtotalMinor,
      adjustmentMinor,
      taxMinor: tax.taxMinor,
      totalMinor: tax.totalMinor,
    },
    periodStart,
    periodEnd: periodStart ? addMonths(periodStart, TERM_MONTHS[term]) : null,
  }
}

/** Why a term change is not applied. `unchanged` is not an error. */
export type TermChangeRefusal =
  | "not_payable"
  | "term_unavailable"
  | "agreed_term_only"
  | "requires_approval"
  | "no_plan"
  | "unchanged"

/**
 * What a term change will do, decided before anything is written.
 *
 * `apply` says which side effects run, in order: supersede the live payment
 * session, put a `payment_pending` invoice back to issued, then write the
 * repriced lines. A refusal or `unchanged` touches nothing: the merchant's
 * session, the invoice status and the lines stay exactly as they were.
 */
export type TermChangeDecision =
  | { kind: "refuse"; reason: Exclude<TermChangeRefusal, "unchanged">; outletId: string | null }
  | { kind: "unchanged" }
  | {
      kind: "apply"
      fromTerm: BillingTerm
      supersedeSession: boolean
      reopenInvoice: boolean
      repriced: Extract<RepriceResult, { ok: true }>
    }

/**
 * Decide a term change on an open invoice, without side effects.
 *
 * Every refusal is found first (payability, the agreed-term rule, the terms
 * every line can take, and a full dry-run reprice), so a live payment session
 * is superseded only when the change is certain to be written.
 */
export function decideTermChange(input: {
  invoice: { status: InvoiceStatus; dueDate: string | null }
  currentTerm: BillingTerm
  lines: readonly LineContext[]
  term: BillingTerm
  hasLiveSession: boolean
  graceWindowDays: number
  taxRatePercent: number
  thresholdPercent: number
  today: string
}): TermChangeDecision {
  const { invoice, currentTerm, lines, term } = input

  if (payabilityOf(invoice, input.graceWindowDays, input.today) !== "payable") {
    return { kind: "refuse", reason: "not_payable", outletId: null }
  }
  if (term === currentTerm) {
    return { kind: "unchanged" }
  }
  const pinned = agreedTermLine(lines, term)
  if (pinned) {
    return { kind: "refuse", reason: "agreed_term_only", outletId: pinned.outletId }
  }
  if (!availableTermsForInvoice(lines, currentTerm).includes(term)) {
    return { kind: "refuse", reason: "term_unavailable", outletId: null }
  }
  const repriced = repriceInvoiceForTerm({
    lines,
    term,
    taxRatePercent: input.taxRatePercent,
    thresholdPercent: input.thresholdPercent,
  })
  if (!repriced.ok) {
    return { kind: "refuse", reason: repriced.reason, outletId: repriced.outletId }
  }
  return {
    kind: "apply",
    fromTerm: currentTerm,
    supersedeSession: input.hasLiveSession,
    reopenInvoice: input.hasLiveSession && invoice.status === "payment_pending",
    repriced,
  }
}

export type TermOption = {
  term: BillingTerm
  current: boolean
  /** Null when the invoice can take this term (or already is on it). */
  refusal: Exclude<TermChangeRefusal, "unchanged"> | null
  /** Total after the switch; the current total for the current term. Null when refused. */
  totalMinor: number | null
}

/**
 * Every term and whether this invoice can be switched to it, by the same
 * decision the switch itself makes. The staff "Override term" dialog offers
 * only the terms with no refusal, and names the reason for the others.
 */
export function termOptionsForInvoice(
  input: Omit<Parameters<typeof decideTermChange>[0], "term" | "hasLiveSession"> & { currentTotalMinor: number }
): TermOption[] {
  return (Object.keys(TERM_MONTHS) as BillingTerm[]).map((term) => {
    if (term === input.currentTerm) {
      return { term, current: true, refusal: null, totalMinor: input.currentTotalMinor }
    }
    const decision = decideTermChange({ ...input, term, hasLiveSession: false })
    if (decision.kind === "apply") {
      return { term, current: false, refusal: null, totalMinor: decision.repriced.totals.totalMinor }
    }
    // `unchanged` cannot happen here: the current term is handled above.
    const refusal = decision.kind === "refuse" ? decision.reason : "term_unavailable"
    return { term, current: false, refusal, totalMinor: null }
  })
}

/**
 * Whether any line's agreed price limits the invoice to one term: its
 * assignment carries an agreed price on one term only (`agreedTerms`).
 * Catalog-priced lines and agreed prices on both terms do not.
 */
export function termsLimitedByAgreedPrice(lines: readonly LineContext[]): boolean {
  return lines.some((line) => agreedTerms(line.assignment).length === 1)
}
