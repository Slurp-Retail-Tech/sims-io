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
import { priceApprovalRefusal } from "./book-import-access.ts"
import { parseBook, phoneVariants, readBookWorkbook } from "./book-import-parse.ts"
import type { ParsedBookRow } from "./book-import-parse.ts"
import {
  NEW_ID_PREFIX,
  WorkingState,
  applyExecutionSkips,
  catalogDrift,
  groupInvoiceSnapshot,
  plansUsedBy,
  buildFranchiseAliases,
  buildImportSummary,
  planBookImport,
  planFranchise,
  countSavedRows,
  summarizeOutcomes,
} from "./book-import-plan.ts"
import type {
  ApprovalItem,
  AssignmentSnapshot,
  BookImportOptions,
  BookImportState,
  ContactSnapshot,
  ExecutionSkip,
  FranchisePlan,
  GroupInvoiceSnapshot,
  LockedPlanPrice,
  ImportCounts,
  ImportSummaryGroup,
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
import {
  approveImportedAssignment,
  createAssignmentOn,
  deactivateAssignment,
  decideAssignmentOverride,
  listPlans,
  lockFranchise,
} from "./plans.ts"
import { groupInvoiceEvent } from "./billing-switches-rules.ts"
import { recordSwitchEvent } from "./billing-switches.ts"
import { BOOK_IMPORT_EVENT_SOURCE, buildOutletUpdate, buildProfileWrite } from "./book-import-apply.ts"
import { setContactChannelsOn, setRenewalDesignationOn } from "./renewal-contacts.ts"
import { DEFAULT_RENEWAL_SETTINGS, loadRenewalSettings } from "./settings.ts"

const log = createLogger("renewal:book-import")

/** One commit at a time, across every app instance sharing the database. */
const IMPORT_LOCK_NAME = "sims:renewal-book-import"

/** Options the person chose, or the file, are not usable as given. */
export class BookImportInputError extends Error {}
/**
 * Committing would approve prices over the variance threshold, and the person
 * lacks the approve-override key. The book's price is final, so the commit is
 * refused rather than leaving those prices pending.
 */
export class BookImportApprovalError extends Error {
  /** Sheet rows of the prices over the threshold. */
  readonly rows: number[]
  /** The run recorded as refused, when the commit stopped part-way; null when it never started. */
  readonly runId: string | null

  constructor(message: string, rows: number[], runId: string | null = null) {
    super(message)
    this.rows = rows
    this.runId = runId
  }
}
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
  /** Fix before commit, Will change, For information: each heading with its rows. */
  summary: ImportSummaryGroup[]
  rows: RowOutcome[]
  /**
   * Agreed prices over the variance threshold that committing approves (dry
   * run) or approved (commit). Any here means committing needs the
   * approve-override key.
   */
  approvals: ApprovalItem[]
}

export type BookImportCommitReport = BookImportReport & {
  runId: string
  /** Franchises whose transaction rolled back; their rows are errors. */
  failedFranchises: number
}

/** `refused`: stopped because a price needing the approve key appeared mid-commit (migration 049). */
export type BookImportRunStatus = "running" | "completed" | "failed" | "interrupted" | "refused"

export type BookImportRunSummary = {
  id: string
  fileName: string
  sha256: string
  status: BookImportRunStatus
  approvePrices: boolean
  counts: ImportCounts | null
  /** Row outcomes saved so far; for a run that stopped part-way, the franchises that finished. */
  savedRows: number
  errorMessage: string | null
  createdByName: string | null
  startedAt: string
  finishedAt: string | null
}

export type BookImportRunDetail = BookImportRunSummary & { rows: RowOutcome[]; summary: ImportSummaryGroup[] }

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
  let franchiseAliases = new Map<string, string>()
  let ambiguousFids = new Map<string, string[]>()
  const keyOf = new Map<string, string>()
  const keys = new Set<string>(scope.fids)

  if (scope.fids.length > 0) {
    const [merchantRows] = await db.query<RowDataPacket[]>(
      `SELECT external_id, fid FROM merchants
        WHERE external_id IN (${placeholders(scope.fids)}) OR fid IN (${placeholders(scope.fids)})`,
      [...scope.fids, ...scope.fids]
    )
    const merchants = (merchantRows as Array<{ external_id: string | null; fid: string | null }>).map((row) => ({
      externalId: row.external_id === null ? null : String(row.external_id),
      fid: row.fid === null ? null : String(row.fid),
    }))
    for (const merchant of merchants) {
      if (!merchant.externalId) continue
      keys.add(merchant.externalId)
      keyOf.set(merchant.externalId, merchant.externalId)
    }
    ;({ aliases: franchiseAliases, ambiguous: ambiguousFids } = buildFranchiseAliases(merchants))
    for (const [fid, key] of franchiseAliases) keyOf.set(fid, key)
  }
  const keyList = [...keys]
  const canonical = (franchiseId: string): string => keyOf.get(franchiseId) ?? franchiseId

  const subscriptions: SubscriptionSnapshot[] = []
  const groupInvoice = new Map<string, GroupInvoiceSnapshot>()
  const assignments: AssignmentSnapshot[] = []
  const profiles: ProfileSnapshot[] = []
  const picHolders: PicHolder[] = []

  if (keyList.length > 0) {
    const [subscriptionRows] = await db.query<RowDataPacket[]>(
      `SELECT id, franchise_id, outlet_id, outlet_name, valid_until_date, billed_by, reseller_name,
              billing_hold, hold_reason, is_active, activity_set_by, ship_to_address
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
        activitySetBy: row.activity_set_by === "pos" || row.activity_set_by === "staff" ? row.activity_set_by : null,
        shipToAddress: row.ship_to_address ?? null,
      })
    }

    const [assignmentRows] = await db.query<RowDataPacket[]>(
      `SELECT a.id, a.plan_id, a.scope, a.franchise_id, a.outlet_id, a.default_billing_plan,
              a.override_price_annually, a.override_price_bi_annually, a.approval_status, a.override_reason,
              a.import_run_id, p.plan_name, p.price_annually, p.price_bi_annually
         FROM subscription_plan_assignments a
         LEFT JOIN subscription_plans p ON p.id = a.plan_id
        WHERE a.is_active = 1 AND a.deleted_at IS NULL AND a.franchise_id IN (${placeholders(keyList)})`,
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
        importRunId: row.import_run_id === null || row.import_run_id === undefined ? null : String(row.import_run_id),
        planName: row.plan_name ?? `Plan ${row.plan_id}`,
        catalogAnnuallyMinor: parseAmountToMinor(row.price_annually),
        catalogBiAnnuallyMinor: parseAmountToMinor(row.price_bi_annually),
      })
    }

    const [profileRows] = await db.query<RowDataPacket[]>(
      `SELECT franchise_id, legal_name, reg_no_type, registration_no, old_registration_no, tin, sst_no,
              billing_street, billing_city, billing_postcode, billing_state, source, match_status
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
        city: row.billing_city ?? null,
        postcode: row.billing_postcode ?? null,
        state: row.billing_state ?? null,
        source: row.source as ProfileSnapshot["source"],
        matchStatus: row.match_status as ProfileSnapshot["matchStatus"],
      })
    }

    // Grouped invoicing, and whether a person last switched it off (the
    // switches page records every change as a `group_invoice_changed` event).
    const [settingRows] = await db.query<RowDataPacket[]>(
      `SELECT franchise_id, group_invoice_enabled FROM renewal_franchise_settings
        WHERE franchise_id IN (${placeholders(keyList)})`,
      keyList
    )
    const [groupEventRows] = await db.query<RowDataPacket[]>(
      `SELECT franchise_id, payload_json FROM renewal_subscription_events
        WHERE event_type = 'group_invoice_changed' AND franchise_id IN (${placeholders(keyList)})
        ORDER BY id DESC`,
      keyList
    )
    const latestGroupEvent = new Map<string, unknown>()
    for (const row of groupEventRows) {
      const key = canonical(String(row.franchise_id))
      if (latestGroupEvent.has(key)) continue
      const payload = parseJson<{ to?: unknown }>(row.payload_json)
      latestGroupEvent.set(key, payload?.to)
    }
    const enabledByKey = new Map<string, boolean>()
    for (const row of settingRows) enabledByKey.set(canonical(String(row.franchise_id)), Number(row.group_invoice_enabled) === 1)
    for (const key of new Set([...enabledByKey.keys(), ...latestGroupEvent.keys()])) {
      groupInvoice.set(key, groupInvoiceSnapshot(enabledByKey.get(key) ?? null, latestGroupEvent.get(key)))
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
    code: plan.planCode,
    name: plan.planName,
    licensePlan: plan.licensePlan,
    priceAnnuallyMinor: plan.priceAnnuallyMinor,
    priceBiAnnuallyMinor: plan.priceBiAnnuallyMinor,
  }))

  return { subscriptions, assignments, plans, contacts, picHolders, profiles, franchiseAliases, ambiguousFids, groupInvoice }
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

async function prepare(bytes: Buffer): Promise<Prepared> {
  const parsed = parseBook(readBookWorkbook(bytes))
  const settings = await loadRenewalSettings()
  const state = await loadBookState(getPool(), scopeOf(parsed.rows))
  return {
    sha256: sha256Of(bytes),
    parsed,
    state,
    options: {
      thresholdPercent: settings.overrideVarianceThresholdPct,
      importDate: todayInAppZone(),
    },
  }
}

/** Plan the import and report it. Writes nothing. */
export async function dryRunBookImport(fileName: string, bytes: Buffer): Promise<BookImportReport> {
  const prepared = await prepare(bytes)
  const plan = planBookImport(prepared.parsed.rows, prepared.state, prepared.options)
  return {
    fileName,
    sha256: prepared.sha256,
    headerRow: prepared.parsed.headerRow,
    missingColumns: prepared.parsed.missingColumns,
    thresholdPercent: prepared.options.thresholdPercent,
    counts: plan.counts,
    summary: buildImportSummary(plan.rows),
    rows: plan.rows,
    approvals: plan.approvals,
  }
}

/**
 * Commit the import: every franchise with something to write, each in its
 * own transaction, re-planned on fresh state. Records the run.
 *
 * `expectedSha256` is the dry run's: a commit of a different file than the
 * one previewed is refused. The book's prices are final: every imported
 * price is approved, the committer as approver. A book with prices over the
 * variance threshold is refused (`BookImportApprovalError`) unless the
 * committer holds the approve-override key.
 *
 * Each franchise's row outcomes are appended to the run record inside its
 * own transaction, so a run that stops part-way still shows which
 * franchises were saved; running the same book again finishes the rest.
 */
export async function commitBookImport(params: {
  fileName: string
  bytes: Buffer
  expectedSha256: string
  userId: string
  canApprovePrices: boolean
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
  params: { fileName: string; bytes: Buffer; userId: string; canApprovePrices: boolean },
  sha256: string
): Promise<BookImportCommitReport> {
  const prepared = await prepare(params.bytes)
  const plan = planBookImport(prepared.parsed.rows, prepared.state, prepared.options)
  const refusal = priceApprovalRefusal(plan.approvals.length, params)
  if (refusal) {
    throw new BookImportApprovalError(refusal, approvalRows(plan.approvals))
  }

  const [inserted] = await getPool().query<ResultSetHeader>(
    `INSERT INTO renewal_book_imports (file_name, file_sha256, status, approve_prices, options_json, rows_json, created_by_user_id)
     VALUES (?, ?, 'running', ?, ?, JSON_ARRAY(), ?)`,
    [
      params.fileName.slice(0, 255),
      sha256,
      // Set from what was actually written when the run finishes.
      0,
      JSON.stringify({ planBy: "licence", pricesFinal: true, approvalsOnCommit: 0 }),
      params.userId,
    ]
  )
  const runId = String(inserted.insertId)

  /** Append one franchise's row outcomes to the run, on the connection given. */
  const recordProgress = async (db: Queryable, rows: RowOutcome[]): Promise<void> => {
    if (rows.length === 0) return
    await db.query<ResultSetHeader>(
      `UPDATE renewal_book_imports
          SET rows_json = JSON_MERGE_PRESERVE(COALESCE(rows_json, JSON_ARRAY()), CAST(? AS JSON))
        WHERE id = ?`,
      [JSON.stringify(rows), runId]
    )
  }

  try {
    const finalPlans: FranchisePlan[] = []
    const failed = new Map<string, string>()
    let refused: { message: string; rows: number[] } | null = null

    for (const [index, group] of plan.groups.entries()) {
      const planned = plan.franchises[index]
      if (refused) {
        // The book is refused as a whole from here: nothing after it is written.
        failed.set(group.franchiseKey, `the commit stopped before this franchise. ${refused.message}`)
        finalPlans.push(planned)
        continue
      }
      try {
        // Every franchise, including one the preview planned nothing for, is
        // read again under its lock: SIMS may have changed since.
        const executed = await withTransaction(async (connection) => {
          await lockFranchise(connection, group.franchiseKey)
          const fresh = await loadBookState(connection, scopeOf(group.rows, [group.franchiseKey]))
          let replanned = planFranchise(group, new WorkingState(fresh), prepared.options)
          // Re-planned on fresh data: a price over the threshold that appeared
          // since the book was checked still needs the approve key, and then
          // the whole book is refused from here on.
          const lateRefusal = priceApprovalRefusal(replanned.approvals.length, params)
          if (lateRefusal) {
            throw new LateApprovalRefusal(lateRefusal, approvalRows(replanned.approvals))
          }
          if (replanned.ops.length > 0) {
            await checkCatalogUnchanged(connection, replanned.ops, fresh, prepared)
            const skips = await executeOps(connection, group.franchiseKey, replanned.ops, {
              userId: params.userId,
              thresholdPercent: prepared.options.thresholdPercent,
              canApprovePrices: params.canApprovePrices,
              runId,
            })
            replanned = applyExecutionSkips(replanned, skips)
          }
          // Inside the transaction: the outcome is recorded exactly when the writes are.
          await recordProgress(connection, summarizeOutcomes(group.rows, new Map(), [replanned]).rows)
          return replanned
        })
        finalPlans.push(executed)
      } catch (error) {
        if (error instanceof LateApprovalRefusal) {
          refused = { message: error.message, rows: error.rows }
          failed.set(group.franchiseKey, error.message)
          finalPlans.push(planned)
          continue
        }
        const message =
          error instanceof FranchiseConflictError
            ? error.message
            : "A database error stopped this franchise; nothing of it was saved. Re-run the import to retry it."
        if (!(error instanceof FranchiseConflictError)) {
          log.error("Renewal book import: franchise rolled back", error, { runId, franchiseId: group.franchiseKey })
        }
        failed.set(group.franchiseKey, message)
        finalPlans.push(planned)
        await recordProgress(
          getPool(),
          summarizeOutcomes(group.rows, new Map(), [planned], new Map([[group.franchiseKey, message]])).rows
        ).catch(() => undefined)
      }
    }

    const summary = summarizeOutcomes(prepared.parsed.rows, plan.rejected, finalPlans, failed, plan.rejectedNotes)
    // What was actually approved: only franchises whose transaction committed.
    const approvals = finalPlans.filter((entry) => !failed.has(entry.franchiseKey)).flatMap((entry) => entry.approvals)
    const record = commitRunRecord(finalPlans, failed, refused !== null)
    await getPool().query<ResultSetHeader>(
      `UPDATE renewal_book_imports
          SET status = ?, approve_prices = ?, options_json = ?, counts_json = ?, rows_json = ?,
              error_message = ?, finished_at = NOW(3)
        WHERE id = ?`,
      [
        record.status,
        record.approvePrices ? 1 : 0,
        JSON.stringify({ planBy: "licence", pricesFinal: true, approvalsOnCommit: record.approvalsWritten }),
        JSON.stringify(summary.counts),
        JSON.stringify(summary.rows),
        refused ? refused.message.slice(0, 2000) : null,
        runId,
      ]
    )
    if (refused) {
      log.info("Renewal book import refused part-way", { runId, ...summary.counts })
      throw new BookImportApprovalError(
        `${refused.message} The commit stopped there: franchises before it were saved, nothing after it was written. See this import under Past imports.`,
        refused.rows,
        runId
      )
    }
    log.info("Renewal book import committed", { runId, ...summary.counts })

    return {
      runId,
      fileName: params.fileName,
      sha256,
      headerRow: prepared.parsed.headerRow,
      missingColumns: prepared.parsed.missingColumns,
      thresholdPercent: prepared.options.thresholdPercent,
      counts: summary.counts,
      summary: buildImportSummary(summary.rows),
      rows: summary.rows,
      approvals,
      failedFranchises: failed.size,
    }
  } catch (error) {
    if (error instanceof BookImportApprovalError) {
      throw error
    }
    await getPool()
      .query(`UPDATE renewal_book_imports SET status = 'failed', error_message = ?, finished_at = NOW(3) WHERE id = ?`, [
        error instanceof Error ? error.message.slice(0, 2000) : "Unknown error",
        runId,
      ])
      .catch(() => undefined)
    throw error
  }
}

/** A franchise re-planned during commit needs the approve key the committer lacks. Stops the book. */
class LateApprovalRefusal extends Error {
  readonly rows: number[]

  constructor(message: string, rows: number[]) {
    super(message)
    this.rows = rows
  }
}

/**
 * How a finished commit is recorded: `refused` when it stopped for want of
 * the approve key, else `completed`; and the approvals actually written,
 * counted from franchises whose transaction committed only.
 */
export function commitRunRecord(
  finalPlans: readonly FranchisePlan[],
  failed: ReadonlyMap<string, string>,
  refused: boolean
): { status: "completed" | "refused"; approvePrices: boolean; approvalsWritten: number } {
  const approvalsWritten = finalPlans
    .filter((entry) => !failed.has(entry.franchiseKey))
    .flatMap((entry) => entry.ops)
    .filter((op) => (op.kind === "create_assignment" && op.approve) || op.kind === "approve_assignment").length
  return { status: refused ? "refused" : "completed", approvePrices: approvalsWritten > 0, approvalsWritten }
}

function approvalRows(approvals: readonly ApprovalItem[]): number[] {
  return [...new Set(approvals.flatMap((approval) => approval.rows))].sort((left, right) => left - right)
}

/**
 * Lock the catalog plans an outlet will be priced from after this
 * franchise's writes (including the franchise plan an outlet falls back to
 * when its own price is ended), and the variance threshold, and compare them
 * with what the fresh plan decided on and what the commit checked the book
 * against. A change rolls the franchise back, so no price is set or approved
 * on a catalog nobody saw. The locks hold until the franchise commits, so a
 * catalog or settings edit waits for it.
 */
export async function checkCatalogUnchanged(
  connection: PoolConnection,
  ops: readonly PlannedOp[],
  fresh: BookImportState,
  prepared: Pick<Prepared, "state" | "options">
): Promise<void> {
  const used = plansUsedBy(ops, fresh.assignments, fresh.plans)
  if (used.length === 0) return
  const planIds = used.map((plan) => plan.id)
  const [planRows] = await connection.query<RowDataPacket[]>(
    `SELECT id, price_annually, price_bi_annually, is_active, deleted_at FROM subscription_plans
      WHERE id IN (${placeholders(planIds)}) FOR UPDATE`,
    planIds
  )
  const locked: LockedPlanPrice[] = planRows.map((row) => ({
    id: String(row.id),
    priceAnnuallyMinor: parseAmountToMinor(row.price_annually),
    priceBiAnnuallyMinor: parseAmountToMinor(row.price_bi_annually),
    isActive: Number(row.is_active) === 1,
    isDeleted: row.deleted_at !== null,
  }))
  const [settingRows] = await connection.query<RowDataPacket[]>(
    `SELECT override_variance_threshold_pct FROM renewal_settings WHERE id = 1 FOR UPDATE`
  )
  const lockedThreshold =
    settingRows[0] === undefined ? DEFAULT_RENEWAL_SETTINGS.overrideVarianceThresholdPct : Number(settingRows[0].override_variance_threshold_pct)
  const drift = catalogDrift(used, prepared.state.plans, locked, prepared.options.thresholdPercent, lockedThreshold)
  if (drift) {
    throw new FranchiseConflictError(drift)
  }
}

// ---------------------------------------------------------------------------
// Executing a franchise's operations
// ---------------------------------------------------------------------------

export type ExecutionContext = {
  userId: string
  thresholdPercent: number
  canApprovePrices: boolean
  /** Recorded on every assignment the import creates (`import_run_id`). */
  runId: string
}

const NEEDS_KEY =
  "An imported price needs approval and you do not hold the Plan Catalog approve-override key. Ask someone who holds it to commit."

/**
 * Execute a franchise's planned writes on its transaction. Any write whose
 * precondition no longer holds (an approval someone decided first, an
 * assignment already ended) throws `FranchiseConflictError`, rolling the
 * franchise back. Outlet changes staff made since the plan are kept: those
 * writes are left out and returned, so the rows can say so.
 */
export async function executeOps(
  connection: PoolConnection,
  franchiseKey: string,
  ops: readonly PlannedOp[],
  context: ExecutionContext
): Promise<ExecutionSkip[]> {
  const skips: ExecutionSkip[] = []
  const created = new Map<string, string>()
  const real = (id: string): string => {
    if (!id.startsWith(NEW_ID_PREFIX)) return id
    const resolved = created.get(id)
    if (!resolved) throw new Error(`Planned row ${id} was used before it was created.`)
    return resolved
  }

  for (const [opIndex, op] of ops.entries()) {
    switch (op.kind) {
      case "update_subscription": {
        // Read under lock and re-applied, so the audit events record what
        // the row really was, and a staff edit since the plan is respected.
        const [rows] = await connection.query<RowDataPacket[]>(
          `SELECT is_active, activity_set_by, billing_hold, hold_reason, billed_by, reseller_name, ship_to_address
             FROM outlet_subscriptions WHERE id = ? AND franchise_id = ? AND deleted_at IS NULL FOR UPDATE`,
          [op.subscriptionId, franchiseKey]
        )
        const row = rows[0]
        if (!row) {
          throw new FranchiseConflictError(`Outlet ${op.outletId} left SIMS while the import ran. Re-run the import.`)
        }
        const update = buildOutletUpdate(
          {
            isActive: Number(row.is_active) === 1,
            activitySetBy: row.activity_set_by === "pos" || row.activity_set_by === "staff" ? row.activity_set_by : null,
            billingHold: Number(row.billing_hold) === 1,
            holdReason: row.hold_reason ?? null,
            billedBy: row.billed_by === "reseller" ? "reseller" : "slurp",
            resellerName: row.reseller_name ?? null,
            shipToAddress: row.ship_to_address ?? null,
          },
          op.changes,
          op.subscriptionId,
          franchiseKey,
          op.expected
        )
        if (update.skipped.length > 0) {
          skips.push({ opIndex, rows: op.rows, skipped: update.skipped })
        }
        if (update.sql) {
          await connection.query<ResultSetHeader>(update.sql, update.values)
        }
        for (const event of update.events) {
          await recordSwitchEvent(connection, franchiseKey, op.outletId, event, context.userId, BOOK_IMPORT_EVENT_SOURCE)
        }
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
          context.thresholdPercent,
          context.runId
        )
        // The catalog and threshold are locked and checked, so the write's
        // own approval rule agrees with the plan's; if not, stop.
        if ((result.approvalStatus === "pending") !== op.needsApproval) {
          throw new FranchiseConflictError(
            "An imported price's approval rule changed while the import ran, so nothing of this franchise was saved. Run the dry run again, then commit."
          )
        }
        // The book's price is final: nothing the import sets is left pending.
        if (result.approvalStatus === "pending") {
          if (!context.canApprovePrices) {
            throw new FranchiseConflictError(NEEDS_KEY)
          }
          const approved = await decideAssignmentOverride(result.assignmentId, "approved", context.userId, connection)
          if (!approved) {
            throw new FranchiseConflictError("An imported price could not be approved while the import ran. Re-run the import.")
          }
        }
        break
      }
      case "deactivate_assignment": {
        if (op.fallback) {
          // The franchise price the outlet falls back to must still invoice
          // as planned; someone may have rejected or ended it meanwhile.
          const [fallbackRows] = await connection.query<RowDataPacket[]>(
            `SELECT approval_status FROM subscription_plan_assignments
              WHERE id = ? AND is_active = 1 AND deleted_at IS NULL FOR UPDATE`,
            [op.fallback.assignmentId]
          )
          if (fallbackRows[0]?.approval_status !== op.fallback.approvalStatus) {
            throw new FranchiseConflictError(
              "The franchise price changed while the import ran, so no outlet price was ended and nothing of this franchise was saved. Re-run the import."
            )
          }
        }
        const ended = await deactivateAssignment(op.assignmentId, connection)
        if (!ended) {
          throw new FranchiseConflictError(
            "An earlier imported price was changed or ended by someone else while the import ran, so nothing of this franchise was saved. Re-run the import."
          )
        }
        break
      }
      case "approve_assignment": {
        if (op.needsKey && !context.canApprovePrices) {
          throw new FranchiseConflictError(NEEDS_KEY)
        }
        const approved = await approveImportedAssignment(op.assignmentId, op.fromStatus, context.userId, connection)
        if (!approved) {
          throw new FranchiseConflictError(
            "An imported price was approved, rejected or ended by someone else while the import ran, so nothing of this franchise was saved. Re-run the import."
          )
        }
        break
      }
      case "enable_group_invoice": {
        await connection.query<ResultSetHeader>(
          `INSERT INTO renewal_franchise_settings (franchise_id) VALUES (?)
           ON DUPLICATE KEY UPDATE franchise_id = VALUES(franchise_id)`,
          [franchiseKey]
        )
        const [settingRows] = await connection.query<RowDataPacket[]>(
          `SELECT group_invoice_enabled FROM renewal_franchise_settings WHERE franchise_id = ? FOR UPDATE`,
          [franchiseKey]
        )
        if (Number(settingRows[0]?.group_invoice_enabled) === 1) break
        // A 2nd Central staff switched off, put on hold or moved to a reseller
        // since the plan no longer qualifies the franchise: lock and re-read them.
        const [secondRows] = await connection.query<RowDataPacket[]>(
          `SELECT outlet_id, is_active, billing_hold, billed_by FROM outlet_subscriptions
            WHERE franchise_id = ? AND outlet_id IN (${placeholders(op.outletIds)}) AND deleted_at IS NULL
            FOR UPDATE`,
          [franchiseKey, ...op.outletIds]
        )
        const stillBilled = secondRows.some(
          (row) => Number(row.is_active) === 1 && Number(row.billing_hold) === 0 && row.billed_by === "slurp"
        )
        if (!stillBilled) {
          skips.push({ opIndex, rows: op.rows, skipped: ["grouped invoicing (the 2nd Central is no longer billed)"] })
          break
        }
        // A person who switched it off since the plan was made keeps that choice.
        const [eventRows] = await connection.query<RowDataPacket[]>(
          `SELECT payload_json FROM renewal_subscription_events
            WHERE event_type = 'group_invoice_changed' AND franchise_id = ?
            ORDER BY id DESC LIMIT 1`,
          [franchiseKey]
        )
        const latest = parseJson<{ to?: unknown }>(eventRows[0]?.payload_json)
        if (groupInvoiceSnapshot(false, latest?.to).switchedOffByStaff) {
          skips.push({ opIndex, rows: op.rows, skipped: ["grouped invoicing (switched off in SIMS)"] })
          break
        }
        await connection.query<ResultSetHeader>(
          `UPDATE renewal_franchise_settings SET group_invoice_enabled = 1, updated_by_user_id = ? WHERE franchise_id = ?`,
          [context.userId, franchiseKey]
        )
        const event = groupInvoiceEvent(false, true)
        if (event) {
          await recordSwitchEvent(
            connection,
            franchiseKey,
            null,
            { ...event, reason: "The franchise has a 2nd Central" },
            context.userId,
            BOOK_IMPORT_EVENT_SOURCE
          )
        }
        break
      }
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
        await writeBookProfile(connection, franchiseKey, op, context.userId)
        break
    }
  }
  return skips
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
 * Write a planned billing profile (see `buildProfileWrite`). A create finds
 * no profile under lock; an update finds the book's own unconfirmed one. If
 * a person or a Bukku import got there first, the franchise rolls back. A
 * fill only touches empty columns, so it is safe whatever happened.
 */
async function writeBookProfile(
  connection: PoolConnection,
  franchiseKey: string,
  op: Extract<PlannedOp, { kind: "write_profile" }>,
  userId: string
): Promise<void> {
  if (op.mode === "create") {
    const [rows] = await connection.query<RowDataPacket[]>(
      `SELECT id FROM renewal_billing_profiles WHERE franchise_id = ? FOR UPDATE`,
      [franchiseKey]
    )
    if (rows.length > 0) {
      throw new FranchiseConflictError("A billing profile was added while the import ran. Re-run the import.")
    }
  }
  const write = buildProfileWrite(op.mode, franchiseKey, op.fields, userId)
  const [result] = await connection.query<ResultSetHeader>(write.sql, write.values)
  if (write.expectOneRow && result.affectedRows !== 1) {
    throw new FranchiseConflictError("The billing profile was edited, confirmed or linked to Bukku while the import ran. Re-run the import.")
  }
  await refreshOpenDocuments([franchiseKey], connection)
}

// ---------------------------------------------------------------------------
// Past runs
// ---------------------------------------------------------------------------

const RUN_COLUMNS = `r.id, r.file_name, r.file_sha256, r.approve_prices, r.counts_json, r.error_message,
  COALESCE(JSON_LENGTH(r.rows_json), 0) AS saved_rows,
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
    savedRows: Number(row.saved_rows ?? 0),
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
  const run = mapRun(row)
  const saved = parseJson<RowOutcome[]>(row.rows_json) ?? []
  // A run that stopped early has no tally, only the rows saved as each
  // franchise committed; count those so they can be shown.
  return {
    ...run,
    counts: run.counts ?? (saved.length > 0 ? countSavedRows(saved) : null),
    rows: saved,
    summary: buildImportSummary(saved),
  }
}
