/**
 * The database half of the pilot scope and the missing-expiry check.
 *
 * Decisions live in `cycle-scope.ts`, which is pure and tested. This file
 * reads what those decisions need and writes the entries they chose.
 */

import getPool, { type Queryable } from "../db.ts"
import type { ResultSetHeader, RowDataPacket } from "mysql2/promise"

import { raiseAction } from "./actions-required.ts"
import {
  planMissingExpiryEntries,
  resolveScopeFranchiseKeys,
} from "./cycle-scope.ts"
import type { CycleScope } from "./cycle-scope.ts"
import type { RenewalSettings } from "./settings.ts"

/** The scope as the settings hold it. */
export function cycleScopeFrom(settings: Pick<RenewalSettings, "cycleScopeExpiryFrom" | "cycleScopeFranchiseIds">): CycleScope {
  return {
    expiryFrom: settings.cycleScopeExpiryFrom,
    franchiseIds: settings.cycleScopeFranchiseIds,
  }
}

/**
 * Every franchise key the scope admits, each listed id widened to the other
 * identifier of the same merchant (POS id and FID). Empty when the scope
 * names no franchises, which admits all of them.
 */
export async function loadScopeFranchiseKeys(
  scope: CycleScope,
  db: Queryable = getPool()
): Promise<Set<string>> {
  if (scope.franchiseIds.length === 0) {
    return new Set()
  }
  const [rows] = await db.query<RowDataPacket[]>(
    `SELECT external_id, fid FROM merchants WHERE external_id IN (?) OR fid IN (?)`,
    [scope.franchiseIds, scope.franchiseIds]
  )
  return resolveScopeFranchiseKeys(
    scope,
    (rows as Array<{ external_id: string; fid: string | null }>).map((row) => ({
      externalId: String(row.external_id),
      fid: row.fid === null ? null : String(row.fid),
    }))
  )
}

/**
 * Raise `missing_valid_until` for active, Slurp-billed outlets that have no
 * expiry date, and close the entries whose outlet no longer qualifies. Such an
 * outlet can never enter the cycle's date range, so without this it would be
 * invisible rather than blocked. With a pilot scope set, only outlets of the
 * listed franchises are raised, and a date-only scope raises none (see
 * `planMissingExpiryEntries`).
 */
export async function sweepMissingValidUntil(
  scope: CycleScope,
  scopeKeys: ReadonlySet<string>,
  db: Queryable = getPool()
): Promise<{ raised: number; resolved: number }> {
  const [missingRows] = await db.query<RowDataPacket[]>(
    `SELECT franchise_id, outlet_id, central_id, billed_by, billing_hold
       FROM outlet_subscriptions
      WHERE deleted_at IS NULL AND is_active = 1 AND valid_until IS NULL
      ORDER BY franchise_id ASC, outlet_id ASC`
  )
  const [openRows] = await db.query<RowDataPacket[]>(
    `SELECT id, franchise_id, outlet_id, invoice_id FROM renewal_actions_required
      WHERE status = 'open' AND reason = 'missing_valid_until'`
  )

  const missing = (
    missingRows as Array<{
      franchise_id: string
      outlet_id: string
      central_id: string | null
      billed_by: "slurp" | "reseller"
      billing_hold: number
    }>
  ).map((row) => ({
    franchiseId: row.franchise_id,
    outletId: row.outlet_id,
    centralId: row.central_id,
    validUntilDate: null,
    billedBy: row.billed_by,
    billingHold: Number(row.billing_hold) === 1,
  }))
  const open = (
    openRows as Array<{ id: string; franchise_id: string; outlet_id: string | null; invoice_id: string | null }>
  ).map((row) => ({
    id: String(row.id),
    franchiseId: row.franchise_id,
    outletId: row.outlet_id,
    invoiceId: row.invoice_id === null ? null : String(row.invoice_id),
  }))

  const plan = planMissingExpiryEntries(missing, open, scope, scopeKeys)

  for (const row of plan.raise) {
    await raiseAction(
      {
        franchiseId: row.franchiseId,
        outletId: row.outletId,
        centralId: row.centralId,
        reason: "missing_valid_until",
        detail: "SIMS has no expiry date for this active outlet, so the nightly check cannot invoice it. Correct the expiry in POS; the next sync brings it in.",
        daysToExpiry: null,
      },
      db
    )
  }

  let resolved = 0
  if (plan.resolveIds.length > 0) {
    const [result] = await db.query<ResultSetHeader>(
      `UPDATE renewal_actions_required
          SET status = 'resolved', resolved_at = NOW(3)
        WHERE status = 'open' AND id IN (?)`,
      [plan.resolveIds]
    )
    resolved = result.affectedRows
  }

  return { raised: plan.raise.length, resolved }
}
