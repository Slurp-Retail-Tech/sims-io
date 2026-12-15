/**
 * The SQL the renewal book import runs for outlet flags and billing profiles,
 * built here, pure, so tests can check every column it names against the
 * migrations (a column that does not exist fails only at commit, which a dry
 * run never reaches).
 *
 * Outlet flags go through the same rules and audit events as the staff
 * billing switches (migration 046): switching an outlet off records
 * `activity_set_by = 'staff'`, so the POS sync never switches it back on,
 * and each switch that changes gets one `renewal_subscription_events` row.
 */

import { outletSwitchEvents } from "./billing-switches-rules.ts"
import type { OutletSwitches, SwitchEvent } from "./billing-switches-rules.ts"
import type { OutletExpectation, ProfileFields, SubscriptionFlagChanges } from "./book-import-plan.ts"

/** Recorded on every audit event the import writes, beside who ran it. */
export const BOOK_IMPORT_EVENT_SOURCE = "renewal_book_import"

/** The outlet columns the import writes, in order. Checked against the migrations in tests. */
export const OUTLET_UPDATE_COLUMNS = [
  "is_active",
  "activity_set_by",
  "billing_hold",
  "hold_reason",
  "billed_by",
  "reseller_name",
  "ship_to_address",
] as const

export type OutletRowState = OutletSwitches & { shipToAddress: string | null }

export type OutletUpdate = {
  next: OutletRowState
  /** One per switch that changed, for `recordSwitchEvent`. The ship-to address is not a switch. */
  events: SwitchEvent[]
  /** Null when nothing changes. Values end with the subscription id and franchise key. */
  sql: string | null
  values: unknown[]
  /**
   * Changes left out because staff changed what they depend on after the
   * plan was made, by name ("switch off", "billing hold", ...). The row is
   * reported; SIMS is kept.
   */
  skipped: string[]
}

/**
 * Apply the import's changes to an outlet as it stands (read under lock).
 * Switching off pins `activity_set_by = 'staff'`: the import acts for the
 * person who ran it, and the switch event carries the book's reason.
 *
 * Each change applies only while the fields it depends on still hold what
 * the plan saw (`expected`). Staff can change an outlet's switches between
 * the plan and this lock (the switches page locks the outlet, not the
 * franchise); their change wins and the change is listed in `skipped`. One
 * already made the same way (switched off, on hold) is simply not repeated.
 */
export function buildOutletUpdate(
  current: OutletRowState,
  changes: SubscriptionFlagChanges,
  subscriptionId: string,
  franchiseKey: string,
  expected: OutletExpectation | null = null
): OutletUpdate {
  const next: OutletRowState = { ...current }
  const skipped: string[] = []
  if (changes.isActive === false && current.isActive) {
    if (expected && (!expected.isActive || current.activitySetBy !== expected.activitySetBy)) {
      skipped.push("switch off")
    } else {
      next.isActive = false
      next.activitySetBy = "staff"
    }
  }
  if (changes.billingHold === true && !current.billingHold) {
    if (expected && expected.billingHold !== current.billingHold) {
      skipped.push("billing hold")
    } else {
      next.billingHold = true
      next.holdReason = changes.holdReason ?? current.holdReason
    }
  }
  if (changes.billedBy === "reseller") {
    if (expected && current.billedBy !== expected.billedBy) {
      skipped.push("reseller billing")
    } else {
      next.billedBy = "reseller"
      next.resellerName = changes.resellerName ?? current.resellerName
    }
  }
  if (changes.shipToAddress !== undefined && changes.shipToAddress !== current.shipToAddress) {
    if (expected && current.shipToAddress !== expected.shipToAddress) {
      skipped.push("ship-to address")
    } else {
      next.shipToAddress = changes.shipToAddress
    }
  }

  const events = outletSwitchEvents(current, next).map((event) =>
    event.eventType === "outlet_active_changed" && changes.offReason ? { ...event, reason: changes.offReason } : event
  )
  if (events.length === 0 && next.shipToAddress === current.shipToAddress) {
    return { next, events, sql: null, values: [], skipped }
  }
  return {
    next,
    events,
    skipped,
    sql: `UPDATE outlet_subscriptions SET ${OUTLET_UPDATE_COLUMNS.map((column) => `${column} = ?`).join(", ")}
           WHERE id = ? AND franchise_id = ? AND deleted_at IS NULL`,
    values: [
      next.isActive ? 1 : 0,
      next.activitySetBy,
      next.billingHold ? 1 : 0,
      next.holdReason,
      next.billedBy,
      next.resellerName,
      next.shipToAddress,
      subscriptionId,
      franchiseKey,
    ],
  }
}

/** Profile fields to columns. Order matters for `fill`: see `buildProfileWrite`. */
export const PROFILE_COLUMNS: ReadonlyArray<[keyof ProfileFields, string]> = [
  ["legalName", "legal_name"],
  ["regNoType", "reg_no_type"],
  ["registrationNo", "registration_no"],
  ["oldRegistrationNo", "old_registration_no"],
  ["tin", "tin"],
  ["sstNo", "sst_no"],
  ["postcode", "billing_postcode"],
  ["state", "billing_state"],
  ["street", "billing_street"],
]

/** Which column decides whether a field counts as empty, for `fill`. */
const FILL_GUARD: Partial<Record<keyof ProfileFields, string>> = {
  regNoType: "registration_no",
  postcode: "billing_street",
  state: "billing_street",
}

export type ProfileWrite = {
  sql: string
  values: unknown[]
  /** For an UPDATE: the row must match exactly one profile, or someone changed it under the import. */
  expectOneRow: boolean
}

/**
 * The write for a planned billing profile.
 *
 * - `create`: a new profile, `source = 'renewal_book'`, `match_status = 'auto'`.
 * - `update`: the book's own unconfirmed profile, and only while it still is
 *   (`WHERE source = 'renewal_book' AND match_status = 'auto'`).
 * - `fill`: only columns that are empty now. MySQL assigns SET columns left
 *   to right and later ones see earlier results, so the registration type
 *   and the postcode, state and country are assigned before the number and
 *   the street they follow.
 */
export function buildProfileWrite(
  mode: "create" | "update" | "fill",
  franchiseKey: string,
  fields: Partial<ProfileFields>,
  userId: string
): ProfileWrite {
  const present = PROFILE_COLUMNS.filter(([field]) => fields[field] !== undefined)

  if (mode === "create") {
    const columns = present.map(([, column]) => column)
    const values = present.map(([field]) => fields[field] ?? null)
    return {
      sql: `INSERT INTO renewal_billing_profiles
              (franchise_id, ${[...columns, "billing_country", "source", "match_status", "updated_by_user_id"].join(", ")})
            VALUES (?, ${columns.map(() => "?").join(", ")}${columns.length ? ", " : ""}?, 'renewal_book', 'auto', ?)`,
      values: [franchiseKey, ...values, fields.street ? "MY" : null, userId],
      expectOneRow: true,
    }
  }

  const sets: string[] = []
  const values: unknown[] = []
  if (mode === "update") {
    for (const [field, column] of present) {
      sets.push(`${column} = ?`)
      values.push(fields[field] ?? null)
    }
    if (fields.street) sets.push("billing_country = COALESCE(billing_country, 'MY')")
  } else {
    if (fields.street) sets.push("billing_country = CASE WHEN billing_street IS NULL OR billing_street = '' THEN COALESCE(billing_country, 'MY') ELSE billing_country END")
    for (const [field, column] of present) {
      const guard = FILL_GUARD[field] ?? column
      sets.push(`${column} = CASE WHEN ${guard} IS NULL OR ${guard} = '' THEN ? ELSE ${column} END`)
      values.push(fields[field] ?? null)
    }
  }
  sets.push("updated_by_user_id = ?")
  values.push(userId, franchiseKey)
  return {
    sql: `UPDATE renewal_billing_profiles SET ${sets.join(", ")}
           WHERE franchise_id = ?${mode === "update" ? " AND source = 'renewal_book' AND match_status = 'auto'" : ""}`,
    values,
    expectOneRow: mode === "update",
  }
}
