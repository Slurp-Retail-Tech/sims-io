/**
 * What a paid proforma's line carries onto its tax invoice.
 *
 * The tax invoice is a separate row with its own INV- number, so its items are
 * copies of the proforma's. Copying column by column in the INSERT let fields
 * drift: the snapshot of the outlet address (047) was added to the proforma
 * line and not to the tax invoice's copy, so the formal document printed no
 * address while the document it settled did. The copy lives here, one field
 * per invoice item column, so a new column is added once and tested.
 *
 * Pure and runtime-free (a type-only import), so the mapping is unit-tested.
 */

import type { InvoiceItemRecord } from "./invoices.ts"
import type { BillingTerm } from "./plan-resolution.ts"

export type TaxInvoiceItemCopy = {
  outletSubscriptionId: string | null
  franchiseId: string
  outletId: string
  centralId: string | null
  outletName: string | null
  /** The outlet address as printed on the proforma it copies. */
  shipToAddress: string | null
  planId: string | null
  assignmentId: string | null
  licensePlan: string | null
  billingPlan: BillingTerm
  catalogAmountMinor: number | null
  effectiveAmountMinor: number
  adjustmentAmountMinor: number
  priceSource: string
  cycleOverrideMinor: number | null
  lineAmountMinor: number
  /** Stored on the line as the invoice's rate, as a decimal string. */
  taxRatePercent: string
  previousValidUntil: string | null
  newValidUntil: string | null
  sortOrder: number
}

export function copyItemForTaxInvoice(
  item: InvoiceItemRecord,
  input: { franchiseId: string; taxRatePercent: number; sortOrder: number }
): TaxInvoiceItemCopy {
  return {
    outletSubscriptionId: item.outletSubscriptionId,
    franchiseId: input.franchiseId,
    outletId: item.outletId,
    centralId: item.centralId,
    outletName: item.outletName,
    shipToAddress: item.shipToAddress,
    planId: item.planId,
    assignmentId: item.assignmentId,
    licensePlan: item.licensePlan,
    billingPlan: item.billingPlan,
    catalogAmountMinor: item.catalogAmountMinor,
    effectiveAmountMinor: item.effectiveAmountMinor,
    adjustmentAmountMinor: item.adjustmentAmountMinor,
    priceSource: item.priceSource,
    cycleOverrideMinor: item.cycleOverrideMinor,
    lineAmountMinor: item.effectiveAmountMinor,
    taxRatePercent: input.taxRatePercent.toFixed(2),
    previousValidUntil: item.previousValidUntil,
    newValidUntil: item.newValidUntil,
    sortOrder: input.sortOrder,
  }
}
