/**
 * The staff switches that decide whether SIMS bills an outlet at all.
 *
 *  - **Grouped invoice** (per franchise): outlets sharing an expiry date go
 *    on one proforma instead of one each.
 *  - **Billed by** (per outlet): Slurp, or a reseller who invoices the
 *    merchant themselves. A reseller needs a name.
 *  - **Billing hold** (per outlet): SIMS raises nothing for the outlet until
 *    the hold is lifted. A hold needs a reason, so the next person knows why.
 *  - **Active** (per outlet): an inactive outlet is out of the renewal module
 *    entirely. Setting it by hand, on or off, records
 *    `activity_set_by = 'staff'`, and the POS sync never changes it again: a
 *    person's decision wins over POS status in both directions. Sending the
 *    current value pins it the same way (e.g. "keep it on" for an outlet POS
 *    wrongly reports closed).
 *
 * Validation and the before-and-after diff live here, pure, so the rules are
 * unit-tested; `billing-switches.ts` only reads and writes rows.
 */

import type { ActivitySetBy } from "./subscription-sync.ts"

export type OutletSwitches = {
  isActive: boolean
  activitySetBy: ActivitySetBy | null
  billingHold: boolean
  holdReason: string | null
  billedBy: "slurp" | "reseller"
  resellerName: string | null
}

export type OutletSwitchPatch = {
  isActive?: boolean
  billingHold?: boolean
  holdReason?: string | null
  billedBy?: "slurp" | "reseller"
  resellerName?: string | null
}

export type SwitchFieldError = { field: string; message: string }

export type SwitchEvent = {
  eventType: "outlet_active_changed" | "billing_hold_changed" | "billed_by_changed" | "group_invoice_changed"
  from: Record<string, unknown>
  to: Record<string, unknown>
  /** Why, when a bulk writer knows (the renewal book's "Status TERMINATED"). Shown in the history. */
  reason?: string
}

/** What `renewal_subscription_events.payload_json` holds for a switch event. */
export type SwitchEventPayload = {
  from?: Record<string, unknown>
  to?: Record<string, unknown>
  source?: string
  reason?: string
}

/** The stored payload: before and after, plus the writer and the reason when there are any. */
export function switchEventPayload(event: SwitchEvent, source?: string): SwitchEventPayload {
  return {
    from: event.from,
    to: event.to,
    ...(source ? { source } : {}),
    ...(event.reason ? { reason: event.reason } : {}),
  }
}

/** One history line: what changed, why (when recorded), and "(renewal book import)" for the import's. */
export function switchHistorySummary(eventType: string, payload: SwitchEventPayload): string {
  const what = describeSwitchEvent(eventType, payload.to ?? {}, payload.from ?? {})
  const why = typeof payload.reason === "string" && payload.reason.trim() ? ` (${payload.reason.trim()})` : ""
  return `${what}${why}${payload.source === "renewal_book_import" ? " (renewal book import)" : ""}`
}

const HOLD_REASON_MAX = 500
const RESELLER_NAME_MAX = 255

function text(value: unknown): string | null | undefined {
  if (value === undefined) return undefined
  if (value === null) return null
  if (typeof value !== "string") return undefined
  const trimmed = value.trim()
  return trimmed === "" ? null : trimmed
}

/**
 * Validate a change to one outlet's switches against the outlet as it stands.
 *
 * The result is the full set of columns to write. A hold carries its reason
 * and a reseller its name, both judged on the outcome rather than the patch,
 * so a request that only changes the reason of an existing hold is fine and
 * one that clears the reason of a live hold is refused. Lifting a hold or
 * returning to Slurp billing clears the reason or name, so a stale one never
 * reappears with the next hold.
 */
export function validateOutletSwitchPatch(
  input: Record<string, unknown>,
  current: OutletSwitches
): { ok: true; next: OutletSwitches } | { ok: false; errors: SwitchFieldError[] } {
  const errors: SwitchFieldError[] = []
  const next: OutletSwitches = { ...current }

  if (input.isActive !== undefined) {
    if (typeof input.isActive !== "boolean") {
      errors.push({ field: "isActive", message: "On or off." })
    } else {
      next.isActive = input.isActive
      next.activitySetBy = "staff"
    }
  }

  if (input.billingHold !== undefined && typeof input.billingHold !== "boolean") {
    errors.push({ field: "billingHold", message: "On or off." })
  } else if (input.billingHold !== undefined) {
    next.billingHold = input.billingHold as boolean
  }
  if (input.holdReason !== undefined) {
    const reason = text(input.holdReason)
    if (reason === undefined) {
      errors.push({ field: "holdReason", message: "Enter text." })
    } else if (reason !== null && reason.length > HOLD_REASON_MAX) {
      errors.push({ field: "holdReason", message: `Keep it under ${HOLD_REASON_MAX} characters.` })
    } else {
      next.holdReason = reason
    }
  }
  if (next.billingHold && !next.holdReason) {
    errors.push({ field: "holdReason", message: "Say why the outlet is on hold." })
  }
  if (!next.billingHold) {
    next.holdReason = null
  }

  if (input.billedBy !== undefined) {
    if (input.billedBy === "slurp" || input.billedBy === "reseller") {
      next.billedBy = input.billedBy
    } else {
      errors.push({ field: "billedBy", message: "Slurp or a reseller." })
    }
  }
  if (input.resellerName !== undefined) {
    const name = text(input.resellerName)
    if (name === undefined) {
      errors.push({ field: "resellerName", message: "Enter text." })
    } else if (name !== null && name.length > RESELLER_NAME_MAX) {
      errors.push({ field: "resellerName", message: `Keep it under ${RESELLER_NAME_MAX} characters.` })
    } else {
      next.resellerName = name
    }
  }
  if (next.billedBy === "reseller" && !next.resellerName) {
    errors.push({ field: "resellerName", message: "Name the reseller who bills this outlet." })
  }
  if (next.billedBy === "slurp") {
    next.resellerName = null
  }

  return errors.length > 0 ? { ok: false, errors } : { ok: true, next }
}

/** One audit event per switch that actually changed, with before and after. */
export function outletSwitchEvents(current: OutletSwitches, next: OutletSwitches): SwitchEvent[] {
  const events: SwitchEvent[] = []
  if (current.isActive !== next.isActive || current.activitySetBy !== next.activitySetBy) {
    events.push({
      eventType: "outlet_active_changed",
      from: { isActive: current.isActive, activitySetBy: current.activitySetBy },
      to: { isActive: next.isActive, activitySetBy: next.activitySetBy },
    })
  }
  if (current.billingHold !== next.billingHold || current.holdReason !== next.holdReason) {
    events.push({
      eventType: "billing_hold_changed",
      from: { billingHold: current.billingHold, holdReason: current.holdReason },
      to: { billingHold: next.billingHold, holdReason: next.holdReason },
    })
  }
  if (current.billedBy !== next.billedBy || current.resellerName !== next.resellerName) {
    events.push({
      eventType: "billed_by_changed",
      from: { billedBy: current.billedBy, resellerName: current.resellerName },
      to: { billedBy: next.billedBy, resellerName: next.resellerName },
    })
  }
  return events
}

/** The franchise switch's event, or null when nothing changed. */
export function groupInvoiceEvent(current: boolean, next: boolean): SwitchEvent | null {
  return current === next
    ? null
    : { eventType: "group_invoice_changed", from: { groupInvoiceEnabled: current }, to: { groupInvoiceEnabled: next } }
}

/** A plain-language line for the history list. */
export function describeSwitchEvent(
  eventType: string,
  to: Record<string, unknown>,
  from: Record<string, unknown> = {}
): string {
  switch (eventType) {
    case "outlet_active_changed":
      if (from.isActive === to.isActive) {
        return to.isActive ? "Kept on for renewals, whatever POS reports" : "Kept off for renewals, whatever POS reports"
      }
      return to.isActive ? "Switched on for renewals" : "Switched off for renewals"
    case "billing_hold_changed":
      return to.billingHold ? `Put on billing hold: ${String(to.holdReason ?? "")}` : "Billing hold lifted"
    case "billed_by_changed":
      return to.billedBy === "reseller" ? `Billed by reseller ${String(to.resellerName ?? "")}` : "Billed by Slurp"
    case "group_invoice_changed":
      return to.groupInvoiceEnabled ? "Grouped invoice switched on" : "Grouped invoice switched off"
    default:
      return eventType
  }
}
