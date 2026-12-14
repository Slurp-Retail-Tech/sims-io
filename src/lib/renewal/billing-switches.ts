/**
 * The database half of the staff billing switches.
 *
 * Every rule lives in `billing-switches-rules.ts`, which is pure and tested.
 * This file loads a franchise's switches, writes a change under a row lock,
 * and records one `renewal_subscription_events` row per switch that changed,
 * the way `renewal_invoice_events` records invoice changes.
 */

import getPool, { withTransaction, type Queryable } from "../db.ts"
import type { PoolConnection, ResultSetHeader, RowDataPacket } from "mysql2/promise"

import {
  describeSwitchEvent,
  groupInvoiceEvent,
  outletSwitchEvents,
  validateOutletSwitchPatch,
} from "./billing-switches-rules.ts"
import type { OutletSwitches, SwitchEvent, SwitchFieldError } from "./billing-switches-rules.ts"
import { isPosStatusClosed, type ActivitySetBy } from "./subscription-sync.ts"
import { loadRenewalSettings } from "./settings.ts"

export type SwitchOutlet = OutletSwitches & {
  outletId: string
  outletName: string | null
  validUntilDate: string | null
  /** The outlet status POS last reported, for context beside the switch. */
  posStatus: string | null
  /** POS reports a status listed as closed in Settings. */
  posReportsClosed: boolean
}

export type SwitchHistoryEntry = {
  id: string
  outletId: string | null
  eventType: string
  summary: string
  actorName: string | null
  createdAt: string
}

export type FranchiseSwitches = {
  franchiseId: string
  name: string | null
  fid: string | null
  groupInvoiceEnabled: boolean
  outlets: SwitchOutlet[]
  history: SwitchHistoryEntry[]
}

type OutletRow = RowDataPacket & {
  outlet_id: string
  outlet_name: string | null
  valid_until_date: string | null
  status: string | null
  is_active: number
  activity_set_by: ActivitySetBy | null
  billing_hold: number
  hold_reason: string | null
  billed_by: "slurp" | "reseller"
  reseller_name: string | null
}

function toSwitches(row: OutletRow): OutletSwitches {
  return {
    isActive: Number(row.is_active) === 1,
    activitySetBy: row.activity_set_by,
    billingHold: Number(row.billing_hold) === 1,
    holdReason: row.hold_reason,
    billedBy: row.billed_by,
    resellerName: row.reseller_name,
  }
}

/**
 * A franchise's switches: the grouped-invoice flag and every outlet, active
 * or not, so an outlet switched off can be switched back on. Null when SIMS
 * holds no subscription under the franchise.
 */
export async function loadFranchiseSwitches(
  franchiseId: string,
  db: Queryable = getPool()
): Promise<FranchiseSwitches | null> {
  const [[outletRows], [settingRows], [merchantRows], [eventRows], renewalSettings] = await Promise.all([
    db.query<OutletRow[]>(
      `SELECT outlet_id, outlet_name, valid_until_date, status, is_active, activity_set_by,
              billing_hold, hold_reason, billed_by, reseller_name
         FROM outlet_subscriptions
        WHERE franchise_id = ? AND deleted_at IS NULL
        ORDER BY outlet_name IS NULL, outlet_name ASC, outlet_id ASC`,
      [franchiseId]
    ),
    db.query<RowDataPacket[]>(
      `SELECT group_invoice_enabled FROM renewal_franchise_settings WHERE franchise_id = ?`,
      [franchiseId]
    ),
    db.query<RowDataPacket[]>(`SELECT name, fid FROM merchants WHERE external_id = ? LIMIT 1`, [franchiseId]),
    db.query<RowDataPacket[]>(
      `SELECT e.id, e.outlet_id, e.event_type, e.payload_json, e.created_at, u.name AS actor_name
         FROM renewal_subscription_events e
         LEFT JOIN users u ON u.id = e.actor_user_id
        WHERE e.franchise_id = ?
        ORDER BY e.id DESC LIMIT 20`,
      [franchiseId]
    ),
    loadRenewalSettings(db),
  ])

  if (outletRows.length === 0) {
    return null
  }

  const merchant = merchantRows[0] as { name: string | null; fid: string | null } | undefined
  const setting = settingRows[0] as { group_invoice_enabled: number } | undefined

  return {
    franchiseId,
    name: merchant?.name ?? null,
    fid: merchant?.fid ?? null,
    groupInvoiceEnabled: Number(setting?.group_invoice_enabled ?? 0) === 1,
    outlets: outletRows.map((row) => ({
      ...toSwitches(row),
      outletId: row.outlet_id,
      outletName: row.outlet_name,
      validUntilDate: row.valid_until_date,
      posStatus: row.status,
      posReportsClosed: isPosStatusClosed(row.status, renewalSettings.posClosedStatuses),
    })),
    history: (eventRows as Array<Record<string, unknown>>).map((row) => {
      const payload = parsePayload(row.payload_json)
      return {
        id: String(row.id),
        outletId: (row.outlet_id as string | null) ?? null,
        eventType: String(row.event_type),
        summary:
          describeSwitchEvent(String(row.event_type), payload.to ?? {}, payload.from ?? {}) +
          (payload.source === "renewal_book_import" ? " (renewal book import)" : ""),
        actorName: (row.actor_name as string | null) ?? null,
        createdAt: String(row.created_at),
      }
    }),
  }
}

export type SwitchOutcome =
  | { ok: true; changed: number }
  | { ok: false; status: 404 | 422; message: string; errors?: SwitchFieldError[] }

/** Switch grouped invoicing on or off for a franchise, recording the change. */
export async function setGroupInvoiceEnabled(
  franchiseId: string,
  enabled: boolean,
  userId: string | null
): Promise<SwitchOutcome> {
  return withTransaction(async (connection) => {
    await connection.query<ResultSetHeader>(
      `INSERT INTO renewal_franchise_settings (franchise_id)
       VALUES (?)
       ON DUPLICATE KEY UPDATE franchise_id = VALUES(franchise_id)`,
      [franchiseId]
    )
    const [rows] = await connection.query<RowDataPacket[]>(
      `SELECT group_invoice_enabled FROM renewal_franchise_settings WHERE franchise_id = ? FOR UPDATE`,
      [franchiseId]
    )
    const current = Number((rows[0] as { group_invoice_enabled: number } | undefined)?.group_invoice_enabled ?? 0) === 1
    const event = groupInvoiceEvent(current, enabled)
    if (!event) {
      return { ok: true as const, changed: 0 }
    }
    await connection.query<ResultSetHeader>(
      `UPDATE renewal_franchise_settings SET group_invoice_enabled = ?, updated_by_user_id = ? WHERE franchise_id = ?`,
      [enabled ? 1 : 0, userId, franchiseId]
    )
    await recordSwitchEvent(connection, franchiseId, null, event, userId)
    return { ok: true as const, changed: 1 }
  })
}

/**
 * Change one outlet's switches. Validated against the row as it stands under
 * a lock, so two people editing at once cannot leave a hold without a reason.
 */
export async function updateOutletSwitches(
  franchiseId: string,
  outletId: string,
  input: Record<string, unknown>,
  userId: string | null
): Promise<SwitchOutcome> {
  return withTransaction(async (connection) => {
    const [rows] = await connection.query<OutletRow[]>(
      `SELECT outlet_id, outlet_name, valid_until_date, status, is_active, activity_set_by,
              billing_hold, hold_reason, billed_by, reseller_name
         FROM outlet_subscriptions
        WHERE franchise_id = ? AND outlet_id = ? AND deleted_at IS NULL
        FOR UPDATE`,
      [franchiseId, outletId]
    )
    const row = rows[0]
    if (!row) {
      return { ok: false as const, status: 404 as const, message: "Outlet not found." }
    }
    const current = toSwitches(row)
    const validation = validateOutletSwitchPatch(input, current)
    if (!validation.ok) {
      return {
        ok: false as const,
        status: 422 as const,
        message: validation.errors[0]?.message ?? "Invalid change.",
        errors: validation.errors,
      }
    }
    const next = validation.next
    const events = outletSwitchEvents(current, next)
    if (events.length === 0) {
      return { ok: true as const, changed: 0 }
    }

    await connection.query<ResultSetHeader>(
      `UPDATE outlet_subscriptions
          SET is_active = ?, activity_set_by = ?, billing_hold = ?, hold_reason = ?,
              billed_by = ?, reseller_name = ?
        WHERE franchise_id = ? AND outlet_id = ? AND deleted_at IS NULL`,
      [
        next.isActive ? 1 : 0,
        next.activitySetBy,
        next.billingHold ? 1 : 0,
        next.holdReason,
        next.billedBy,
        next.resellerName,
        franchiseId,
        outletId,
      ]
    )
    for (const event of events) {
      await recordSwitchEvent(connection, franchiseId, outletId, event, userId)
    }
    return { ok: true as const, changed: events.length }
  })
}

/**
 * Record one switch change. `source` names a bulk writer (the renewal book
 * import) beside the person who ran it; a change made on the switches page
 * has none.
 */
export async function recordSwitchEvent(
  connection: PoolConnection,
  franchiseId: string,
  outletId: string | null,
  event: SwitchEvent,
  userId: string | null,
  source?: string
): Promise<void> {
  const payload = source ? { from: event.from, to: event.to, source } : { from: event.from, to: event.to }
  await connection.query<ResultSetHeader>(
    `INSERT INTO renewal_subscription_events (franchise_id, outlet_id, event_type, actor_user_id, payload_json)
     VALUES (?, ?, ?, ?, ?)`,
    [franchiseId, outletId, event.eventType, userId, JSON.stringify(payload)]
  )
}

function parsePayload(value: unknown): { from?: Record<string, unknown>; to?: Record<string, unknown>; source?: string } {
  let raw = value
  if (typeof raw === "string") {
    try {
      raw = JSON.parse(raw)
    } catch {
      return {}
    }
  }
  return raw && typeof raw === "object" ? (raw as { from?: Record<string, unknown>; to?: Record<string, unknown>; source?: string }) : {}
}
