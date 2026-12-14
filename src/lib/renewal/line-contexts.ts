/**
 * Each invoice line with the plan and assignment that price it, for term
 * switching and for naming the terms an invoice can take.
 *
 * Its own module so both the merchant's page (`public-invoice.ts`) and the
 * stored PDF (`invoice-pdf.ts`) can read it without importing each other.
 */

import getPool, { type Queryable } from "../db.ts"

import type { InvoiceItemRecord, InvoiceRecord } from "./invoices.ts"
import { getPlan, listAssignments } from "./plans.ts"
import type { LineContext } from "./term-change.ts"

/**
 * Attach the plan and assignment each line was priced from.
 *
 * Superseded assignments are included on purpose: the line points at the
 * assignment that priced it, and that row may since have been replaced.
 */
export async function loadLineContexts(
  invoice: InvoiceRecord,
  items: readonly InvoiceItemRecord[],
  db: Queryable = getPool()
): Promise<LineContext[]> {
  const planIds = [...new Set(items.map((item) => item.planId).filter(Boolean))] as string[]
  const plans = new Map(
    (await Promise.all(planIds.map((id) => getPlan(id, db)))).flatMap((plan) =>
      plan ? [[plan.id, plan] as const] : []
    )
  )
  const assignments = new Map(
    (
      await listAssignments(
        { franchiseId: invoice.franchiseId, includeSuperseded: true },
        db
      )
    ).map((assignment) => [assignment.id, assignment] as const)
  )

  return items.map((item) => ({
    itemId: item.id,
    outletId: item.outletId,
    plan: item.planId ? plans.get(item.planId) ?? null : null,
    assignment: item.assignmentId ? assignments.get(item.assignmentId) ?? null : null,
    cycleOverrideMinor: item.cycleOverrideMinor,
    previousValidUntilDate: item.previousValidUntil
      ? item.previousValidUntil.slice(0, 10)
      : null,
  }))
}
