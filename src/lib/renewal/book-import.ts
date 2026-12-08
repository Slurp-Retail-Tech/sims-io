/**
 * The database half of Renewal -> Import.
 *
 * Decisions live in `book-import-parse.ts` (reading the book) and
 * `book-import-plan.ts` (what to write), both pure and tested. This file
 * loads the state the planner compares against, runs the plan, and records
 * each commit.
 *
 * A commit is one transaction per franchise, not one for the book: a
 * franchise that fails (someone edited it mid-import, a deadlock) rolls back
 * alone and is reported, and the rest still land. Inside its transaction each
 * franchise takes the same per-franchise lock the plan and PIC writers use,
 * re-reads its state and is planned again, so what is written is decided on
 * fresh data rather than on the dry run's snapshot. Only one commit runs at a
 * time (a MySQL named lock).
 */

import { createHash } from "node:crypto"

import getPool, { withTransaction, type Queryable } from "../db.ts"
import type { PoolConnection, ResultSetHeader, RowDataPacket } from "mysql2/promise"

import { findDuplicateContacts } from "../contacts.ts"
import type { ContactMapping } from "../contact-mappings.ts"
import { createLogger } from "../logger.ts"
import { normalizePhone } from "../phone.ts"
import { todayInAppZone } from "./app-date.ts"
import { refreshOpenDocuments } from "./billing-profiles.ts"
import { parseBook, phoneVariants, readBookWorkbook } from "./book-import-parse.ts"
import type { ParsedBookRow } from "./book-import-parse.ts"
import {
  NEW_ID_PREFIX,
  WorkingState,
  planBookImport,
  planFranchise,
  summarizeOutcomes,
  validateImportOptions,
} from "./book-import-plan.ts"
import type {
  AssignmentSnapshot,
  BookImportOptions,
  BookImportState,
  ContactSnapshot,
  FranchisePlan,
  ImportCounts,
  ImportOptionsInput,
  PicHolder,
  PlanSnapshot,
  PlannedOp,
  ProfileSnapshot,
  RowOutcome,
  SubscriptionSnapshot,
} from "./book-import-plan.ts"
import { parseAmountToMinor } from "./money.ts"
import type { Channel } from "./pic-resolution.ts"
import type { ApprovalStatus, AssignmentScope, BillingTerm } from "./plan-resolution.ts"
import { createAssignmentOn, deactivateAssignment, decideAssignmentOverride, listPlans, lockFranchise } from "./plans.ts"
import { setContactChannelsOn, setRenewalDesignationOn } from "./renewal-contacts.ts"
import { loadRenewalSettings } from "./settings.ts"

const log = createLogger("renewal:book-import")

/** One commit at a time, across every app instance sharing the database. */
const IMPORT_LOCK_NAME = "sims:renewal-book-import"

/** Options the person chose, or the file, are not usable as given. */
export class BookImportInputError extends Error {}
/** The commit cannot start: another is running, or the file is not the one previewed. */
export class BookImportConflictError extends Error {}
/** A franchise's state changed under the import; its transaction rolls back. */
class FranchiseConflictError extends Error {}

export type BookImportReport = {
  fileName: string
  sha256: string
  headerRow: number
  missingColumns: string[]
  thresholdPercent: number
  counts: ImportCounts
  rows: RowOutcome[]
}

export type BookImportCommitReport = BookImportReport & {
  runId: string
  /** Franchises whose transaction rolled back; their rows are errors. */
  failedFranchises: number
}

export type BookImportRunStatus = "running" | "completed" | "failed" | "interrupted"

export type BookImportRunSummary = {
  id: string
  fileName: string
  sha256: string
  status: BookImportRunStatus
  approvePrices: boolean
  counts: ImportCounts | null
  errorMessage: string | null
  createdByName: string | null
  startedAt: string
  finishedAt: string | null
}

export type BookImportRunDetail = BookImportRunSummary & { rows: RowOutcome[] }

// ---------------------------------------------------------------------------
// Reading the state the planner compares against
// ---------------------------------------------------------------------------

type StateScope = {
  /** Book FIDs, or franchise keys. */
  fids: string[]
  emails: string[]
  /** Every written form of every mobile in the book. */
  phones: string[]
}

function scopeOf(rows: readonly ParsedBookRow[], extraFids: readonly string[] = []): StateScope {
  const fids = new Set<string>(extraFids)
  const emails = new Set<string>()
  const phones = new Set<string>()
  for (const row of rows) {
    if (row.fid) fids.add(row.fid)
    for (const person of row.people) {
      if (person.email) emails.add(person.email)
      for (const mobile of person.mobiles) {
        for (const variant of phoneVariants(mobile)) phones.add(variant)
      }
    }
  }
  return { fids: [...fids], emails: [...emails], phones: [...phones] }
}

function placeholders(values: readonly unknown[]): string {
  return values.map(() => "?").join(", ")
}

/**
 * Everything the planner needs for the franchises, contacts and phones the
 * book names: outlets, live assignments, active plans, matching contacts with
 * their phones, channels and mappings, PIC holders and billing profiles.
 *
 * A contact mapping filed under a merchant's `fid` is read as filed under its
 * `external_id`, the key the import plans with, so the single-PIC and overlap
 * rules see it.
 */
export async function loadBookState(db: Queryable, scope: StateScope): Promise<BookImportState> {
  const franchiseAliases = new Map<string, string>()
  const keyOf = new Map<string, string>()
  const keys = new Set<string>(scope.fids)

  if (scope.fids.length > 0) {
    const [merchantRows] = await db.query<RowDataPacket[]>(
      `SELECT external_id, fid FROM merchants
        WHERE external_id IN (${placeholders(scope.fids)}) OR fid IN (${placeholders(scope.fids)})`,
      [...scope.fids, ...scope.fids]
    )
    for (const row of merchantRows as Array<{ external_id: string | null; fid: string | null }>) {
      if (!row.external_id) continue
      keys.add(row.external_id)
      keyOf.set(row.external_id, row.external_id)
      if (row.fid && row.fid !== row.external_id) {
        franchiseAliases.set(row.fid, row.external_id)
        keyOf.set(row.fid, row.external_id)
      }
    }
  }
  const keyList = [...keys]
  const canonical = (franchiseId: string): string => keyOf.get(franchiseId) ?? franchiseId

  const subscriptions: SubscriptionSnapshot[] = []
  const assignments: AssignmentSnapshot[] = []
  const profiles: ProfileSnapshot[] = []
  const picHolders: PicHolder[] = []

  if (keyList.length > 0) {
    const [subscriptionRows] = await db.query<RowDataPacket[]>(
      `SELECT id, franchise_id, outlet_id, outlet_name, valid_until_date, billed_by, reseller_name,
              billing_hold, hold_reason, is_active, ship_to_address
         FROM outlet_subscriptions
        WHERE deleted_at IS NULL AND franchise_id IN (${placeholders(keyList)})`,
      keyList
    )
    for (const row of subscriptionRows) {
      subscriptions.push({
        id: String(row.id),
        franchiseId: String(row.franchise_id),
        outletId: String(row.outlet_id),
        outletName: row.outlet_name ?? null,
        validUntilDate: row.valid_until_date ? String(row.valid_until_date).slice(0, 10) : null,
        billedBy: row.billed_by === "reseller" ? "reseller" : "slurp",
        resellerName: row.reseller_name ?? null,
        billingHold: Number(row.billing_hold) === 1,
        holdReason: row.hold_reason ?? null,
        isActive: Number(row.is_active) === 1,
        shipToAddress: row.ship_to_address ?? null,
      })
    }

    const [assignmentRows] = await db.query<RowDataPacket[]>(
      `SELECT id, plan_id, scope, franchise_id, outlet_id, default_billing_plan,
              override_price_annually, override_price_bi_annually, approval_status, override_reason
         FROM subscription_plan_assignments
        WHERE is_active = 1 AND deleted_at IS NULL AND franchise_id IN (${placeholders(keyList)})`,
      keyList
    )
    for (const row of assignmentRows) {
      assignments.push({
        id: String(row.id),
        planId: String(row.plan_id),
        scope: row.scope as AssignmentScope,
        franchiseId: String(row.franchise_id),
        outletId: row.outlet_id === null ? null : String(row.outlet_id),
        term: row.default_billing_plan as BillingTerm,
        overrideAnnuallyMinor: parseAmountToMinor(row.override_price_annually),
        overrideBiAnnuallyMinor: parseAmountToMinor(row.override_price_bi_annually),
        approvalStatus: row.approval_status as ApprovalStatus,
        overrideReason: row.override_reason ?? null,
      })
    }

    const [profileRows] = await db.query<RowDataPacket[]>(
      `SELECT franchise_id, legal_name, reg_no_type, registration_no, old_registration_no, tin, sst_no,
              billing_street, billing_postcode, billing_state, source, match_status
         FROM renewal_billing_profiles WHERE franchise_id IN (${placeholders(keyList)})`,
      keyList
    )
    for (const row of profileRows) {
      profiles.push({
        franchiseId: String(row.franchise_id),
        legalName: row.legal_name ?? null,
        regNoType: row.reg_no_type ?? null,
        registrationNo: row.registration_no ?? null,
        oldRegistrationNo: row.old_registration_no ?? null,
        tin: row.tin ?? null,
        sstNo: row.sst_no ?? null,
        street: row.billing_street ?? null,
        postcode: row.billing_postcode ?? null,
        state: row.billing_state ?? null,
        source: row.source as ProfileSnapshot["source"],
        matchStatus: row.match_status as ProfileSnapshot["matchStatus"],
      })
    }

    const filedUnder = [...new Set([...keyList, ...franchiseAliases.keys()])]
    const [holderRows] = await db.query<RowDataPacket[]>(
      `SELECT co.id, co.contact_id, co.franchise_id, co.outlet_id, c.name
         FROM contact_outlets co
         INNER JOIN contacts c ON c.id = co.contact_id AND c.deleted_at IS NULL
        WHERE co.is_renewal_pic = 1 AND co.franchise_id IN (${placeholders(filedUnder)})`,
      filedUnder
    )
    for (const row of holderRows) {
      picHolders.push({
        mappingId: String(row.id),
        contactId: String(row.contact_id),
        contactName: String(row.name),
        franchiseId: canonical(String(row.franchise_id)),
        outletId: row.outlet_id === null ? null : String(row.outlet_id),
      })
    }
  }

  const contacts = await loadContacts(db, scope, canonical)
  const plans: PlanSnapshot[] = (await listPlans({}, db)).map((plan) => ({
    id: plan.id,
    name: plan.planName,
    licensePlan: plan.licensePlan,
    priceAnnuallyMinor: plan.priceAnnuallyMinor,
    priceBiAnnuallyMinor: plan.priceBiAnnuallyMinor,
  }))

  return { subscriptions, assignments, plans, contacts, picHolders, profiles, franchiseAliases }
}

/** Contacts sharing an email or a phone with the book, the same match `findDuplicateContacts` makes. */
async function loadContacts(
  db: Queryable,
  scope: StateScope,
  canonical: (franchiseId: string) => string
): Promise<ContactSnapshot[]> {
  const ids = new Set<string>()
  if (scope.emails.length > 0) {
    const [rows] = await db.query<RowDataPacket[]>(
      `SELECT id FROM contacts WHERE deleted_at IS NULL AND LOWER(email) IN (${placeholders(scope.emails)})`,
      scope.emails
    )
    for (const row of rows) ids.add(String(row.id))
  }
  if (scope.phones.length > 0) {
    const [rows] = await db.query<RowDataPacket[]>(
      `SELECT DISTINCT p.contact_id FROM contact_phone_numbers p
         INNER JOIN contacts c ON c.id = p.contact_id AND c.deleted_at IS NULL
        WHERE p.phone_normalized IN (${placeholders(scope.phones)})`,
      scope.phones
    )
    for (const row of rows) ids.add(String(row.contact_id))
  }
  const idList = [...ids]
  if (idList.length === 0) {
    return []
  }

  const [contactRows] = await db.query<RowDataPacket[]>(
    `SELECT id, name, email FROM contacts WHERE id IN (${placeholders(idList)})`,
    idList
  )
  const [phoneRows] = await db.query<RowDataPacket[]>(
    `SELECT contact_id, phone_normalized FROM contact_phone_numbers
      WHERE contact_id IN (${placeholders(idList)}) ORDER BY is_primary DESC, id ASC`,
    idList
  )
  const [channelRows] = await db.query<RowDataPacket[]>(
    `SELECT contact_id, channel, is_enabled FROM contact_channels WHERE contact_id IN (${placeholders(idList)})`,
    idList
  )
  const [mappingRows] = await db.query<RowDataPacket[]>(
    `SELECT id, contact_id, franchise_id, outlet_id, is_renewal_pic, is_renewal_cc
       FROM contact_outlets WHERE contact_id IN (${placeholders(idList)}) ORDER BY id ASC`,
    idList
  )

  const byId = new Map<string, ContactSnapshot>()
  for (const row of contactRows) {
    byId.set(String(row.id), {
      id: String(row.id),
      name: String(row.name),
      email: String(row.email ?? "").trim().toLowerCase(),
      phones: [],
      channels: [],
      mappings: [],
    })
  }
  for (const row of phoneRows) byId.get(String(row.contact_id))?.phones.push(String(row.phone_normalized))
  for (const row of channelRows) {
    byId.get(String(row.contact_id))?.channels.push({
      channel: row.channel as Channel,
      isEnabled: Number(row.is_enabled) === 1,
    })
  }
  for (const row of mappingRows) {
    const mapping: ContactMapping = {
      id: String(row.id),
      franchiseId: canonical(String(row.franchise_id)),
      outletId: row.outlet_id === null ? null : String(row.outlet_id),
      isRenewalPic: Number(row.is_renewal_pic) === 1,
      isRenewalCc: Number(row.is_renewal_cc) === 1,
    }
    byId.get(String(row.contact_id))?.mappings.push(mapping)
  }
  return [...byId.values()]
}

// ---------------------------------------------------------------------------
// Dry run and commit
// ---------------------------------------------------------------------------

export function sha256Of(bytes: Buffer): string {
  return createHash("sha256").update(bytes).digest("hex")
}

type Prepared = {
  sha256: string
  parsed: ReturnType<typeof parseBook>
  state: BookImportState
  options: BookImportOptions
}

async function prepare(bytes: Buffer, input: ImportOptionsInput): Promise<Prepared> {
  const parsed = parseBook(readBookWorkbook(bytes))
  const settings = await loadRenewalSettings()
  const state = await loadBookState(getPool(), scopeOf(parsed.rows))
  const optionErrors = validateImportOptions(input, state.plans)
  if (optionErrors.length > 0) {
    throw new BookImportInputError(optionErrors.join(" "))
  }
  return {
    sha256: sha256Of(bytes),
    parsed,
    state,
    options: {
      ...input,
      thresholdPercent: settings.overrideVarianceThresholdPct,
      importDate: todayInAppZone(),
    },
  }
}

/** Plan the import and report it. Writes nothing. */
export async function dryRunBookImport(
  fileName: string,
  bytes: Buffer,
  input: ImportOptionsInput
): Promise<BookImportReport> {
  // Planned with the options as given, approve box included, so the report
  // shows exactly what committing those options would write.
  const prepared = await prepare(bytes, input)
  const plan = planBookImport(prepared.parsed.rows, prepared.state, prepared.options)
  return {
    fileName,
    sha256: prepared.sha256,
    headerRow: prepared.parsed.headerRow,
    missingColumns: prepared.parsed.missingColumns,
    thresholdPercent: prepared.options.thresholdPercent,
    counts: plan.counts,
    rows: plan.rows,
  }
}

/**
 * Commit the import: every franchise with something to write, each in its
 * own transaction, re-planned on fresh state. Records the run.
 *
 * `expectedSha256` is the dry run's: a commit of a different file than the
 * one previewed is refused.
 */
export async function commitBookImport(params: {
  fileName: string
  bytes: Buffer
  input: ImportOptionsInput
  expectedSha256: string
  userId: string
}): Promise<BookImportCommitReport> {
  const sha256 = sha256Of(params.bytes)
  if (sha256 !== params.expectedSha256) {
    throw new BookImportConflictError("This is not the file the dry run read. Run the dry run again, then commit.")
  }

  const lockConnection = await getPool().getConnection()
  try {
    const [lockRows] = await lockConnection.query<RowDataPacket[]>(`SELECT GET_LOCK(?, 0) AS acquired`, [IMPORT_LOCK_NAME])
    if (Number(lockRows[0]?.acquired) !== 1) {
      throw new BookImportConflictError("Another renewal book import is being committed. Wait for it to finish.")
    }
    try {
      return await runCommit(params, sha256)
    } finally {
      await lockConnection.query(`SELECT RELEASE_LOCK(?)`, [IMPORT_LOCK_NAME]).catch(() => undefined)
    }
  } finally {
    lockConnection.release()
  }
}

async function runCommit(
  params: { fileName: string; bytes: Buffer; input: ImportOptionsInput; userId: string },
  sha256: string
): Promise<BookImportCommitReport> {
  const prepared = await prepare(params.bytes, params.input)
  const plan = planBookImport(prepared.parsed.rows, prepared.state, prepared.options)

  const [inserted] = await getPool().query<ResultSetHeader>(
    `INSERT INTO renewal_book_imports (file_name, file_sha256, status, approve_prices, options_json, created_by_user_id)
     VALUES (?, ?, 'running', ?, ?, ?)`,
    [
      params.fileName.slice(0, 255),
      sha256,
      params.input.approvePrices ? 1 : 0,
      JSON.stringify({ planByTier: params.input.planByTier, defaultPlanId: params.input.defaultPlanId }),
      params.userId,
    ]
  )
  const runId = String(inserted.insertId)

  try {
    const finalPlans: FranchisePlan[] = []
    const failed = new Map<string, string>()

    for (const [index, group] of plan.groups.entries()) {
      const planned = plan.franchises[index]
      if (planned.ops.length === 0) {
        finalPlans.push(planned)
        continue
      }
      try {
        const executed = await withTransaction(async (connection) => {
          await lockFranchise(connection, group.franchiseKey)
          const fresh = await loadBookState(connection, scopeOf(group.rows, [group.franchiseKey]))
          const replanned = planFranchise(group, new WorkingState(fresh), prepared.options)
          await executeOps(connection, group.franchiseKey, replanned.ops, {
            userId: params.userId,
            thresholdPercent: prepared.options.thresholdPercent,
          })
          return replanned
        })
        finalPlans.push(executed)
      } catch (error) {
        const message =
          error instanceof FranchiseConflictError
            ? error.message
            : "A database error stopped this franchise; nothing of it was saved. Re-run the import to retry it."
        if (!(error instanceof FranchiseConflictError)) {
          log.error("Renewal book import: franchise rolled back", error, { runId, franchiseId: group.franchiseKey })
        }
        failed.set(group.franchiseKey, message)
        finalPlans.push(planned)
      }
    }

    const summary = summarizeOutcomes(prepared.parsed.rows, plan.rejected, finalPlans, failed)
    await getPool().query<ResultSetHeader>(
      `UPDATE renewal_book_imports
          SET status = 'completed', counts_json = ?, rows_json = ?, finished_at = NOW(3)
        WHERE id = ?`,
      [JSON.stringify(summary.counts), JSON.stringify(summary.rows), runId]
    )
    log.info("Renewal book import committed", { runId, ...summary.counts, failedFranchises: failed.size })

    return {
      runId,
      fileName: params.fileName,
      sha256,
      headerRow: prepared.parsed.headerRow,
      missingColumns: prepared.parsed.missingColumns,
      thresholdPercent: prepared.options.thresholdPercent,
      counts: summary.counts,
      rows: summary.rows,
      failedFranchises: failed.size,
    }
  } catch (error) {
    await getPool()
      .query(`UPDATE renewal_book_imports SET status = 'failed', error_message = ?, finished_at = NOW(3) WHERE id = ?`, [
        error instanceof Error ? error.message.slice(0, 2000) : "Unknown error",
        runId,
      ])
      .catch(() => undefined)
    throw error
  }
}

// ---------------------------------------------------------------------------
// Executing a franchise's operations
// ---------------------------------------------------------------------------

type ExecutionContext = { userId: string; thresholdPercent: number }

const SUBSCRIPTION_COLUMNS: Array<[keyof Extract<PlannedOp, { kind: "update_subscription" }>["changes"], string]> = [
  ["billedBy", "billed_by"],
  ["resellerName", "reseller_name"],
  ["isActive", "is_active"],
  ["billingHold", "billing_hold"],
  ["holdReason", "hold_reason"],
  ["shipToAddress", "ship_to_address"],
]

async function executeOps(
  connection: PoolConnection,
  franchiseKey: string,
  ops: readonly PlannedOp[],
  context: ExecutionContext
): Promise<void> {
  const created = new Map<string, string>()
  const real = (id: string): string => {
    if (!id.startsWith(NEW_ID_PREFIX)) return id
    const resolved = created.get(id)
    if (!resolved) throw new Error(`Planned row ${id} was used before it was created.`)
    return resolved
  }

  for (const op of ops) {
    switch (op.kind) {
      case "update_subscription": {
        const sets: string[] = []
        const values: unknown[] = []
        for (const [field, column] of SUBSCRIPTION_COLUMNS) {
          if (!(field in op.changes)) continue
          const value = op.changes[field]
          sets.push(`${column} = ?`)
          values.push(typeof value === "boolean" ? (value ? 1 : 0) : value)
        }
        // Migration 046 records who switched an outlet off, so the POS sync
        // only turns back on the outlets POS itself turned off.
        if ("isActive" in op.changes) {
          sets.push(op.changes.isActive ? "inactive_by = NULL" : "inactive_by = 'staff'")
        }
        await connection.query<ResultSetHeader>(
          `UPDATE outlet_subscriptions SET ${sets.join(", ")} WHERE id = ? AND franchise_id = ?`,
          [...values, op.subscriptionId, franchiseKey]
        )
        break
      }
      case "create_assignment": {
        const result = await createAssignmentOn(
          connection,
          {
            planId: op.planId,
            scope: op.scope,
            franchiseId: franchiseKey,
            outletId: op.outletId,
            overridePriceAnnuallyMinor: op.overrideAnnuallyMinor,
            overridePriceBiAnnuallyMinor: op.overrideBiAnnuallyMinor,
            overrideReason: op.overrideReason,
            defaultBillingPlan: op.term,
          },
          context.userId,
          context.thresholdPercent
        )
        if (op.approve && result.approvalStatus === "pending") {
          await decideAssignmentOverride(result.assignmentId, "approved", context.userId, connection)
        }
        break
      }
      case "deactivate_assignment":
        await deactivateAssignment(op.assignmentId, connection)
        break
      case "approve_assignment":
        await decideAssignmentOverride(op.assignmentId, "approved", context.userId, connection)
        break
      case "create_contact": {
        // The existing duplicate check, inside this transaction, as every
        // other way of adding a contact runs it.
        const duplicates = await findDuplicateContacts(connection, {
          email: op.email,
          phonesNormalized: op.phones.flatMap(phoneVariants),
        })
        if (duplicates.length > 0) {
          throw new FranchiseConflictError(
            `${op.email} matches ${duplicates[0].name} in Contacts, added since this franchise was read. Re-run the import.`
          )
        }
        const [result] = await connection.query<ResultSetHeader>(
          `INSERT INTO contacts (name, email, role, source, created_by_user_id) VALUES (?, ?, NULL, 'staff', ?)`,
          [op.name.slice(0, 255), op.email, context.userId]
        )
        const contactId = String(result.insertId)
        await insertPhones(connection, contactId, op.phones, true)
        if (op.channels.length > 0) {
          await setContactChannelsOn(connection, contactId, op.channels)
        }
        created.set(op.contactId, contactId)
        break
      }
      case "add_contact_phones": {
        const contactId = real(op.contactId)
        const [rows] = await connection.query<RowDataPacket[]>(
          `SELECT COUNT(*) AS phones FROM contact_phone_numbers WHERE contact_id = ?`,
          [contactId]
        )
        // Only ever onto a contact with no number; someone added one meanwhile.
        if (Number(rows[0]?.phones) === 0) {
          await insertPhones(connection, contactId, op.phones, true)
        }
        break
      }
      case "set_contact_channels":
        await setContactChannelsOn(connection, real(op.contactId), op.channels)
        break
      case "add_mapping": {
        const contactId = real(op.contactId)
        await connection.query(`SELECT id FROM contacts WHERE id = ? FOR UPDATE`, [contactId])
        const [result] = await connection.query<ResultSetHeader>(
          `INSERT INTO contact_outlets (contact_id, franchise_id, outlet_id, created_by_user_id) VALUES (?, ?, ?, ?)`,
          [contactId, franchiseKey, op.outletId, context.userId]
        )
        created.set(op.mappingId, String(result.insertId))
        break
      }
      case "designate": {
        const outcome = await setRenewalDesignationOn(connection, real(op.mappingId), {
          isRenewalPic: op.isRenewalPic,
          isRenewalCc: op.isRenewalCc,
        })
        if (!outcome.ok) {
          throw new FranchiseConflictError(
            outcome.reason === "pic_taken"
              ? `${outcome.existingContactName} became the renewal PIC while the import ran. Re-run the import.`
              : "A contact mapping disappeared while the import ran. Re-run the import."
          )
        }
        break
      }
      case "write_profile":
        await writeBookProfile(connection, franchiseKey, op.profile, context.userId)
        break
    }
  }
}

async function insertPhones(
  connection: PoolConnection,
  contactId: string,
  phones: readonly string[],
  firstIsPrimary: boolean
): Promise<void> {
  if (phones.length === 0) return
  await connection.query<ResultSetHeader>(
    `INSERT IGNORE INTO contact_phone_numbers (contact_id, phone, phone_normalized, is_primary)
     VALUES ${phones.map(() => "(?, ?, ?, ?)").join(", ")}`,
    phones.flatMap((phone, index) => [contactId, phone, normalizePhone(phone), firstIsPrimary && index === 0 ? 1 : 0])
  )
}

/**
 * Write a book-sourced billing profile. Refuses, rolling the franchise back,
 * if a person or a Bukku import claimed the profile since it was read.
 * An update keeps the profile's match status, so a confirmed one stays so.
 */
async function writeBookProfile(
  connection: PoolConnection,
  franchiseKey: string,
  profile: Extract<PlannedOp, { kind: "write_profile" }>["profile"],
  userId: string
): Promise<void> {
  const [rows] = await connection.query<RowDataPacket[]>(
    `SELECT source, match_status FROM renewal_billing_profiles WHERE franchise_id = ? FOR UPDATE`,
    [franchiseKey]
  )
  const current = rows[0] as { source: string; match_status: string } | undefined
  if (current && (current.source !== "renewal_book" || current.match_status === "manual")) {
    throw new FranchiseConflictError("The billing profile was edited or linked to Bukku while the import ran. Re-run the import.")
  }
  await connection.query<ResultSetHeader>(
    `INSERT INTO renewal_billing_profiles
       (franchise_id, bukku_contact_code, legal_name, reg_no_type, registration_no, old_registration_no,
        tin, sst_no, billing_street, billing_city, billing_state, billing_postcode, billing_country,
        source, match_status, updated_by_user_id)
     VALUES (?, NULL, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, 'renewal_book', 'auto', ?)
     ON DUPLICATE KEY UPDATE
       legal_name = VALUES(legal_name), reg_no_type = VALUES(reg_no_type),
       registration_no = VALUES(registration_no), old_registration_no = VALUES(old_registration_no),
       tin = VALUES(tin), sst_no = VALUES(sst_no), billing_street = VALUES(billing_street),
       billing_state = VALUES(billing_state), billing_postcode = VALUES(billing_postcode),
       billing_country = VALUES(billing_country), updated_by_user_id = VALUES(updated_by_user_id)`,
    [
      franchiseKey,
      profile.legalName,
      profile.regNoType,
      profile.registrationNo,
      profile.oldRegistrationNo,
      profile.tin,
      profile.sstNo,
      profile.street,
      profile.state,
      profile.postcode,
      profile.street ? "MY" : null,
      userId,
    ]
  )
  await refreshOpenDocuments([franchiseKey], connection)
}

// ---------------------------------------------------------------------------
// Past runs
// ---------------------------------------------------------------------------

const RUN_COLUMNS = `r.id, r.file_name, r.file_sha256, r.approve_prices, r.counts_json, r.error_message,
  r.started_at, r.finished_at, u.name AS created_by_name,
  CASE WHEN r.status = 'running' AND r.started_at < NOW(3) - INTERVAL 1 HOUR THEN 'interrupted'
       ELSE r.status END AS status`

function parseJson<T>(value: unknown): T | null {
  if (value === null || value === undefined) return null
  if (typeof value === "string") {
    try {
      return JSON.parse(value) as T
    } catch {
      return null
    }
  }
  return value as T
}

function mapRun(row: RowDataPacket): BookImportRunSummary {
  return {
    id: String(row.id),
    fileName: String(row.file_name),
    sha256: String(row.file_sha256),
    status: row.status as BookImportRunStatus,
    approvePrices: Number(row.approve_prices) === 1,
    counts: parseJson<ImportCounts>(row.counts_json),
    errorMessage: row.error_message ?? null,
    createdByName: row.created_by_name ?? null,
    startedAt: String(row.started_at),
    finishedAt: row.finished_at ?? null,
  }
}

/** The latest commits, newest first, without their rows. */
export async function listBookImportRuns(limit = 20, db: Queryable = getPool()): Promise<BookImportRunSummary[]> {
  const [rows] = await db.query<RowDataPacket[]>(
    `SELECT ${RUN_COLUMNS}
       FROM renewal_book_imports r LEFT JOIN users u ON u.id = r.created_by_user_id
      ORDER BY r.id DESC LIMIT ?`,
    [limit]
  )
  return rows.map(mapRun)
}

/** One commit with the outcome of every row. */
export async function getBookImportRun(runId: string, db: Queryable = getPool()): Promise<BookImportRunDetail | null> {
  const [rows] = await db.query<RowDataPacket[]>(
    `SELECT ${RUN_COLUMNS}, r.rows_json
       FROM renewal_book_imports r LEFT JOIN users u ON u.id = r.created_by_user_id
      WHERE r.id = ?`,
    [runId]
  )
  const row = rows[0]
  if (!row) return null
  return { ...mapRun(row), rows: parseJson<RowOutcome[]>(row.rows_json) ?? [] }
}
