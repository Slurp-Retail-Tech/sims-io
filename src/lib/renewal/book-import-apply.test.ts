import assert from "node:assert/strict"
import { readFileSync, readdirSync } from "node:fs"
import { join } from "node:path"
import test from "node:test"

import type { PoolConnection } from "mysql2/promise"

import { recordSwitchEvent } from "./billing-switches.ts"
import {
  BOOK_IMPORT_EVENT_SOURCE,
  OUTLET_UPDATE_COLUMNS,
  PROFILE_COLUMNS,
  buildOutletUpdate,
  buildProfileWrite,
} from "./book-import-apply.ts"
import type { OutletRowState } from "./book-import-apply.ts"

// Every company, number and address below is invented.

const ROOT = join(import.meta.dirname, "..", "..", "..")
const MIGRATIONS = join(ROOT, "migrations")

/**
 * The columns a table has after every migration: its CREATE TABLE body plus
 * every `ALTER TABLE <table> ... ADD COLUMN`, including those inside the
 * guarded procedures. A column the import writes but no migration adds would
 * fail only at commit, which no dry run reaches.
 */
function columnsIn(sql: string, table: string): Set<string> {
  const columns = new Set<string>()
  const create = new RegExp(`CREATE TABLE (?:IF NOT EXISTS )?\`?${table}\`? \\(([\\s\\S]*?)\\n\\)`, "g")
  for (const match of sql.matchAll(create)) {
    for (const line of match[1].split("\n")) {
      const column = /^\s+`?([a-z_]+)`?\s+(?:[A-Z]+)/.exec(line)
      if (column && !["PRIMARY", "UNIQUE", "INDEX", "KEY", "CONSTRAINT", "FOREIGN"].includes(column[1].toUpperCase())) {
        columns.add(column[1])
      }
    }
  }
  const alter = new RegExp(`ALTER TABLE \`?${table}\`?\\s([^;]*);`, "g")
  for (const match of sql.matchAll(alter)) {
    for (const added of match[1].matchAll(/ADD COLUMN `?([a-z_]+)`?/g)) columns.add(added[1])
  }
  return columns
}

const migrationsSql = readdirSync(MIGRATIONS)
  .filter((name) => name.endsWith(".sql"))
  .sort()
  .map((name) => readFileSync(join(MIGRATIONS, name), "utf8"))
  .join("\n")

function assertColumnsExist(table: string, wanted: readonly string[]): void {
  const fromMigrations = columnsIn(migrationsSql, table)
  assert.ok(fromMigrations.size > 3, `found ${table} in the migrations`)
  for (const column of wanted) {
    assert.ok(fromMigrations.has(column), `${table}.${column} is added by no migration`)
  }
}

const CURRENT: OutletRowState = {
  isActive: true,
  activitySetBy: "pos",
  billingHold: false,
  holdReason: null,
  billedBy: "slurp",
  resellerName: null,
  shipToAddress: null,
}

test("every outlet column the import writes exists, activity_set_by from 046, and inactive_by nowhere", () => {
  assert.ok(OUTLET_UPDATE_COLUMNS.includes("activity_set_by"))
  assertColumnsExist("outlet_subscriptions", OUTLET_UPDATE_COLUMNS)
  assert.match(
    readFileSync(join(MIGRATIONS, "046_renewal_pilot_controls.sql"), "utf8"),
    /ALTER TABLE outlet_subscriptions\s+ADD COLUMN activity_set_by ENUM\('pos','staff'\)/
  )
  assert.equal(columnsIn(migrationsSql, "outlet_subscriptions").has("inactive_by"), false)

  const update = buildOutletUpdate(CURRENT, { isActive: false }, "77", "9001")
  for (const column of [...(update.sql ?? "").matchAll(/(\w+) = \?/g)].map((match) => match[1])) {
    if (column === "id" || column === "franchise_id") continue
    assert.ok(columnsIn(migrationsSql, "outlet_subscriptions").has(column), column)
  }
  assert.doesNotMatch(update.sql ?? "", /inactive_by/)
})

// schema.sql predates the renewal tables; the migrations are where they live.
test("every profile column the import writes exists in the migrations", () => {
  const columns = [...PROFILE_COLUMNS.map(([, column]) => column), "billing_country", "source", "match_status", "updated_by_user_id"]
  assertColumnsExist("renewal_billing_profiles", columns)
})

test("switching an outlet off pins activity_set_by = 'staff' and records one event", () => {
  const update = buildOutletUpdate(CURRENT, { isActive: false }, "77", "9001")
  assert.deepEqual(update.next, { ...CURRENT, isActive: false, activitySetBy: "staff" })
  assert.deepEqual(update.values, [0, "staff", 0, null, "slurp", null, null, "77", "9001"])
  assert.match(update.sql ?? "", /WHERE id = \? AND franchise_id = \? AND deleted_at IS NULL/)
  assert.deepEqual(update.events, [
    {
      eventType: "outlet_active_changed",
      from: { isActive: true, activitySetBy: "pos" },
      to: { isActive: false, activitySetBy: "staff" },
    },
  ])
})

test("hold, reseller and ship-to: one event per switch, none for the address", () => {
  const update = buildOutletUpdate(
    CURRENT,
    { billingHold: true, holdReason: "Renewal book: Freeze", billedBy: "reseller", resellerName: "CONTOH RESELLER", shipToAddress: "LOT 5" },
    "77",
    "9001"
  )
  assert.deepEqual(
    update.events.map((event) => event.eventType),
    ["billing_hold_changed", "billed_by_changed"]
  )
  assert.equal(update.next.isActive, true)
  assert.equal(update.next.activitySetBy, "pos", "the activity switch is untouched")

  const addressOnly = buildOutletUpdate(CURRENT, { shipToAddress: "LOT 5" }, "77", "9001")
  assert.deepEqual(addressOnly.events, [])
  assert.ok(addressOnly.sql)

  assert.equal(buildOutletUpdate(CURRENT, {}, "77", "9001").sql, null)
})

test("the audit event names the importing user and the renewal book import", async () => {
  const calls: Array<{ sql: string; values: unknown[] }> = []
  const connection = {
    query: async (sql: string, values: unknown[]) => {
      calls.push({ sql, values })
      return [{ affectedRows: 1 }, []]
    },
  } as unknown as PoolConnection
  const [event] = buildOutletUpdate(CURRENT, { isActive: false }, "77", "9001").events
  await recordSwitchEvent(connection, "9001", "1", event, "42", BOOK_IMPORT_EVENT_SOURCE)

  assert.equal(calls.length, 1)
  assert.match(calls[0].sql, /INSERT INTO renewal_subscription_events \(franchise_id, outlet_id, event_type, actor_user_id, payload_json\)/)
  const [franchiseId, outletId, eventType, actor, payload] = calls[0].values
  assert.deepEqual([franchiseId, outletId, eventType, actor], ["9001", "1", "outlet_active_changed", "42"])
  assert.deepEqual(JSON.parse(String(payload)), {
    from: { isActive: true, activitySetBy: "pos" },
    to: { isActive: false, activitySetBy: "staff" },
    source: "renewal_book_import",
  })

  // A change on the switches page carries no source.
  await recordSwitchEvent(connection, "9001", "1", event, "42")
  assert.equal("source" in JSON.parse(String(calls[1].values[4])), false)
})

test("profile writes: create, update only the book's own, fill only empty columns", () => {
  const create = buildProfileWrite("create", "9001", { legalName: "CONTOH KOPI SDN BHD", street: "NO 1, JALAN CONTOH" }, "42")
  assert.match(create.sql, /INSERT INTO renewal_billing_profiles\s+\(franchise_id, legal_name, billing_street, billing_country, source, match_status, updated_by_user_id\)/)
  assert.deepEqual(create.values, ["9001", "CONTOH KOPI SDN BHD", "NO 1, JALAN CONTOH", "MY", "42"])

  const update = buildProfileWrite("update", "9001", { tin: "C12345678901" }, "42")
  assert.match(update.sql, /WHERE franchise_id = \? AND source = 'renewal_book' AND match_status = 'auto'$/)
  assert.equal(update.expectOneRow, true)

  const fill = buildProfileWrite(
    "fill",
    "9001",
    { registrationNo: "202001000101", regNoType: "BRN", street: "NO 1", postcode: "43000", state: "Selangor", tin: "C1" },
    "42"
  )
  assert.equal(fill.expectOneRow, false)
  assert.doesNotMatch(fill.sql, /source = 'renewal_book'/)
  const sets = fill.sql.slice(fill.sql.indexOf("SET") + 3, fill.sql.indexOf("WHERE"))
  // Each column is written only when it (or the column it travels with) is empty.
  assert.match(sets, /tin = CASE WHEN tin IS NULL OR tin = '' THEN \? ELSE tin END/)
  assert.match(sets, /reg_no_type = CASE WHEN registration_no IS NULL OR registration_no = '' THEN \? ELSE reg_no_type END/)
  assert.match(sets, /billing_state = CASE WHEN billing_street IS NULL OR billing_street = '' THEN \? ELSE billing_state END/)
  // MySQL assigns SET left to right: followers must come before the column that guards them.
  const order = (column: string) => sets.indexOf(`${column} = CASE`)
  assert.ok(order("reg_no_type") < order("registration_no"))
  assert.ok(order("billing_postcode") < order("billing_street"))
  assert.ok(order("billing_state") < order("billing_street"))
  assert.ok(order("billing_country") < order("billing_street"))
  assert.deepEqual(fill.values, ["BRN", "202001000101", "C1", "43000", "Selangor", "NO 1", "42", "9001"])
})

test("every builder statement passes one value per placeholder (the SQL guard cannot read these statically)", () => {
  const placeholders = (sql: string): number => (sql.match(/\?/g) ?? []).length
  const outlet = buildOutletUpdate(
    CURRENT,
    { isActive: false, billingHold: true, holdReason: "Closed", billedBy: "reseller", resellerName: "Contoh Reseller", shipToAddress: "NO 1" },
    "77",
    "9001"
  )
  assert.ok(outlet.sql)
  assert.equal(placeholders(outlet.sql ?? ""), outlet.values.length)
  const every = Object.fromEntries(PROFILE_COLUMNS.map(([field]) => [field, `x-${field}`]))
  for (const fields of [every, { tin: "C1" }, {}]) {
    for (const mode of ["create", "update", "fill"] as const) {
      const write = buildProfileWrite(mode, "9001", fields, "42")
      assert.equal(placeholders(write.sql), write.values.length, `${mode} with ${Object.keys(fields).length} fields`)
    }
  }
})

test("import provenance and the refused status exist in the migrations (049)", () => {
  assertColumnsExist("subscription_plan_assignments", ["import_run_id", "override_reason"])
  const migration = readFileSync(join(MIGRATIONS, "049_renewal_plan_licence_text.sql"), "utf8")
  assert.match(migration, /FOREIGN KEY \(import_run_id\) REFERENCES renewal_book_imports\(id\)/)
  assert.match(migration, /ENUM\('running','completed','failed','refused'\)/)
})

test("each outlet change applies only while what it depends on is as planned; the off event carries the reason", () => {
  const expected = { isActive: true, activitySetBy: "pos" as const, billingHold: false, billedBy: "slurp" as const, shipToAddress: null }
  const off = buildOutletUpdate(CURRENT, { isActive: false, offReason: "Status TERMINATED" }, "77", "9001", expected)
  assert.deepEqual(off.skipped, [])
  assert.equal(off.events[0]?.reason, "Status TERMINATED")

  const pinned = buildOutletUpdate({ ...CURRENT, activitySetBy: "staff" }, { isActive: false }, "77", "9001", expected)
  assert.deepEqual(pinned.skipped, ["switch off"])
  assert.equal(pinned.sql, null)

  const reseller = buildOutletUpdate({ ...CURRENT, billedBy: "reseller", resellerName: "Other" }, { billedBy: "reseller", resellerName: "CONTOH" }, "77", "9001", expected)
  assert.deepEqual(reseller.skipped, ["reseller billing"])

  // Already as the book says (switched off, on hold): nothing to repeat, nothing to report.
  const alreadyOff = buildOutletUpdate({ ...CURRENT, isActive: false, activitySetBy: "staff" }, { isActive: false }, "77", "9001", expected)
  assert.deepEqual([alreadyOff.skipped, alreadyOff.sql], [[], null])
})
