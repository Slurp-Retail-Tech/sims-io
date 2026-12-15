/**
 * The renewal analytics, computed one way each.
 *
 * Every metric here has exactly one definition, so a figure on the page can
 * be traced to the rows that produced it and two screens cannot disagree.
 * Retention is computed inside a single cohort period (outlets expiring in
 * the period, renewed in the period), so it cannot exceed 100%.
 *
 * Pure and runtime-free so the arithmetic is unit-tested. The data layer
 * gathers the inputs; this file only counts and divides.
 */

import { NON_RENEWAL_REASONS } from "./non-renewal.ts"

export type CohortOutlet = {
  /** YYYY-MM-DD */
  validUntilDate: string
  billedBy: "slurp" | "reseller"
  billingHold: boolean
  blocked: boolean
  state: string
  /** Resolved price at the default term, or null when none resolves. */
  priceMinor: number | null
  /** The reason recorded for not renewing this cycle, if any. */
  nonRenewalReason?: string | null
}

export type InvoiceFact = {
  status: string
  isGrouped: boolean
  billingPlanSelected: "annually" | "bi_annually" | null
  totalMinor: number
  adjustmentMinor: number
  paidAt: string | null
  paidVia: string | null
  createdAt: string
  firstOpenedAt: string | null
  openCount: number
  hasSession: boolean
  /** True when payment was confirmed by the query sweep rather than a callback. */
  reconciledBySweep: boolean
  /** At least one reminder was actually sent for it. */
  reminded?: boolean
  /** Messages for it that gave up after their retries. */
  messagesFailed?: number
}

export type LineFact = {
  priceSource: string
  adjustmentMinor: number
  cycleOverrideMinor: number | null
  invoicePaid: boolean
}

export type ActionFact = {
  severity: "blocking" | "informational"
  /** Days the entry has been open. */
  ageDays: number
}

/**
 * Statuses that do not count as a raised invoice: replaced or voided.
 *
 * Every other proforma counts from the moment the cycle or a person creates
 * it, drafts included. Drafts are not issued until someone clicks Issue, but
 * their link works, reminders go out and merchants pay them, so leaving them
 * out made the funnel read 3 raised while 68 proformas existed (rehearsal
 * B4). A lapsed proforma was raised too; it simply was not paid.
 */
export const NOT_RAISED_STATUSES = ["cancelled", "superseded"] as const

/** Whether an invoice in this status counts as raised (see `NOT_RAISED_STATUSES`). */
export function isRaisedInvoice(status: string): boolean {
  return !(NOT_RAISED_STATUSES as readonly string[]).includes(status)
}

/** `NOT_RAISED_STATUSES` as a quoted SQL list, for a `status NOT IN (...)` filter. */
export function notRaisedStatusSql(): string {
  return NOT_RAISED_STATUSES.map((status) => `'${status}'`).join(", ")
}

/**
 * The Overview funnel's raised, opened, reminded and sessions stages as SQL
 * over `renewal_invoices i`. Every stage counts raised invoices only, the
 * same set `engagementMetrics` uses for Analytics, so a later stage can never
 * read more than raised and the two screens agree. No placeholders.
 */
export function overviewFunnelStagesSql(): string {
  const raised = `i.status NOT IN (${notRaisedStatusSql()})`
  return [
    `SUM(${raised}) AS raised`,
    `SUM(${raised} AND i.open_count > 0) AS opened`,
    `SUM(${raised} AND EXISTS (SELECT 1 FROM renewal_dispatches d
                    WHERE d.invoice_id = i.id AND d.status = 'sent'
                      AND d.dispatch_type IN ('reminder_first','reminder_second','reminder_final'))) AS reminded`,
    `SUM(${raised} AND EXISTS (SELECT 1 FROM renewal_payment_sessions s
                    WHERE s.invoice_id = i.id AND s.cap_session_number IS NOT NULL)) AS sessions`,
  ].join(",\n         ")
}

const raisedOnly = (invoices: readonly InvoiceFact[]): InvoiceFact[] =>
  invoices.filter((invoice) => isRaisedInvoice(invoice.status))

export function percent(numerator: number, denominator: number): number | null {
  if (denominator === 0) {
    return null
  }
  return Math.round((numerator / denominator) * 1000) / 10
}

export function median(values: readonly number[]): number | null {
  if (values.length === 0) {
    return null
  }
  const sorted = [...values].sort((a, b) => a - b)
  const middle = Math.floor(sorted.length / 2)
  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2
}

/** Hours between two UTC DATETIME strings. Null when either is missing. */
export function hoursBetween(from: string | null, to: string | null): number | null {
  if (!from || !to) {
    return null
  }
  const a = new Date(from.includes("T") ? from : `${from.replace(" ", "T")}Z`).getTime()
  const b = new Date(to.includes("T") ? to : `${to.replace(" ", "T")}Z`).getTime()
  if (Number.isNaN(a) || Number.isNaN(b)) {
    return null
  }
  return Math.round(((b - a) / 3_600_000) * 10) / 10
}

export type RenewalMetrics = {
  due: number
  renewable: number
  renewed: number
  nonRenewed: number
  potentialMinor: number
  collectedMinor: number
  collectionRate: number | null
  retentionRate: number | null
  termMix: { annually: number; biAnnually: number }
  groupedShare: number | null
}

export function renewalMetrics(cohort: readonly CohortOutlet[], invoices: readonly InvoiceFact[]): RenewalMetrics {
  const billable = cohort.filter((outlet) => outlet.billedBy === "slurp")
  const renewable = billable.filter((outlet) => !outlet.billingHold && !outlet.blocked)
  const renewed = renewable.filter((outlet) => outlet.state === "renewed")
  const nonRenewed = renewable.filter((outlet) => outlet.state === "non_renewed")
  const paid = invoices.filter((invoice) => invoice.status === "paid")
  const raised = raisedOnly(invoices)
  const potentialMinor = renewable.reduce((sum, outlet) => sum + (outlet.priceMinor ?? 0), 0)
  const collectedMinor = paid.reduce((sum, invoice) => sum + invoice.totalMinor, 0)
  return {
    due: cohort.length,
    renewable: renewable.length,
    renewed: renewed.length,
    nonRenewed: nonRenewed.length,
    potentialMinor,
    collectedMinor,
    collectionRate: percent(collectedMinor, potentialMinor),
    retentionRate: percent(renewed.length, renewable.length),
    termMix: {
      annually: paid.filter((invoice) => invoice.billingPlanSelected === "annually").length,
      biAnnually: paid.filter((invoice) => invoice.billingPlanSelected === "bi_annually").length,
    },
    groupedShare: percent(raised.filter((invoice) => invoice.isGrouped).length, raised.length),
  }
}

export type NonRenewalMetrics = {
  /** Renewable outlets in the cohort that did not renew. */
  nonRenewed: number
  /** Of those, how many have a reason recorded. */
  recorded: number
  unrecorded: number
  /** Share of recorded reasons that are temporary (freeze, temporary closure). */
  temporaryShare: number | null
  /** Every reason, most common first; share is of the recorded total. */
  byReason: Array<{ reason: string; label: string; temporary: boolean; count: number; share: number | null }>
}

/**
 * Why the cohort's non-renewed outlets left, by the reason staff recorded.
 * Counted over the same renewable, non-renewed outlets as `renewalMetrics`,
 * so the two cards always agree on the total.
 */
export function nonRenewalMetrics(cohort: readonly CohortOutlet[]): NonRenewalMetrics {
  const nonRenewed = cohort.filter(
    (outlet) => outlet.billedBy === "slurp" && !outlet.billingHold && !outlet.blocked && outlet.state === "non_renewed"
  )
  const counts = new Map<string, number>()
  for (const outlet of nonRenewed) {
    if (outlet.nonRenewalReason) {
      counts.set(outlet.nonRenewalReason, (counts.get(outlet.nonRenewalReason) ?? 0) + 1)
    }
  }
  const recorded = [...counts.values()].reduce((sum, count) => sum + count, 0)
  const byReason = NON_RENEWAL_REASONS.map((reason) => ({
    reason: reason.value as string,
    label: reason.label as string,
    temporary: reason.temporary as boolean,
    count: counts.get(reason.value) ?? 0,
    share: percent(counts.get(reason.value) ?? 0, recorded),
  })).sort((a, b) => b.count - a.count)
  const temporary = byReason.filter((entry) => entry.temporary).reduce((sum, entry) => sum + entry.count, 0)
  return {
    nonRenewed: nonRenewed.length,
    recorded,
    unrecorded: nonRenewed.length - recorded,
    temporaryShare: percent(temporary, recorded),
    byReason,
  }
}

export type EngagementMetrics = {
  invoicesRaised: number
  opened: number
  openRate: number | null
  neverOpened: number
  paidAfterOpen: number
  linkToPaymentRate: number | null
  medianHoursToFirstOpen: number | null
  sessionsStarted: number
  reminded: number
  remindedRate: number | null
  messagesFailed: number
}

export function engagementMetrics(invoices: readonly InvoiceFact[]): EngagementMetrics {
  const raised = raisedOnly(invoices)
  const opened = raised.filter((invoice) => invoice.openCount > 0)
  const paidAfterOpen = opened.filter((invoice) => invoice.status === "paid")
  const hours = raised
    .map((invoice) => hoursBetween(invoice.createdAt, invoice.firstOpenedAt))
    .filter((value): value is number => value !== null && value >= 0)
  return {
    invoicesRaised: raised.length,
    opened: opened.length,
    openRate: percent(opened.length, raised.length),
    neverOpened: raised.length - opened.length,
    paidAfterOpen: paidAfterOpen.length,
    linkToPaymentRate: percent(paidAfterOpen.length, opened.length),
    medianHoursToFirstOpen: median(hours),
    sessionsStarted: raised.filter((invoice) => invoice.hasSession).length,
    reminded: raised.filter((invoice) => invoice.reminded).length,
    remindedRate: percent(raised.filter((invoice) => invoice.reminded).length, raised.length),
    messagesFailed: raised.reduce((sum, invoice) => sum + (invoice.messagesFailed ?? 0), 0),
  }
}

export type PricingMetrics = {
  reductionsMinor: number
  increasesMinor: number
  assignmentOverrides: number
  cycleOverrides: number
  cycleOverrideMinor: number
}

/** Reductions and increases are reported separately and never netted. */
export function pricingMetrics(lines: readonly LineFact[], activeAssignmentOverrides: number): PricingMetrics {
  const paidLines = lines.filter((line) => line.invoicePaid)
  return {
    reductionsMinor: paidLines.filter((line) => line.adjustmentMinor < 0).reduce((sum, line) => sum + Math.abs(line.adjustmentMinor), 0),
    increasesMinor: paidLines.filter((line) => line.adjustmentMinor > 0).reduce((sum, line) => sum + line.adjustmentMinor, 0),
    assignmentOverrides: activeAssignmentOverrides,
    cycleOverrides: lines.filter((line) => line.cycleOverrideMinor !== null).length,
    cycleOverrideMinor: lines.filter((line) => line.cycleOverrideMinor !== null).reduce((sum, line) => sum + (line.cycleOverrideMinor ?? 0), 0),
  }
}

export type OperationsMetrics = {
  actionsOpen: number
  actionsBlocking: number
  averageDaysOpen: number | null
  medianDaysToPay: number | null
  paidOffline: number
  paidOfflineMinor: number
  reconciledBySweep: number
}

export function operationsMetrics(actions: readonly ActionFact[], invoices: readonly InvoiceFact[]): OperationsMetrics {
  const paid = invoices.filter((invoice) => invoice.status === "paid")
  const daysToPay = paid
    .map((invoice) => hoursBetween(invoice.createdAt, invoice.paidAt))
    .filter((value): value is number => value !== null && value >= 0)
    .map((hours) => Math.round((hours / 24) * 10) / 10)
  const offline = paid.filter((invoice) => invoice.paidVia === "manual")
  return {
    actionsOpen: actions.length,
    actionsBlocking: actions.filter((action) => action.severity === "blocking").length,
    averageDaysOpen: actions.length
      ? Math.round((actions.reduce((sum, action) => sum + action.ageDays, 0) / actions.length) * 10) / 10
      : null,
    medianDaysToPay: median(daysToPay),
    paidOffline: offline.length,
    paidOfflineMinor: offline.reduce((sum, invoice) => sum + invoice.totalMinor, 0),
    reconciledBySweep: paid.filter((invoice) => invoice.reconciledBySweep).length,
  }
}

export type MonthBar = { month: string; potentialMinor: number; collectedMinor: number }

/** Potential per expiry month against collected per paid month, for the bar chart. */
export function monthlyBars(
  outlets: readonly CohortOutlet[],
  invoices: readonly InvoiceFact[],
  months: readonly string[]
): MonthBar[] {
  return months.map((month) => ({
    month,
    potentialMinor: outlets
      .filter((outlet) => outlet.billedBy === "slurp" && !outlet.billingHold && outlet.validUntilDate.startsWith(month))
      .reduce((sum, outlet) => sum + (outlet.priceMinor ?? 0), 0),
    collectedMinor: invoices
      .filter((invoice) => invoice.status === "paid" && (invoice.paidAt ?? "").startsWith(month))
      .reduce((sum, invoice) => sum + invoice.totalMinor, 0),
  }))
}
