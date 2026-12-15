/**
 * Planning a renewal book import: what to write for each franchise, given
 * the parsed book and what SIMS holds now.
 *
 * Planning compares the book with the current state and emits an operation
 * only where they differ. That is what makes re-importing the same file a
 * no-op: the second pass finds nothing different and plans nothing.
 *
 * The same `planFranchise` runs twice on commit. The dry run plans every
 * franchise from one bulk read. Commit then re-plans each franchise that has
 * work from a fresh read inside its own transaction, behind the franchise
 * lock, and executes exactly that. A franchise someone edited between the dry
 * run and the commit is planned against the edit, not against stale data.
 *
 * The rules for each area are in the functions below. In short:
 * - The import never undoes a decision someone made in SIMS. It switches
 *   outlets off and puts them on hold from the book's Status, but never
 *   switches one on, lifts a hold or moves one back to Slurp billing; a book
 *   that disagrees is reported. Expiry is reported against `valid_until`,
 *   never written.
 * - The Licence Plan cell names the plan: the active plan whose Licence
 *   matches it, ignoring case, spaces and punctuation; of several (two PLUS
 *   plans), the one whose price for the row's term is the book's price, else
 *   the closest. A row whose licence no plan has gets none and is listed
 *   under "Fix before commit".
 * - The book's price is final: catalog when it equals the plan's price for
 *   the term, otherwise an agreed price. Committing approves every imported
 *   price, the committer as approver; none is left pending. A book with a
 *   price over the variance threshold needs the approve-override key to
 *   commit (checked by the caller from `approvals`).
 * - Prices become plan assignments. A price set in SIMS by staff is kept and
 *   reported when the book differs; only an assignment an earlier import made
 *   is superseded. Franchise scope when every billable outlet of the
 *   franchise, in SIMS and in the book, agrees on plan, term and price;
 *   outlet scope otherwise. The book's price is an override when it differs
 *   from the catalog.
 * - PIC 1 becomes the renewal PIC and PIC 2 and 3 CCs, on the same scope rule.
 *   Contacts are reused by email. A PIC someone already holds is kept, for the
 *   outlet or for the whole franchise.
 * - The billing profile is created when there is none and kept current when
 *   the book wrote it. A profile a person entered, confirmed or linked to
 *   Bukku only has its empty fields filled; differences are reported.
 *
 * Pure: no database, no next/server. Unit-tested.
 */

import type { ContactMapping } from "../contact-mappings.ts"
import { sameBillingAddress } from "./address-compare.ts"
import { BOOK_HOLD_PREFIX, phoneVariants } from "./book-import-parse.ts"
import type { BookBilling, BookPerson, ParsedBookRow } from "./book-import-parse.ts"
import { isMobileNumber } from "./channel-defaults.ts"
import { decidePicMapping } from "./pic-mapping.ts"
import { isUsableEmail, toE164 } from "./pic-resolution.ts"
import type { Channel } from "./pic-resolution.ts"
import { requiresOverrideApproval } from "./plan-resolution.ts"
import type { ApprovalStatus, AssignmentScope, BillingTerm } from "./plan-resolution.ts"
import { normalizeLicence } from "./plan-validation.ts"

/** Every agreed price the import sets carries this reason, followed by the import date. */
export const IMPORT_REASON_PREFIX = "Imported from renewal book"

// ---------------------------------------------------------------------------
// State: what SIMS holds now, as the loader reads it.
// ---------------------------------------------------------------------------

export type PlanSnapshot = {
  id: string
  /** The plan code: breaks a tie between plans of one licence (lowest first). */
  code: string
  name: string
  /** The plan's Licence, matched against the book's Licence Plan cell. */
  licensePlan: string
  priceAnnuallyMinor: number | null
  priceBiAnnuallyMinor: number | null
}

export type SubscriptionSnapshot = {
  id: string
  franchiseId: string
  outletId: string
  outletName: string | null
  /** `YYYY-MM-DD`, or null when SIMS has no expiry for the outlet. */
  validUntilDate: string | null
  billedBy: "slurp" | "reseller"
  resellerName: string | null
  billingHold: boolean
  holdReason: string | null
  isActive: boolean
  /** Who set `is_active` (migration 046): the POS sync, a person, or nobody yet. */
  activitySetBy: "pos" | "staff" | null
  shipToAddress: string | null
}

export type AssignmentSnapshot = {
  id: string
  planId: string
  scope: AssignmentScope
  franchiseId: string
  outletId: string | null
  term: BillingTerm
  overrideAnnuallyMinor: number | null
  overrideBiAnnuallyMinor: number | null
  approvalStatus: ApprovalStatus
  /** A human label only; never read to decide who made the assignment. */
  overrideReason: string | null
  /**
   * The renewal book import run that made it (migration 049), or null for one
   * a person made. The only thing that makes an assignment the import's own.
   * Assignments this plan is about to create carry `PLANNED_RUN`.
   */
  importRunId: string | null
  /** The plan's name and catalog prices, for reporting a price the import keeps. */
  planName: string
  catalogAnnuallyMinor: number | null
  catalogBiAnnuallyMinor: number | null
}

export type ContactSnapshot = {
  id: string
  name: string
  /** Lowercased. */
  email: string
  /** Stored `phone_normalized` values, primary first. */
  phones: string[]
  channels: Array<{ channel: Channel; isEnabled: boolean }>
  mappings: ContactMapping[]
}

/** A contact designated renewal PIC for one slot: a franchise, and an outlet or the whole franchise. */
export type PicHolder = {
  mappingId: string
  contactId: string
  contactName: string
  /** Canonical franchise key, whichever alias the mapping is filed under. */
  franchiseId: string
  outletId: string | null
}

export type ProfileFields = BookBilling

export type ProfileSnapshot = ProfileFields & {
  /** `billing_city`. The import never writes it; it is read so an address that only adds the town is not a difference. */
  city?: string | null
  franchiseId: string
  source: "bukku" | "manual" | "renewal_book"
  matchStatus: "auto" | "confirmed" | "manual"
}

export type BookImportState = {
  subscriptions: SubscriptionSnapshot[]
  /** Live assignments only. */
  assignments: AssignmentSnapshot[]
  /** Active plans in the catalog. */
  plans: PlanSnapshot[]
  /** Contacts the book's emails or phones may collide with. */
  contacts: ContactSnapshot[]
  picHolders: PicHolder[]
  profiles: ProfileSnapshot[]
  /** `merchants.fid` → `merchants.external_id`, for a book FID that is not itself the key. */
  franchiseAliases: Map<string, string>
  /** A `merchants.fid` shared by several merchants, with their keys. Never resolved. */
  ambiguousFids: Map<string, string[]>
  /** Grouped invoicing per franchise key, where SIMS has a settings row or a switch event. Absent: off, never set. */
  groupInvoice: Map<string, GroupInvoiceSnapshot>
}

/** A franchise's grouped-invoicing switch, and whether a person last switched it off. */
export type GroupInvoiceSnapshot = {
  enabled: boolean
  /** The latest `group_invoice_changed` audit event switched it off. Such a choice is kept. */
  switchedOffByStaff: boolean
}

export type BookImportOptions = {
  /** Agreed prices further than this from the catalog need approving; committing approves them. */
  thresholdPercent: number
  /** `YYYY-MM-DD` in Kuala Lumpur, written into the override reason. */
  importDate: string
}

// ---------------------------------------------------------------------------
// Operations: what the apply layer executes, in order.
// ---------------------------------------------------------------------------

/** Ids starting with `new:` name a row this plan creates; the executor maps them to real ids. */
export const NEW_ID_PREFIX = "new:"

/** What the import may change on an outlet: only ever out of billing, plus the ship-to address. */
export type SubscriptionFlagChanges = {
  billedBy?: "reseller"
  resellerName?: string
  isActive?: false
  /** Why the outlet is switched off (e.g. "Status TERMINATED"), recorded in the switch event. */
  offReason?: string
  billingHold?: true
  holdReason?: string
  shipToAddress?: string
}

/**
 * The outlet as the plan saw it. The executor re-reads the row under lock and
 * applies a change only while the fields it depends on still hold these
 * values; a staff edit in between wins, and the row says so.
 */
export type OutletExpectation = {
  isActive: boolean
  activitySetBy: "pos" | "staff" | null
  billingHold: boolean
  billedBy: "slurp" | "reseller"
  shipToAddress: string | null
}

export type ChannelSetting = { channel: Channel; isEnabled: boolean }

export type ImportOp =
  | {
      kind: "update_subscription"
      subscriptionId: string
      outletId: string
      changes: SubscriptionFlagChanges
      expected: OutletExpectation
    }
  | {
      kind: "create_assignment"
      scope: AssignmentScope
      outletId: string | null
      planId: string
      term: BillingTerm
      overrideAnnuallyMinor: number | null
      overrideBiAnnuallyMinor: number | null
      overrideReason: string | null
      needsApproval: boolean
      /** Approve on creation, as the person committing. */
      approve: boolean
    }
  | {
      kind: "deactivate_assignment"
      assignmentId: string
      /**
       * The existing franchise assignment the outlet falls back to, and the
       * status the plan relied on (after this commit's approvals). The
       * executor locks it and ends the outlet's price only while it still
       * holds. Absent when the fallback is created in the same commit.
       */
      fallback?: { assignmentId: string; approvalStatus: ApprovalStatus }
    }
  | {
      kind: "approve_assignment"
      assignmentId: string
      /** The status the plan saw; the write applies only while it still holds. */
      fromStatus: "pending" | "not_required"
      /** Over the variance threshold: committing it needs the approve-override key. */
      needsKey: boolean
    }
  | {
      kind: "enable_group_invoice"
      /** The 2nd Central outlets that qualify it; the executor re-checks them under lock. */
      outletIds: string[]
    }
  | { kind: "create_contact"; contactId: string; name: string; email: string; phones: string[]; channels: ChannelSetting[] }
  | { kind: "add_contact_phones"; contactId: string; phones: string[] }
  | { kind: "set_contact_channels"; contactId: string; channels: ChannelSetting[] }
  | { kind: "add_mapping"; mappingId: string; contactId: string; outletId: string | null }
  | { kind: "designate"; mappingId: string; isRenewalPic: boolean; isRenewalCc: boolean }
  | {
      kind: "write_profile"
      /** create: no profile yet. update: the book's own profile. fill: only the profile's empty fields. */
      mode: "create" | "update" | "fill"
      fields: Partial<ProfileFields>
    }

export type PlannedOp = ImportOp & {
  /** Sheet rows this operation serves. */
  rows: number[]
  /** Whether it creates something new or changes something that exists. */
  effect: "create" | "update"
  summary: string
}

export type RowStatus = "create" | "update" | "unchanged" | "error"

/**
 * What the report summary groups a row under. A row can carry several.
 *
 * Fix before commit: the row is skipped, or imports without a plan or a PIC.
 * Will change: what committing writes for the row.
 * For information: reported only; nothing to fix before committing.
 */
export type ImportNoteCode =
  // Fix before commit
  | "unknown_licence"
  | "blank_licence"
  | "no_term_price"
  | "duplicate_row"
  | "blank_oid"
  | "unknown_outlet"
  | "row_error"
  | "no_pic_email"
  | "no_price"
  // Will change
  | "change_price"
  | "change_contact"
  | "change_profile"
  | "change_outlet_off"
  | "change_outlet_hold"
  | "change_outlet_reseller"
  | "change_ship_to"
  | "change_grouping"
  // For information
  | "agreed_price"
  | "expiry_differs"
  | "sims_kept"
  | "unknown_status"

/** An off-catalog price the import sets, as the summary lists it. */
export type NotePrice = {
  planName: string
  catalogMinor: number
  bookMinor: number
  /** (book - catalog) / catalog, in percent, one decimal. */
  variancePercent: number
  /** Beyond the variance threshold: committing approves it, which needs the approve-override key. */
  overThreshold: boolean
}

export type ImportNote = {
  code: ImportNoteCode
  /** Groups rows within a code: the licence for licence notes, what SIMS kept for `sims_kept`, the status text. */
  detail: string | null
  /** `agreed_price` only. */
  price?: NotePrice
}

export type RowOutcome = {
  rowNumber: number
  fid: string
  oid: string
  outletName: string | null
  status: RowStatus
  changes: string[]
  warnings: string[]
  errors: string[]
  expiryMismatch: boolean
  /** For the report summary. Absent on runs saved before 4.50.0. */
  notes?: ImportNote[]
}

export type ImportCounts = {
  rows: number
  create: number
  update: number
  unchanged: number
  error: number
  /** Rows with at least one warning, whatever their status. */
  warning: number
  franchises: number
  assignmentsCreated: number
  assignmentsNeedingApproval: number
  assignmentsApproved: number
  assignmentsEnded: number
  contactsCreated: number
  picsSet: number
  ccsSet: number
  profilesWritten: number
  subscriptionsUpdated: number
  expiryMismatches: number
  /** Rows whose price set in SIMS was kept over a different one in the book. */
  priceConflicts: number
  /** Franchises whose commit rolled back. Zero in a dry run. */
  failedFranchises: number
}

/**
 * An agreed price over the variance threshold that committing approves, the
 * committer recorded as approver. Any in a book means committing it needs
 * the approve-override key.
 */
export type ApprovalItem = {
  franchiseId: string
  /** Null for the whole franchise. */
  outletId: string | null
  outletName: string | null
  planName: string
  term: BillingTerm
  catalogMinor: number
  agreedMinor: number
  /** (agreed - catalog) / catalog, in percent, one decimal. */
  variancePercent: number
  rows: number[]
}

/** A book row matched to its outlet, ready to plan. */
export type ResolvedRow = ParsedBookRow & { franchiseKey: string }

export type FranchiseGroup = {
  franchiseKey: string
  rows: ResolvedRow[]
  /** Rows of this franchise that could not be imported; they rule out franchise scope. */
  blockedRows: number
}

export type FranchisePlan = {
  franchiseKey: string
  ops: PlannedOp[]
  /** Per sheet row. */
  warnings: Map<number, string[]>
  errors: Map<number, string[]>
  /** Per sheet row, for the summary; changes are derived from `ops`. */
  notes: Map<number, ImportNote[]>
  expiryMismatches: Set<number>
  /** Rows whose SIMS price was kept over the book's. */
  priceConflicts: Set<number>
  approvals: ApprovalItem[]
}

export type BookImportPlan = {
  groups: FranchiseGroup[]
  /** Rows that could not be imported, with why. */
  rejected: Map<number, string[]>
  /** Why each rejected row was rejected, for the summary. */
  rejectedNotes: Map<number, ImportNote[]>
  franchises: FranchisePlan[]
  rows: RowOutcome[]
  counts: ImportCounts
  approvals: ApprovalItem[]
}

// ---------------------------------------------------------------------------
// Working state: the snapshot, updated as operations are planned, so a later
// row or franchise sees a contact an earlier one is about to create.
// ---------------------------------------------------------------------------

function slotKey(franchiseId: string, outletId: string | null): string {
  return `${franchiseId}\u0001${outletId ?? ""}`
}

export class WorkingState {
  readonly plans: Map<string, PlanSnapshot>
  readonly aliases: Map<string, string>
  readonly ambiguousFids: Map<string, string[]>
  private readonly groupInvoice: Map<string, GroupInvoiceSnapshot>
  private readonly subscriptions = new Map<string, SubscriptionSnapshot>()
  private readonly subscriptionsByFranchise = new Map<string, SubscriptionSnapshot[]>()
  private readonly assignments: AssignmentSnapshot[]
  private readonly contacts = new Map<string, ContactSnapshot>()
  private readonly picHolders = new Map<string, PicHolder>()
  private readonly profiles = new Map<string, ProfileSnapshot>()
  private sequence = 0

  constructor(state: BookImportState) {
    this.plans = new Map(state.plans.map((plan) => [plan.id, plan]))
    this.aliases = state.franchiseAliases
    this.ambiguousFids = state.ambiguousFids
    this.groupInvoice = new Map([...state.groupInvoice].map(([key, value]) => [key, { ...value }]))
    for (const subscription of state.subscriptions) {
      // One copy serves both lookups, so a flag the plan changes (an outlet
      // switched off) is seen by `outletsOf` too. With separate objects the
      // first run still counted a just-closed outlet as billable and chose
      // outlet scope, and the next run chose franchise scope: not idempotent.
      const copy = { ...subscription }
      this.subscriptions.set(slotKey(subscription.franchiseId, subscription.outletId), copy)
      const list = this.subscriptionsByFranchise.get(subscription.franchiseId) ?? []
      list.push(copy)
      this.subscriptionsByFranchise.set(subscription.franchiseId, list)
    }
    this.assignments = state.assignments.map((assignment) => ({ ...assignment }))
    for (const contact of state.contacts) {
      this.contacts.set(contact.id, {
        ...contact,
        phones: [...contact.phones],
        channels: [...contact.channels],
        mappings: contact.mappings.map((mapping) => ({ ...mapping })),
      })
    }
    for (const holder of state.picHolders) {
      this.picHolders.set(slotKey(holder.franchiseId, holder.outletId), holder)
    }
    for (const profile of state.profiles) {
      this.profiles.set(profile.franchiseId, profile)
    }
  }

  nextId(kind: string): string {
    this.sequence += 1
    return `${NEW_ID_PREFIX}${kind}-${this.sequence}`
  }

  /** The franchise key a book FID refers to: itself when SIMS has its outlets, else its alias. */
  franchiseKeyFor(fid: string): string | null {
    if (this.subscriptionsByFranchise.has(fid)) return fid
    const alias = this.aliases.get(fid)
    return alias && this.subscriptionsByFranchise.has(alias) ? alias : null
  }

  subscription(franchiseId: string, outletId: string): SubscriptionSnapshot | null {
    return this.subscriptions.get(slotKey(franchiseId, outletId)) ?? null
  }

  outletsOf(franchiseId: string): SubscriptionSnapshot[] {
    return this.subscriptionsByFranchise.get(franchiseId) ?? []
  }

  assignmentAt(franchiseId: string, scope: AssignmentScope, outletId: string | null): AssignmentSnapshot | null {
    return (
      this.assignments.find(
        (assignment) =>
          assignment.franchiseId === franchiseId &&
          assignment.scope === scope &&
          (assignment.outletId ?? null) === (scope === "franchise" ? null : outletId)
      ) ?? null
    )
  }

  replaceAssignment(next: AssignmentSnapshot): void {
    const index = this.assignments.findIndex(
      (assignment) =>
        assignment.franchiseId === next.franchiseId &&
        assignment.scope === next.scope &&
        (assignment.outletId ?? null) === (next.outletId ?? null)
    )
    if (index >= 0) this.assignments.splice(index, 1)
    this.assignments.push(next)
  }

  removeAssignment(id: string): void {
    const index = this.assignments.findIndex((assignment) => assignment.id === id)
    if (index >= 0) this.assignments.splice(index, 1)
  }

  setApproved(id: string): void {
    const assignment = this.assignments.find((entry) => entry.id === id)
    if (assignment) assignment.approvalStatus = "approved"
  }

  /** Contacts with this email, oldest first. */
  contactsByEmail(email: string): ContactSnapshot[] {
    return [...this.contacts.values()]
      .filter((contact) => contact.email === email)
      .sort((left, right) => compareIds(left.id, right.id))
  }

  /** The contact, other than `exceptId`, that already holds this number in any written form. */
  phoneOwner(e164: string, exceptId: string | null): ContactSnapshot | null {
    const variants = new Set(phoneVariants(e164))
    for (const contact of this.contacts.values()) {
      if (contact.id !== exceptId && contact.phones.some((phone) => variants.has(phone))) {
        return contact
      }
    }
    return null
  }

  contact(id: string): ContactSnapshot | null {
    return this.contacts.get(id) ?? null
  }

  addContact(contact: ContactSnapshot): void {
    this.contacts.set(contact.id, contact)
  }

  picHolder(franchiseId: string, outletId: string | null): PicHolder | null {
    return this.picHolders.get(slotKey(franchiseId, outletId)) ?? null
  }

  setPicHolder(holder: PicHolder): void {
    this.picHolders.set(slotKey(holder.franchiseId, holder.outletId), holder)
  }

  groupInvoiceOf(franchiseId: string): GroupInvoiceSnapshot {
    return this.groupInvoice.get(franchiseId) ?? { enabled: false, switchedOffByStaff: false }
  }

  enableGroupInvoice(franchiseId: string): void {
    this.groupInvoice.set(franchiseId, { enabled: true, switchedOffByStaff: false })
  }

  profile(franchiseId: string): ProfileSnapshot | null {
    return this.profiles.get(franchiseId) ?? null
  }

  setProfile(profile: ProfileSnapshot): void {
    this.profiles.set(profile.franchiseId, profile)
  }
}

/** Numeric ids in numeric order; planned (`new:`) ids after real ones. */
function compareIds(left: string, right: string): number {
  const a = /^\d+$/.test(left) ? Number(left) : Number.MAX_SAFE_INTEGER
  const b = /^\d+$/.test(right) ? Number(right) : Number.MAX_SAFE_INTEGER
  return a === b ? left.localeCompare(right) : a - b
}

// ---------------------------------------------------------------------------
// Franchise aliases
// ---------------------------------------------------------------------------

/**
 * Map each merchant fid to the franchise key (`external_id`) it stands for,
 * from the merchants rows the book FIDs match. `merchants.fid` is not unique:
 * a fid shared by several merchants is ambiguous and maps to none of them, so
 * a row using it is reported, never assigned to whichever merchant came last.
 */
export function buildFranchiseAliases(merchants: ReadonlyArray<{ externalId: string | null; fid: string | null }>): {
  aliases: Map<string, string>
  ambiguous: Map<string, string[]>
} {
  const byFid = new Map<string, Set<string>>()
  for (const merchant of merchants) {
    if (!merchant.externalId || !merchant.fid || merchant.fid === merchant.externalId) continue
    const keys = byFid.get(merchant.fid) ?? new Set<string>()
    keys.add(merchant.externalId)
    byFid.set(merchant.fid, keys)
  }
  const aliases = new Map<string, string>()
  const ambiguous = new Map<string, string[]>()
  for (const [fid, keys] of byFid) {
    const list = [...keys].sort(compareIds)
    if (list.length === 1) aliases.set(fid, list[0])
    else ambiguous.set(fid, list)
  }
  return { aliases, ambiguous }
}

// ---------------------------------------------------------------------------
// Row resolution
// ---------------------------------------------------------------------------

/**
 * Match book rows to outlets and group them by franchise.
 *
 * A row is skipped, never guessed, when its FID or OID is blank, when another
 * row has the same FID:OID (every copy is skipped, since which is right is a
 * person's call), when no outlet in SIMS has that FID:OID, or when the row
 * already carries a parse error.
 */
export function resolveBookRows(
  rows: readonly ParsedBookRow[],
  work: WorkingState
): { groups: FranchiseGroup[]; rejected: Map<number, string[]>; rejectedNotes: Map<number, ImportNote[]> } {
  const rejected = new Map<number, string[]>()
  const rejectedNotes = new Map<number, ImportNote[]>()
  const reject = (row: ParsedBookRow, message: string, code: ImportNoteCode) => {
    const list = rejected.get(row.rowNumber) ?? [...row.errors]
    if (!list.includes(message)) list.push(message)
    rejected.set(row.rowNumber, list)
    addNote(rejectedNotes, row.rowNumber, { code, detail: null })
  }

  const byPair = new Map<string, ParsedBookRow[]>()
  for (const row of rows) {
    if (!row.fid || !row.oid) continue
    const key = `${row.fid}:${row.oid}`
    byPair.set(key, [...(byPair.get(key) ?? []), row])
  }

  const groups = new Map<string, FranchiseGroup>()
  const group = (franchiseKey: string) => {
    const existing = groups.get(franchiseKey)
    if (existing) return existing
    const created: FranchiseGroup = { franchiseKey, rows: [], blockedRows: 0 }
    groups.set(franchiseKey, created)
    return created
  }

  const candidates: ResolvedRow[] = []
  for (const row of rows) {
    const franchiseKey = row.fid ? work.franchiseKeyFor(row.fid) : null
    const twins = byPair.get(`${row.fid}:${row.oid}`) ?? []

    if (row.errors.length > 0) {
      reject(row, row.errors[0], !row.oid ? "blank_oid" : !row.fid ? "unknown_outlet" : "row_error")
    } else if (twins.length > 1) {
      const others = twins.filter((twin) => twin !== row).map((twin) => twin.rowNumber)
      reject(row, `FID:OID ${row.fid}:${row.oid} is also on row ${others.join(", ")}; every copy is skipped.`, "duplicate_row")
    } else if (!franchiseKey && work.ambiguousFids.has(row.fid)) {
      reject(
        row,
        `FID ${row.fid} is the fid of more than one merchant in SIMS (${(work.ambiguousFids.get(row.fid) ?? []).join(", ")}), so the row was skipped. Use the merchant's own FID.`,
        "unknown_outlet"
      )
    } else if (!franchiseKey) {
      reject(row, `No franchise with FID ${row.fid} is in SIMS. Run the subscription sync, or check the FID.`, "unknown_outlet")
    } else if (!work.subscription(franchiseKey, row.oid)) {
      reject(row, `FID ${row.fid} has no outlet with OID ${row.oid} in SIMS.`, "unknown_outlet")
    } else {
      candidates.push({ ...row, franchiseKey })
      continue
    }
    if (franchiseKey) group(franchiseKey).blockedRows += 1
  }

  // Two FIDs that are aliases of one franchise can name the same outlet.
  const byOutlet = new Map<string, ResolvedRow[]>()
  for (const row of candidates) {
    const key = slotKey(row.franchiseKey, row.oid)
    byOutlet.set(key, [...(byOutlet.get(key) ?? []), row])
  }
  for (const row of candidates) {
    const twins = byOutlet.get(slotKey(row.franchiseKey, row.oid)) ?? []
    if (twins.length > 1) {
      const others = twins.filter((twin) => twin !== row).map((twin) => twin.rowNumber)
      reject(row, `Row ${others.join(", ")} imports the same outlet under another FID; every copy is skipped.`, "duplicate_row")
      group(row.franchiseKey).blockedRows += 1
    } else {
      group(row.franchiseKey).rows.push(row)
    }
  }

  return {
    groups: [...groups.values()].sort((left, right) => compareIds(left.franchiseKey, right.franchiseKey)),
    rejected,
    rejectedNotes,
  }
}

// ---------------------------------------------------------------------------
// Planning one franchise
// ---------------------------------------------------------------------------

const TERM_LABEL: Record<BillingTerm, string> = { annually: "1 year", bi_annually: "6 months" }

export function formatMinor(minor: number): string {
  const whole = String(Math.trunc(Math.abs(minor) / 100)).replace(/\B(?=(\d{3})+(?!\d))/g, ",")
  return `RM ${minor < 0 ? "-" : ""}${whole}.${String(Math.abs(minor) % 100).padStart(2, "0")}`
}

/** Rows whose outlet SIMS bills, after this import's flag changes: active and billed by Slurp. */
function billableRows(franchiseKey: string, rows: readonly ResolvedRow[], work: WorkingState): ResolvedRow[] {
  return rows.filter((row) => {
    const subscription = work.subscription(franchiseKey, row.oid)
    return Boolean(subscription && subscription.isActive && subscription.billedBy === "slurp")
  })
}

type Collector = {
  ops: PlannedOp[]
  warnings: Map<number, string[]>
  errors: Map<number, string[]>
  notes: Map<number, ImportNote[]>
  expiryMismatches: Set<number>
  priceConflicts: Set<number>
  approvals: ApprovalItem[]
}

function warn(collector: Collector, rows: readonly number[], message: string): void {
  for (const row of rows) {
    const list = collector.warnings.get(row) ?? []
    if (!list.includes(message)) list.push(message)
    collector.warnings.set(row, list)
  }
}

function addNote(notes: Map<number, ImportNote[]>, row: number, note: ImportNote): void {
  const list = notes.get(row) ?? []
  if (!list.some((entry) => entry.code === note.code && entry.detail === note.detail)) list.push(note)
  notes.set(row, list)
}

/** File the rows under a summary heading. */
function note(collector: Collector, rows: readonly number[], code: ImportNoteCode, detail: string | null = null): void {
  for (const row of rows) addNote(collector.notes, row, { code, detail })
}

/** What SIMS kept over the book, as the summary names it. */
const KEPT = {
  price: "price",
  pic: "renewal PIC",
  profile: "billing profile",
  status: "outlet on/off or hold",
  reseller: "billed by",
  rejected: "price rejected in SIMS",
  pending: "price waiting for approval in SIMS",
  franchisePending: "franchise price waiting for approval",
  grouping: "grouped invoicing switched off in SIMS",
  changed: "outlet changed in SIMS during the import",
} as const

/**
 * Plan one franchise's writes against the working state, updating the state
 * as it goes. Rows whose outlet has vanished since resolution become errors.
 */
export function planFranchise(group: FranchiseGroup, work: WorkingState, options: BookImportOptions): FranchisePlan {
  const collector: Collector = {
    ops: [],
    warnings: new Map(),
    errors: new Map(),
    notes: new Map(),
    expiryMismatches: new Set(),
    priceConflicts: new Set(),
    approvals: [],
  }

  const rows: ResolvedRow[] = []
  let blocked = group.blockedRows
  for (const row of group.rows) {
    if (work.subscription(group.franchiseKey, row.oid)) {
      rows.push(row)
    } else {
      collector.errors.set(row.rowNumber, [`The outlet ${row.fid}:${row.oid} is no longer in SIMS.`])
      note(collector, [row.rowNumber], "unknown_outlet")
      blocked += 1
    }
  }
  for (const row of rows) {
    collector.warnings.set(row.rowNumber, [...row.warnings])
  }

  planSubscriptions(group.franchiseKey, rows, work, collector)
  const billable = billableRows(group.franchiseKey, rows, work)
  planPricing(group.franchiseKey, billable, blocked, work, options, collector)
  planContacts(group.franchiseKey, billable, blocked, work, collector)
  planProfile(group.franchiseKey, billable, work, collector)
  planGrouping(group.franchiseKey, billable, work, collector)

  return { franchiseKey: group.franchiseKey, ...collector }
}

// --- Outlet flags, ship-to and expiry ---------------------------------------

/**
 * Outlet flags from Branch and Status, one way only: the import takes an
 * outlet out of billing (off, on hold, billed by a reseller) and reports
 * every row where SIMS has it out and the book does not. Switching off
 * records `activity_set_by = 'staff'` (see `book-import-apply.ts`), so the
 * POS sync leaves it off. An outlet a person pinned on in SIMS is not
 * switched off; that is reported too.
 */
function planSubscriptions(
  franchiseKey: string,
  rows: readonly ResolvedRow[],
  work: WorkingState,
  collector: Collector
): void {
  for (const row of rows) {
    const subscription = work.subscription(franchiseKey, row.oid)
    if (!subscription) continue
    const rowNumbers = [row.rowNumber]

    if (row.expiryDate) {
      if (!subscription.validUntilDate) {
        warn(collector, rowNumbers, `SIMS has no expiry date for this outlet; the book says ${row.expiryDate}. Fix it in POS.`)
        collector.expiryMismatches.add(row.rowNumber)
      } else if (subscription.validUntilDate !== row.expiryDate) {
        warn(
          collector,
          rowNumbers,
          `Expiry differs: the book says ${row.expiryDate}, SIMS (from POS) says ${subscription.validUntilDate}. Fix it in POS if the book is right.`
        )
        collector.expiryMismatches.add(row.rowNumber)
      }
    }

    const changes: SubscriptionFlagChanges = {}
    const described: string[] = []
    const { flags } = row
    const expected: OutletExpectation = {
      isActive: subscription.isActive,
      activitySetBy: subscription.activitySetBy,
      billingHold: subscription.billingHold,
      billedBy: subscription.billedBy,
      shipToAddress: subscription.shipToAddress,
    }

    // Billed by: to a reseller only. Back to Slurp, or another reseller name, is a person's call.
    if (flags.reseller) {
      if (subscription.billedBy === "slurp") {
        changes.billedBy = "reseller"
        changes.resellerName = flags.reseller
        described.push(`billed by reseller (${flags.reseller})`)
      } else if ((subscription.resellerName ?? "") !== flags.reseller) {
        warn(
          collector,
          rowNumbers,
          `SIMS has this outlet billed by reseller ${subscription.resellerName ?? "(no name)"}; the book says ${flags.reseller}. SIMS was kept; change it by hand if the book is right.`
        )
        note(collector, rowNumbers, "sims_kept", KEPT.reseller)
      }
    } else if (subscription.billedBy === "reseller") {
      warn(
        collector,
        rowNumbers,
        `SIMS has this outlet billed by reseller ${subscription.resellerName ?? "(no name)"}; the book's Branch names no reseller. SIMS was kept; switch it to Slurp by hand if the book is right.`
      )
      note(collector, rowNumbers, "sims_kept", KEPT.reseller)
    }

    // Active: off only.
    if (flags.activity.kind === "off") {
      if (subscription.isActive && subscription.activitySetBy === "staff") {
        warn(
          collector,
          rowNumbers,
          `The book says ${flags.activity.reason}, but staff set this outlet on in SIMS, so it was kept on. Switch it off by hand if the book is right.`
        )
        note(collector, rowNumbers, "sims_kept", KEPT.status)
      } else if (subscription.isActive) {
        changes.isActive = false
        changes.offReason = flags.activity.reason
        described.push(`switched off for renewals (${flags.activity.reason})`)
      }
    } else if (flags.saysActive && !subscription.isActive) {
      warn(collector, rowNumbers, "Off in SIMS, active in the book: switch it on by hand if that is right.")
      note(collector, rowNumbers, "sims_kept", KEPT.status)
    }

    // Hold: on only.
    if (flags.hold.kind === "set") {
      if (!subscription.billingHold) {
        changes.billingHold = true
        changes.holdReason = flags.hold.reason
        described.push(`on billing hold (${flags.hold.reason.slice(BOOK_HOLD_PREFIX.length)})`)
      }
    } else if (flags.saysActive && subscription.billingHold) {
      warn(
        collector,
        rowNumbers,
        `On billing hold in SIMS (${subscription.holdReason ?? "no reason given"}), active in the book: lift the hold by hand if that is right.`
      )
      note(collector, rowNumbers, "sims_kept", KEPT.status)
    }

    if (row.shipToAddress && row.shipToAddress !== subscription.shipToAddress) {
      changes.shipToAddress = row.shipToAddress
      described.push("ship-to address")
    }

    if (described.length > 0) {
      collector.ops.push({
        kind: "update_subscription",
        subscriptionId: subscription.id,
        outletId: row.oid,
        changes,
        expected,
        rows: rowNumbers,
        effect: "update",
        summary: `Outlet: ${described.join(", ")}.`,
      })
      // The reason is for the audit event; the outlet itself has no such field.
      for (const [key, value] of Object.entries(changes)) {
        if (key !== "offReason") Object.assign(subscription, { [key]: value })
      }
      if (changes.isActive === false) subscription.activitySetBy = "staff"
    }
  }
}

// --- Prices -----------------------------------------------------------------

type DesiredPrice = {
  planId: string
  planName: string
  term: BillingTerm
  catalogMinor: number
  priceMinor: number
  overrideAnnuallyMinor: number | null
  overrideBiAnnuallyMinor: number | null
  needsApproval: boolean
}

function priceKey(price: DesiredPrice): string {
  return [price.planId, price.term, price.overrideAnnuallyMinor, price.overrideBiAnnuallyMinor].join("|")
}

function matchesPrice(assignment: AssignmentSnapshot, price: DesiredPrice): boolean {
  return (
    assignment.planId === price.planId &&
    assignment.term === price.term &&
    (assignment.overrideAnnuallyMinor ?? null) === price.overrideAnnuallyMinor &&
    (assignment.overrideBiAnnuallyMinor ?? null) === price.overrideBiAnnuallyMinor
  )
}

/** `importRunId` of an assignment this plan is about to create. */
export const PLANNED_RUN = "planned"

/**
 * An assignment a run of this import made, by its recorded run
 * (`import_run_id`, migration 049). Never inferred from the reason text,
 * which a person can type.
 */
export function isImportedAssignment(assignment: AssignmentSnapshot): boolean {
  return assignment.importRunId !== null
}

/** What an assignment charges for its own term, for a report line. */
function assignmentPriceMinor(assignment: AssignmentSnapshot): number | null {
  return assignment.term === "annually"
    ? (assignment.overrideAnnuallyMinor ?? assignment.catalogAnnuallyMinor)
    : (assignment.overrideBiAnnuallyMinor ?? assignment.catalogBiAnnuallyMinor)
}

function describeAssignment(assignment: AssignmentSnapshot): string {
  const price = assignmentPriceMinor(assignment)
  return `${assignment.planName}, ${TERM_LABEL[assignment.term]}, ${price === null ? "no price" : formatMinor(price)}`
}

/** The assignment that prices an outlet today: its own, else the franchise's. */
function effectiveAssignment(work: WorkingState, franchiseKey: string, outletId: string): AssignmentSnapshot | null {
  return work.assignmentAt(franchiseKey, "outlet", outletId) ?? work.assignmentAt(franchiseKey, "franchise", null)
}

/** What a plan charges for a term, in minor units, or null when it does not offer the term. */
function planPriceFor(plan: PlanSnapshot, term: BillingTerm): number | null {
  return term === "annually" ? plan.priceAnnuallyMinor : plan.priceBiAnnuallyMinor
}

export type LicenceResolution =
  | {
      kind: "plan"
      plan: PlanSnapshot
      /** Set when the licence has several plans and none is at the book's price: which was taken, and why. */
      closest: string | null
    }
  | { kind: "none"; code: ImportNoteCode; detail: string | null; message: string }

/** Lowest plan code first, then id, so a tie always breaks the same way. */
function byPlanCode(left: PlanSnapshot, right: PlanSnapshot): number {
  return left.code.localeCompare(right.code) || compareIds(left.id, right.id)
}

/**
 * The plan a book row's Licence Plan cell names, among the active plans.
 *
 * Plans match when their Licence equals the cell ignoring case, spaces and
 * punctuation ("2ND CENTRAL" is "2nd-Central"). One match is the plan,
 * whatever the book's price: the price only decides catalog or agreed. Of
 * several (two PLUS plans at different prices), only plans with a price for
 * the row's term count: the one at the book's price, else the one whose
 * price is closest to it; a tie goes to the lowest plan code. The book's
 * price is final either way, so the chosen plan carries it as the agreed
 * price when it differs.
 *
 * No plan: a blank cell, a licence no active plan has, or a licence with
 * several plans none of which prices the row's term. One plan without the
 * term's price is the caller's to refuse, as before.
 */
export function resolveLicencePlan(
  licence: string | null,
  term: BillingTerm,
  priceMinor: number,
  plans: Iterable<PlanSnapshot>
): LicenceResolution {
  if (!licence) {
    return {
      kind: "none",
      code: "blank_licence",
      detail: null,
      message: "Licence Plan is blank, so no plan was assigned.",
    }
  }
  const key = normalizeLicence(licence)
  const matching = [...plans].filter((plan) => key !== "" && normalizeLicence(plan.licensePlan) === key).sort(byPlanCode)
  const label = licence.toUpperCase()
  if (matching.length === 0) {
    return {
      kind: "none",
      code: "unknown_licence",
      detail: label,
      message: `Licence Plan "${licence}" has no plan in SIMS, so no plan was assigned. Add a plan with this licence in the Plan Catalog, then import again.`,
    }
  }
  if (matching.length === 1) {
    return { kind: "plan", plan: matching[0], closest: null }
  }
  const priced = matching
    .map((plan) => ({ plan, price: planPriceFor(plan, term) }))
    .filter((entry): entry is { plan: PlanSnapshot; price: number } => entry.price !== null)
  if (priced.length === 0) {
    return {
      kind: "none",
      code: "no_term_price",
      detail: label,
      message: `None of the ${matching.length} ${label} plans has a ${TERM_LABEL[term]} price, so no plan was assigned.`,
    }
  }
  const exact = priced.find((entry) => entry.price === priceMinor)
  if (exact) {
    return { kind: "plan", plan: exact.plan, closest: null }
  }
  // `priced` is in plan-code order, and only a strictly closer price
  // replaces the best so far, so a tie keeps the lowest plan code.
  let best = priced[0]
  for (const entry of priced) {
    if (Math.abs(entry.price - priceMinor) < Math.abs(best.price - priceMinor)) best = entry
  }
  const others = priced
    .filter((entry) => entry !== best)
    .map((entry) => `${entry.plan.name} ${formatMinor(entry.price)}`)
    .join(", ")
  return {
    kind: "plan",
    plan: best.plan,
    closest: `No ${label} plan is at the book's ${formatMinor(priceMinor)} for ${TERM_LABEL[term]}; ${best.plan.name} (${formatMinor(best.price)}) is the closest${others ? ` (others: ${others})` : ""}, so it was used with ${formatMinor(priceMinor)} as the agreed price.`,
  }
}

/** The plan, term and agreed price the book asks for, or null with the reason as a warning. */
function desiredPrice(row: ResolvedRow, work: WorkingState, options: BookImportOptions, collector: Collector): DesiredPrice | null {
  const rowNumbers = [row.rowNumber]
  if (row.priceMinor === null) {
    // The licence is checked on its own, so a row with neither a licence
    // nor a price is listed under both.
    const licence = resolveLicencePlan(row.licence, row.term ?? "annually", 0, work.plans.values())
    if (licence.kind === "none" && (licence.code === "blank_licence" || licence.code === "unknown_licence")) {
      warn(collector, rowNumbers, licence.message)
      note(collector, rowNumbers, licence.code, licence.detail)
    }
    warn(collector, rowNumbers, "No price in the book, so no plan was assigned.")
    note(collector, rowNumbers, "no_price")
    return null
  }
  if (!row.term) {
    return null
  }

  const resolved = resolveLicencePlan(row.licence, row.term, row.priceMinor, work.plans.values())
  if (resolved.kind === "none") {
    warn(collector, rowNumbers, resolved.message)
    note(collector, rowNumbers, resolved.code, resolved.detail)
    return null
  }
  const plan = resolved.plan
  if (resolved.closest) {
    warn(collector, rowNumbers, resolved.closest)
  }

  const catalogMinor = planPriceFor(plan, row.term)
  if (catalogMinor === null) {
    warn(collector, rowNumbers, `${plan.name} has no ${TERM_LABEL[row.term]} price, so no plan was assigned.`)
    note(collector, rowNumbers, "no_term_price", plan.name)
    return null
  }
  const override = row.priceMinor === catalogMinor ? null : row.priceMinor
  return {
    planId: plan.id,
    planName: plan.name,
    term: row.term,
    catalogMinor,
    priceMinor: row.priceMinor,
    overrideAnnuallyMinor: row.term === "annually" ? override : null,
    overrideBiAnnuallyMinor: row.term === "bi_annually" ? override : null,
    needsApproval: requiresOverrideApproval(catalogMinor, override, options.thresholdPercent),
  }
}

function describePrice(price: DesiredPrice, scopeLabel: string): string {
  const agreed =
    price.priceMinor === price.catalogMinor
      ? `${formatMinor(price.priceMinor)} (catalog)`
      : `agreed ${formatMinor(price.priceMinor)} (catalog ${formatMinor(price.catalogMinor)})`
  return `${price.planName} for ${scopeLabel}, ${TERM_LABEL[price.term]}, ${agreed}`
}

function variancePercent(catalogMinor: number, priceMinor: number): number {
  return Math.round(((priceMinor - catalogMinor) / catalogMinor) * 1000) / 10
}

/**
 * Record a price over the variance threshold that committing approves. The
 * book's price is final, so nothing the import sets is left pending; a book
 * with any of these needs the approve-override key to commit.
 */
function recordApproval(
  franchiseKey: string,
  outletId: string | null,
  price: DesiredPrice,
  rowNumbers: number[],
  work: WorkingState,
  collector: Collector
): void {
  collector.approvals.push({
    franchiseId: franchiseKey,
    outletId,
    outletName: outletId === null ? null : (work.subscription(franchiseKey, outletId)?.outletName ?? null),
    planName: price.planName,
    term: price.term,
    catalogMinor: price.catalogMinor,
    agreedMinor: price.priceMinor,
    variancePercent: variancePercent(price.catalogMinor, price.priceMinor),
    rows: rowNumbers,
  })
}

/**
 * Whether an assignment that already carries the book's price still will not
 * price an outlet as it stands: rejected, pending, or over the variance
 * threshold now (the catalog or the threshold moved) without an approval.
 */
function awaitsDecision(assignment: AssignmentSnapshot, price: DesiredPrice): boolean {
  return (
    assignment.approvalStatus === "pending" ||
    assignment.approvalStatus === "rejected" ||
    (price.needsApproval && assignment.approvalStatus !== "approved")
  )
}

function scopeName(assignment: AssignmentSnapshot): string {
  return assignment.scope === "franchise" ? "the whole franchise" : "this outlet"
}

/**
 * An assignment that already carries the book's price. Nothing to write
 * unless it awaits a decision:
 *
 * - The import's own (by `import_run_id`), pending or now over the threshold:
 *   approved at its own scope on commit, the committer as approver. Over the
 *   threshold, that needs the approve-override key (`approvals`).
 * - Rejected, whoever made it: a person's decision; kept and reported.
 * - A person's own, pending or now over the threshold: theirs to decide;
 *   kept and reported.
 */
function settleMatching(
  franchiseKey: string,
  assignment: AssignmentSnapshot,
  price: DesiredPrice,
  rowNumbers: number[],
  work: WorkingState,
  collector: Collector
): void {
  if (!awaitsDecision(assignment, price)) return
  const where = scopeName(assignment)
  if (assignment.approvalStatus === "rejected") {
    warn(
      collector,
      rowNumbers,
      `The agreed price ${formatMinor(price.priceMinor)} for ${where} was rejected in SIMS, so it was kept and not submitted again. Assign the plan by hand if the book is right.`
    )
    note(collector, rowNumbers, "sims_kept", KEPT.rejected)
    return
  }
  if (!isImportedAssignment(assignment)) {
    warn(
      collector,
      rowNumbers,
      `The agreed price ${formatMinor(price.priceMinor)} for ${where} was set in SIMS and needs approval; approve it in Actions Required.`
    )
    note(collector, rowNumbers, "sims_kept", KEPT.pending)
    return
  }
  const fromStatus = assignment.approvalStatus === "pending" ? "pending" : "not_required"
  const needsKey = price.needsApproval
  if (needsKey) {
    recordApproval(franchiseKey, assignment.scope === "franchise" ? null : assignment.outletId, price, rowNumbers, work, collector)
  }
  collector.ops.push({
    kind: "approve_assignment",
    assignmentId: assignment.id,
    fromStatus,
    needsKey,
    rows: rowNumbers,
    effect: "update",
    summary: `Approve the agreed price ${formatMinor(price.priceMinor)} for ${where}${fromStatus === "not_required" ? ", now over the variance threshold" : ""}.`,
  })
  work.setApproved(assignment.id)
}

/**
 * Plan the assignment at a scope, given what prices the outlet or franchise
 * there today (`current`: absent, carrying the book's price, or the import's
 * own at another price, which is superseded).
 */
function planAssignment(
  franchiseKey: string,
  scope: AssignmentScope,
  outletId: string | null,
  price: DesiredPrice,
  current: AssignmentSnapshot | null,
  rowNumbers: number[],
  work: WorkingState,
  options: BookImportOptions,
  collector: Collector
): void {
  const scopeLabel = scope === "franchise" ? "the whole franchise" : "this outlet"
  const targetOutlet = scope === "franchise" ? null : outletId

  if (current && matchesPrice(current, price)) {
    settleMatching(franchiseKey, current, price, rowNumbers, work, collector)
    return
  }

  const approve = price.needsApproval
  if (approve) recordApproval(franchiseKey, targetOutlet, price, rowNumbers, work, collector)
  const suffix = approve ? " Over the variance threshold: approved on commit." : ""
  const replaced = current ? ` Replaces the earlier imported ${describeAssignment(current)}.` : ""
  const op: PlannedOp = {
    kind: "create_assignment",
    scope,
    outletId: targetOutlet,
    planId: price.planId,
    term: price.term,
    overrideAnnuallyMinor: price.overrideAnnuallyMinor,
    overrideBiAnnuallyMinor: price.overrideBiAnnuallyMinor,
    // A label for people; the import tells its own assignments by
    // `import_run_id`, which the executor sets.
    overrideReason: `${IMPORT_REASON_PREFIX} ${options.importDate}`,
    needsApproval: price.needsApproval,
    approve,
    rows: rowNumbers,
    effect: current ? "update" : "create",
    summary: `Assign ${describePrice(price, scopeLabel)}.${replaced}${suffix}`,
  }
  collector.ops.push(op)
  const plan = work.plans.get(price.planId)
  work.replaceAssignment({
    id: work.nextId("assignment"),
    planId: price.planId,
    scope,
    franchiseId: franchiseKey,
    outletId: targetOutlet,
    term: price.term,
    overrideAnnuallyMinor: price.overrideAnnuallyMinor,
    overrideBiAnnuallyMinor: price.overrideBiAnnuallyMinor,
    approvalStatus: approve ? "approved" : "not_required",
    overrideReason: op.overrideReason,
    importRunId: PLANNED_RUN,
    planName: price.planName,
    catalogAnnuallyMinor: plan?.priceAnnuallyMinor ?? null,
    catalogBiAnnuallyMinor: plan?.priceBiAnnuallyMinor ?? null,
  })
}

/**
 * Prices for the franchise's billable rows.
 *
 * Precedence is the invoice's (`resolvePlanForOutlet`): an outlet's own
 * assignment beats the franchise's. A row whose outlet is priced today by an
 * assignment a person made, at a different price, is a conflict: SIMS is
 * kept and the row says so. Only an assignment the import made (by
 * `import_run_id`) is replaced, ended or approved. Franchise scope needs
 * every row to agree, no conflicts and no blocked rows, and every billable
 * SIMS outlet of the franchise to be in the book, so a franchise price never
 * reaches an outlet nobody looked at. For the same reason a franchise price
 * is never approved while it also prices outlets outside this book's
 * agreement: the outlet gets its own price instead, and the franchise one is
 * reported.
 */
function planPricing(
  franchiseKey: string,
  billable: readonly ResolvedRow[],
  blockedRows: number,
  work: WorkingState,
  options: BookImportOptions,
  collector: Collector
): void {
  if (billable.length === 0) return

  const desired = new Map<number, DesiredPrice | null>()
  const conflicted = new Set<number>()
  for (const row of billable) {
    const price = desiredPrice(row, work, options, collector)
    desired.set(row.rowNumber, price)
    const current = price ? effectiveAssignment(work, franchiseKey, row.oid) : null
    if (price && current && !matchesPrice(current, price) && !isImportedAssignment(current)) {
      conflicted.add(row.rowNumber)
      collector.priceConflicts.add(row.rowNumber)
      note(collector, [row.rowNumber], "sims_kept", KEPT.price)
      const where = current.scope === "franchise" ? "the franchise's" : "this outlet's"
      const kept = assignmentPriceMinor(current)
      warn(
        collector,
        [row.rowNumber],
        `SIMS price ${kept === null ? "(none)" : formatMinor(kept)} kept (${where} ${describeAssignment(current)}, set in SIMS); the book says ${formatMinor(price.priceMinor)} (${price.planName}, ${TERM_LABEL[price.term]}). Change it in the Plan Catalog if the book is right.`
      )
    }
  }

  // The book's price is final: every off-catalog price the import sets is
  // listed for information, with its variance.
  for (const row of billable) {
    const price = desired.get(row.rowNumber)
    if (!price || conflicted.has(row.rowNumber) || price.priceMinor === price.catalogMinor) continue
    // Left as SIMS has it, and reported as such: rejected, or a person's own awaiting a decision.
    const current = effectiveAssignment(work, franchiseKey, row.oid)
    if (
      current &&
      matchesPrice(current, price) &&
      (current.approvalStatus === "rejected" || (!isImportedAssignment(current) && awaitsDecision(current, price)))
    ) {
      continue
    }
    addNote(collector.notes, row.rowNumber, {
      code: "agreed_price",
      detail: null,
      price: {
        planName: price.planName,
        catalogMinor: price.catalogMinor,
        bookMinor: price.priceMinor,
        variancePercent: variancePercent(price.catalogMinor, price.priceMinor),
        overThreshold: price.needsApproval,
      },
    })
  }

  const prices = billable.map((row) => desired.get(row.rowNumber) ?? null)
  const first = prices[0]
  const inBook = new Set(billable.map((row) => row.oid))
  const notInBook = work
    .outletsOf(franchiseKey)
    .filter((outlet) => outlet.isActive && outlet.billedBy === "slurp" && !inBook.has(outlet.outletId))
  const franchiseCurrent = work.assignmentAt(franchiseKey, "franchise", null)
  const franchiseScope =
    blockedRows === 0 &&
    conflicted.size === 0 &&
    notInBook.length === 0 &&
    first !== null &&
    prices.every((price) => price !== null && priceKey(price) === priceKey(first)) &&
    (!franchiseCurrent || isImportedAssignment(franchiseCurrent) || matchesPrice(franchiseCurrent, first))

  if (franchiseScope && first) {
    // Outlets whose own assignment decides their invoice whatever the
    // franchise price does: one rejected in SIMS (the import's or a
    // person's), or a person's own. Only the other rows can rely on the
    // franchise price, so only they are planned against it; with none, no
    // franchise price is written or approved at all (and none is counted or
    // put before the approve-key check).
    const keepOwn = new Set(
      billable
        .filter((row) => {
          const own = work.assignmentAt(franchiseKey, "outlet", row.oid)
          return Boolean(own && (own.approvalStatus === "rejected" || !isImportedAssignment(own)))
        })
        .map((row) => row.rowNumber)
    )
    const relying = billable.filter((row) => !keepOwn.has(row.rowNumber)).map((row) => row.rowNumber)
    const opsBefore = collector.ops.length
    const approvalsBefore = collector.approvals.length
    if (relying.length > 0) {
      planAssignment(franchiseKey, "franchise", null, first, franchiseCurrent, relying, work, options, collector)
    }
    const franchiseOps = collector.ops.slice(opsBefore)
    const franchiseApprovals = collector.approvals.slice(approvalsBefore)

    // What an outlet falls back to if its own assignment ends: the franchise
    // assignment as it stands after this commit's writes and approvals. Only
    // one that invoices at the book's price may replace an outlet's price.
    const replacement = work.assignmentAt(franchiseKey, "franchise", null)
    const replacementInvoices = replacement !== null && matchesPrice(replacement, first) && !awaitsDecision(replacement, first)
    const replacementState = !replacement
      ? "missing"
      : replacement.approvalStatus === "rejected"
        ? "rejected in SIMS"
        : "waiting for approval in SIMS"

    // An outlet's own assignment beats the franchise one at invoicing, so
    // each is looked at here.
    // - The import's own is ended when the franchise price can replace it;
    //   when it cannot, one at the book's price is kept, and one at another
    //   price is replaced at the outlet, so the outlet still invoices.
    // - A person's own carries the same price (a different one is a conflict
    //   and rules out franchise scope); awaiting a decision, it is kept and
    //   reported.
    // - A rejected one, the import's or a person's, is a person's decision:
    //   kept and reported, at whatever price.
    // Rows whose own assignment still prices them are not claimed by the
    // franchise price.
    const ownPriced = new Set<number>()
    // Rows whose kept own price is not the book's: no agreed-price line for them.
    const offBook = new Set<number>()
    for (const row of billable) {
      const own = work.assignmentAt(franchiseKey, "outlet", row.oid)
      if (!own) continue
      const rowList = [row.rowNumber]
      if (own.approvalStatus === "rejected") {
        if (matchesPrice(own, first)) {
          settleMatching(franchiseKey, own, first, rowList, work, collector)
        } else {
          warn(
            collector,
            rowList,
            `This outlet's own price (${describeAssignment(own)}) was rejected in SIMS and still decides its invoice, so the book's ${formatMinor(first.priceMinor)} does not apply to it. Assign the plan by hand if the book is right.`
          )
          note(collector, rowList, "sims_kept", KEPT.rejected)
          offBook.add(row.rowNumber)
        }
        ownPriced.add(row.rowNumber)
        continue
      }
      if (!isImportedAssignment(own)) {
        if (matchesPrice(own, first)) settleMatching(franchiseKey, own, first, rowList, work, collector)
        ownPriced.add(row.rowNumber)
        continue
      }
      if (replacementInvoices) {
        collector.ops.push({
          kind: "deactivate_assignment",
          assignmentId: own.id,
          ...(replacement && !replacement.id.startsWith(NEW_ID_PREFIX)
            ? { fallback: { assignmentId: replacement.id, approvalStatus: replacement.approvalStatus } }
            : {}),
          rows: rowList,
          effect: "update",
          summary: `End this outlet's earlier imported price (${describeAssignment(own)}), so the franchise price applies.`,
        })
        work.removeAssignment(own.id)
        continue
      }
      ownPriced.add(row.rowNumber)
      if (matchesPrice(own, first)) {
        warn(
          collector,
          rowList,
          `The franchise price is ${replacementState}, so this outlet's own price (${describeAssignment(own)}) was kept.`
        )
        note(collector, rowList, "sims_kept", KEPT.franchisePending)
        settleMatching(franchiseKey, own, first, rowList, work, collector)
      } else {
        warn(collector, rowList, `The franchise price is ${replacementState}, so this outlet gets the book's price on its own.`)
        note(collector, rowList, "sims_kept", KEPT.franchisePending)
        planAssignment(franchiseKey, "outlet", row.oid, first, own, rowList, work, options, collector)
      }
    }
    unclaimRows(franchiseOps, ownPriced, offBook, collector)
    dropUnclaimed(franchiseOps, franchiseApprovals, collector)
    return
  }

  for (const row of billable) {
    const price = desired.get(row.rowNumber)
    if (!price || conflicted.has(row.rowNumber)) continue
    const rowNumbers = [row.rowNumber]
    const own = work.assignmentAt(franchiseKey, "outlet", row.oid)
    if (own) {
      // Not a conflict, so it carries the book's price or is the import's own.
      planAssignment(franchiseKey, "outlet", row.oid, price, own, rowNumbers, work, options, collector)
      continue
    }
    const franchiseWide = work.assignmentAt(franchiseKey, "franchise", null)
    if (franchiseWide && matchesPrice(franchiseWide, price)) {
      if (
        isImportedAssignment(franchiseWide) &&
        franchiseWide.approvalStatus !== "rejected" &&
        awaitsDecision(franchiseWide, price)
      ) {
        const others = outletsOutsideAgreement(franchiseKey, franchiseWide, billable, desired, work)
        if (others.length > 0) {
          warn(
            collector,
            rowNumbers,
            `The franchise's imported price ${formatMinor(price.priceMinor)} awaits approval and also prices ${others.length === 1 ? "outlet" : "outlets"} ${others.join(", ")}, which this book does not price at it, so it was not approved; this outlet gets its own price.`
          )
          note(collector, rowNumbers, "sims_kept", KEPT.franchisePending)
          planAssignment(franchiseKey, "outlet", row.oid, price, null, rowNumbers, work, options, collector)
          continue
        }
      }
      settleMatching(franchiseKey, franchiseWide, price, rowNumbers, work, collector)
      continue
    }
    planAssignment(franchiseKey, "outlet", row.oid, price, null, rowNumbers, work, options, collector)
  }
}

/**
 * A franchise price no row resolves to is not written, approved or
 * counted: an operation and its approval exist only with the rows that rely
 * on them. Planning only the relying rows against it makes this the rare
 * case (every relying outlet ended up keeping a price of its own); it is
 * still removed here so the review and approval trail never holds a write
 * attributed to no row.
 */
function dropUnclaimed(franchiseOps: readonly PlannedOp[], franchiseApprovals: readonly ApprovalItem[], collector: Collector): void {
  if (franchiseOps.length === 0 || franchiseOps.some((op) => op.rows.length > 0)) return
  const ops = new Set(franchiseOps)
  const approvals = new Set(franchiseApprovals)
  collector.ops = collector.ops.filter((op) => !ops.has(op))
  collector.approvals = collector.approvals.filter((approval) => !approvals.has(approval))
}

/**
 * Take rows whose outlet keeps its own price off the franchise price's
 * operations and approval list, and drop the agreed-price note of rows whose
 * kept price is not the book's: the franchise change does not apply to them,
 * so the report must not say it does.
 */
function unclaimRows(
  franchiseOps: readonly PlannedOp[],
  ownPriced: ReadonlySet<number>,
  offBook: ReadonlySet<number>,
  collector: Collector
): void {
  for (const op of franchiseOps) {
    op.rows = op.rows.filter((row) => !ownPriced.has(row))
  }
  for (const approval of collector.approvals) {
    if (approval.outletId === null) approval.rows = approval.rows.filter((row) => !ownPriced.has(row))
  }
  for (const row of offBook) {
    const kept = collector.notes.get(row)
    if (kept) collector.notes.set(row, kept.filter((entry) => entry.code !== "agreed_price"))
  }
}

/**
 * Billable outlets the franchise-wide assignment prices (no own assignment)
 * whose book row does not carry its price: approving it would approve a
 * price for them nobody agreed in this book.
 */
function outletsOutsideAgreement(
  franchiseKey: string,
  franchiseWide: AssignmentSnapshot,
  billable: readonly ResolvedRow[],
  desired: ReadonlyMap<number, DesiredPrice | null>,
  work: WorkingState
): string[] {
  const agreed = new Set(
    billable
      .filter((row) => {
        const price = desired.get(row.rowNumber)
        return Boolean(price && matchesPrice(franchiseWide, price))
      })
      .map((row) => row.oid)
  )
  return work
    .outletsOf(franchiseKey)
    .filter(
      (outlet) =>
        outlet.isActive &&
        outlet.billedBy === "slurp" &&
        !agreed.has(outlet.outletId) &&
        !work.assignmentAt(franchiseKey, "outlet", outlet.outletId)
    )
    .map((outlet) => outlet.outletId)
}

// --- Grouped invoicing -------------------------------------------------------

/** The licence the book uses for a franchise's additional Central, as compared. */
export const SECOND_CENTRAL_LICENCE = normalizeLicence("2ND CENTRAL")

/**
 * A franchise whose book rows bill a 2nd Central (a licence that normalises
 * to "2ndcentral" on an outlet that is on, Slurp-billed and not on hold) gets
 * grouped invoicing switched on, so the 2nd Central is a line on the main
 * licence's proforma. The import never switches grouping off. A franchise a
 * person last switched off (the latest `group_invoice_changed` audit event)
 * keeps that choice, reported for information. Once on, a re-import changes
 * nothing.
 */
function planGrouping(franchiseKey: string, billable: readonly ResolvedRow[], work: WorkingState, collector: Collector): void {
  const seconds = billable.filter((row) => {
    if (!row.licence || normalizeLicence(row.licence) !== SECOND_CENTRAL_LICENCE) return false
    const subscription = work.subscription(franchiseKey, row.oid)
    return Boolean(subscription && !subscription.billingHold)
  })
  if (seconds.length === 0) return
  const rowNumbers = seconds.map((row) => row.rowNumber)
  const current = work.groupInvoiceOf(franchiseKey)
  if (current.enabled) return
  if (current.switchedOffByStaff) {
    warn(
      collector,
      rowNumbers,
      "This franchise has a 2nd Central, but staff switched grouped invoicing off in SIMS, so it was left off: the 2nd Central gets its own proforma. Switch Grouped invoice on under Billing switches if it should share the main licence's."
    )
    note(collector, rowNumbers, "sims_kept", KEPT.grouping)
    return
  }
  collector.ops.push({
    kind: "enable_group_invoice",
    outletIds: seconds.map((row) => row.oid),
    rows: rowNumbers,
    effect: "update",
    summary: "Grouped invoicing switched on: the franchise has a 2nd Central, billed on the main licence's proforma.",
  })
  work.enableGroupInvoice(franchiseKey)
}

// --- PIC and CC contacts ----------------------------------------------------

type ContactTarget = {
  outletId: string | null
  rows: number[]
  pic: BookPerson | null
  ccs: BookPerson[]
}

function peopleOf(row: ResolvedRow): { pic: BookPerson | null; ccs: BookPerson[] } {
  const pic = row.people.find((person) => person.slot === 1) ?? null
  const ccs: BookPerson[] = []
  for (const person of row.people) {
    if (person.slot === 1 || !person.email) continue
    if (person.email === pic?.email || ccs.some((cc) => cc.email === person.email)) continue
    ccs.push(person)
  }
  return { pic, ccs }
}

function peopleKey(people: { pic: BookPerson | null; ccs: BookPerson[] }): string {
  return `${people.pic?.email ?? ""}|${people.ccs
    .map((cc) => cc.email)
    .sort()
    .join(",")}`
}

function planContacts(
  franchiseKey: string,
  billable: readonly ResolvedRow[],
  blockedRows: number,
  work: WorkingState,
  collector: Collector
): void {
  if (billable.length === 0) return

  const people = billable.map(peopleOf)
  for (const [index, entry] of people.entries()) {
    if (!entry.pic) {
      warn(collector, [billable[index].rowNumber], "No renewal PIC: PIC 1 has no usable email.")
      note(collector, [billable[index].rowNumber], "no_pic_email")
    }
  }

  const inBook = new Set(billable.map((row) => row.oid))
  const notInBook = work
    .outletsOf(franchiseKey)
    .some((outlet) => outlet.isActive && outlet.billedBy === "slurp" && !inBook.has(outlet.outletId))
  const firstKey = peopleKey(people[0])
  const franchiseScope = blockedRows === 0 && !notInBook && people.every((entry) => peopleKey(entry) === firstKey)
  const targets: ContactTarget[] = franchiseScope
    ? [{ outletId: null, rows: billable.map((row) => row.rowNumber), ...people[0] }]
    : billable.map((row, index) => ({ outletId: row.oid, rows: [row.rowNumber], ...people[index] }))

  for (const target of targets) {
    if (target.pic) planPerson(franchiseKey, target, target.pic, "pic", work, collector)
    for (const cc of target.ccs) planPerson(franchiseKey, target, cc, "cc", work, collector)
  }
}

/**
 * The channels a contact can be reached on: email when its address is usable,
 * WhatsApp when its primary phone is a Malaysian or Singapore mobile. The
 * same rule as designating a PIC (`defaultChannelsToEnable`): WhatsApp on a
 * landline cannot be delivered, so a landline is left for a person to decide.
 */
function channelsFor(email: string, phones: readonly string[]): ChannelSetting[] {
  const channels: ChannelSetting[] = []
  if (isUsableEmail(email)) channels.push({ channel: "email", isEnabled: true })
  if (phones.length > 0 && isMobileNumber(toE164(phones[0]))) channels.push({ channel: "whatsapp", isEnabled: true })
  return channels
}

function planPerson(
  franchiseKey: string,
  target: ContactTarget,
  person: BookPerson,
  role: "pic" | "cc",
  work: WorkingState,
  collector: Collector
): void {
  const email = person.email
  if (!email) return
  const scopeLabel = target.outletId === null ? "the franchise" : "this outlet"
  const roleLabel = role === "pic" ? "renewal PIC" : "CC"

  // 1. Who: an existing contact with this email, or a new one.
  const matches = work.contactsByEmail(email)
  const existing = matches[0] ?? null
  if (matches.length > 1) {
    warn(collector, target.rows, `${matches.length} contacts share ${email}; the oldest (${existing?.name}) was used.`)
  }

  // 2. Where: the mapping to designate, checked before anything is created.
  const decision = decidePicMapping(existing?.mappings ?? [], { franchiseId: franchiseKey, outletId: target.outletId })
  if (decision.kind === "refuse") {
    warn(collector, target.rows, `${email}: ${decision.message}`)
    return
  }
  if (decision.kind === "reuse" && decision.scope === "franchise" && target.outletId !== null) {
    // Designating that mapping would make them PIC or CC for every outlet.
    warn(
      collector,
      target.rows,
      `${existing?.name ?? email} is mapped to the whole franchise in Contacts, so the import did not make them ${roleLabel} for this outlet alone. Designate them by hand.`
    )
    return
  }
  if (role === "pic") {
    // Never replace a PIC someone designated: for this slot, or, for an
    // outlet, for the whole franchise (an outlet PIC would shadow theirs).
    const holder = work.picHolder(franchiseKey, target.outletId)
    if (holder && holder.contactId !== existing?.id) {
      warn(
        collector,
        target.rows,
        `${holder.contactName} is already the renewal PIC for ${scopeLabel}, so ${email} was not made PIC. Change it by hand if the book is right.`
      )
      note(collector, target.rows, "sims_kept", KEPT.pic)
      return
    }
    const franchiseHolder = target.outletId === null ? null : work.picHolder(franchiseKey, null)
    if (franchiseHolder && franchiseHolder.contactId !== existing?.id) {
      warn(
        collector,
        target.rows,
        `${franchiseHolder.contactName} is the renewal PIC for the whole franchise; the book names ${email} for this outlet. ${franchiseHolder.contactName} was kept; change it by hand if the book is right.`
      )
      note(collector, target.rows, "sims_kept", KEPT.pic)
      return
    }
  }

  // 3. The contact itself.
  let contact = existing
  if (!contact) {
    const phones: string[] = []
    for (const mobile of person.mobiles) {
      const owner = work.phoneOwner(mobile, null)
      if (owner) {
        warn(collector, target.rows, `${mobile} already belongs to ${owner.name} in Contacts, so it was not added to ${email}.`)
      } else {
        phones.push(mobile)
      }
    }
    const created: ContactSnapshot = {
      id: work.nextId("contact"),
      name: person.name ?? email,
      email,
      phones,
      channels: channelsFor(email, phones),
      mappings: [],
    }
    collector.ops.push({
      kind: "create_contact",
      contactId: created.id,
      name: created.name,
      email,
      phones,
      channels: created.channels,
      rows: target.rows,
      effect: "create",
      summary: `Add ${created.name} <${email}>${phones.length ? `, ${phones.join(", ")}` : ""} to Contacts.`,
    })
    work.addContact(created)
    contact = created
  } else {
    if (contact.phones.length === 0) {
      const phones = person.mobiles.filter((mobile) => !work.phoneOwner(mobile, contact!.id))
      if (phones.length > 0) {
        collector.ops.push({
          kind: "add_contact_phones",
          contactId: contact.id,
          phones,
          rows: target.rows,
          effect: "update",
          summary: `Add ${phones.join(", ")} to ${contact.name}.`,
        })
        contact.phones.push(...phones)
      }
    }
    if (contact.channels.length === 0) {
      const channels = channelsFor(contact.email, contact.phones)
      if (channels.length > 0) {
        collector.ops.push({
          kind: "set_contact_channels",
          contactId: contact.id,
          channels,
          rows: target.rows,
          effect: "update",
          summary: `Reach ${contact.name} by ${channels.map((entry) => (entry.channel === "email" ? "email" : "WhatsApp")).join(" and ")}.`,
        })
        contact.channels.push(...channels)
      }
    }
  }

  // 4. The mapping.
  let mapping: ContactMapping | null =
    decision.kind === "reuse" ? (contact.mappings.find((entry) => entry.id === decision.mappingId) ?? null) : null
  let mappingIsNew = false
  if (!mapping) {
    mapping = { id: work.nextId("mapping"), franchiseId: franchiseKey, outletId: target.outletId, isRenewalPic: false, isRenewalCc: false }
    collector.ops.push({
      kind: "add_mapping",
      mappingId: mapping.id,
      contactId: contact.id,
      outletId: target.outletId,
      rows: target.rows,
      effect: "create",
      summary: `Map ${contact.name} to ${scopeLabel}.`,
    })
    contact.mappings.push(mapping)
    mappingIsNew = true
  }

  // 5. The designation.
  const mappingScope = mapping.outletId === null ? "the franchise" : "this outlet"
  if (role === "pic") {
    if (mapping.isRenewalPic) return
    collector.ops.push({
      kind: "designate",
      mappingId: mapping.id,
      isRenewalPic: true,
      isRenewalCc: Boolean(mapping.isRenewalCc),
      rows: target.rows,
      effect: mappingIsNew ? "create" : "update",
      summary: `Make ${contact.name} the renewal PIC for ${mappingScope}.`,
    })
    mapping.isRenewalPic = true
    work.setPicHolder({
      mappingId: mapping.id,
      contactId: contact.id,
      contactName: contact.name,
      franchiseId: franchiseKey,
      outletId: mapping.outletId,
    })
    return
  }
  if (mapping.isRenewalPic || mapping.isRenewalCc) return
  collector.ops.push({
    kind: "designate",
    mappingId: mapping.id,
    isRenewalPic: false,
    isRenewalCc: true,
    rows: target.rows,
    effect: mappingIsNew ? "create" : "update",
    summary: `Copy ${contact.name} (CC) on renewals for ${mappingScope}.`,
  })
  mapping.isRenewalCc = true
}

// --- Billing profile --------------------------------------------------------

const PROFILE_FIELDS: Array<[keyof ProfileFields, string]> = [
  ["legalName", "company name"],
  ["registrationNo", "registration no"],
  ["oldRegistrationNo", "old registration no"],
  ["tin", "TIN"],
  ["sstNo", "SST no"],
  ["street", "billing address"],
]

/** Every stored field, in write order. `regNoType` travels with `registrationNo`; postcode and state with the address. */
const ALL_PROFILE_FIELDS: Array<keyof ProfileFields> = [
  "legalName",
  "registrationNo",
  "regNoType",
  "oldRegistrationNo",
  "tin",
  "sstNo",
  "street",
  "postcode",
  "state",
]

function normalizedField(value: string | null): string {
  return (value ?? "").replace(/\s+/g, " ").trim().toUpperCase()
}

function isBlank(value: string | null | undefined): boolean {
  return !value || !value.trim()
}

/**
 * The franchise's billing profile.
 *
 * - None yet: created from the book (`source = 'renewal_book'`).
 * - The book's own, unconfirmed (`renewal_book`, `auto`): fields the book
 *   fills are kept current. A blank in the book never clears a stored value.
 * - Anything a person or Bukku set (manual, confirmed, or from Bukku): only
 *   its empty fields are filled; every field where the book differs is
 *   reported and kept.
 */
function planProfile(franchiseKey: string, billable: readonly ResolvedRow[], work: WorkingState, collector: Collector): void {
  if (billable.length === 0) return
  const rowNumbers = billable.map((row) => row.rowNumber)

  const disagree = PROFILE_FIELDS.filter(([field]) => {
    const values = new Set(billable.map((row) => normalizedField(row.billing[field])).filter(Boolean))
    return values.size > 1
  }).map(([, label]) => label)
  if (disagree.length > 0) {
    warn(collector, rowNumbers, `This franchise's rows disagree on ${disagree.join(", ")}, so its billing profile was not changed.`)
    return
  }

  const pick = (field: keyof ProfileFields): string | null =>
    billable.map((row) => row.billing[field]).find((value) => !isBlank(value)) ?? null
  const desired: ProfileFields = {
    legalName: pick("legalName"),
    registrationNo: pick("registrationNo"),
    regNoType: pick("regNoType"),
    oldRegistrationNo: pick("oldRegistrationNo"),
    tin: pick("tin"),
    sstNo: pick("sstNo"),
    street: pick("street"),
    postcode: pick("postcode"),
    state: pick("state"),
  }

  const current = work.profile(franchiseKey)
  if (!current) {
    if (!desired.legalName) {
      warn(collector, rowNumbers, "Company Name is blank, so no billing profile was written.")
      return
    }
    const fields: Partial<ProfileFields> = {}
    for (const field of ALL_PROFILE_FIELDS) if (!isBlank(desired[field])) fields[field] = desired[field]
    collector.ops.push({
      kind: "write_profile",
      mode: "create",
      fields,
      rows: rowNumbers,
      effect: "create",
      summary: `Create the billing profile for ${desired.legalName}.`,
    })
    work.setProfile({ ...desired, city: null, franchiseId: franchiseKey, source: "renewal_book", matchStatus: "auto" })
    return
  }

  const ours = current.source === "renewal_book" && current.matchStatus === "auto"
  const fields: Partial<ProfileFields> = {}
  const changedLabels: string[] = []
  const differences: string[] = []
  for (const [field, label] of PROFILE_FIELDS) {
    const wanted = desired[field]
    if (isBlank(wanted) || normalizedField(current[field]) === normalizedField(wanted)) continue
    // A kept address that differs only in formatting, or in the town,
    // postcode and state the book appends while the profile holds them in
    // their own fields, is the same address: nothing to report.
    if (field === "street" && !ours && !isBlank(current.street) && sameBillingAddress(current, wanted)) continue
    if (isBlank(current[field]) || ours) {
      fields[field] = wanted
      changedLabels.push(label)
      if (field === "registrationNo") fields.regNoType = desired.regNoType
      if (field === "street") {
        fields.postcode = desired.postcode ?? current.postcode
        fields.state = desired.state ?? current.state
      }
    } else {
      differences.push(`${label} "${current[field]}" (the book says "${wanted}")`)
    }
  }
  if (differences.length > 0) {
    const who = current.source === "bukku" ? "linked to Bukku" : current.matchStatus === "manual" ? "entered by hand" : "confirmed by staff"
    warn(collector, rowNumbers, `The billing profile was ${who}, so SIMS was kept for ${differences.join("; ")}.`)
    note(collector, rowNumbers, "sims_kept", KEPT.profile)
  }
  if (changedLabels.length === 0) return

  collector.ops.push({
    kind: "write_profile",
    mode: ours ? "update" : "fill",
    fields,
    rows: rowNumbers,
    effect: "update",
    summary: ours
      ? `Update the billing profile (${changedLabels.join(", ")}).`
      : `Fill the billing profile's empty ${changedLabels.join(", ")}.`,
  })
  work.setProfile({ ...current, ...fields })
}

// ---------------------------------------------------------------------------
// The whole book
// ---------------------------------------------------------------------------

/** Plan every franchise in the book against one snapshot of SIMS. */
export function planBookImport(
  rows: readonly ParsedBookRow[],
  state: BookImportState,
  options: BookImportOptions
): BookImportPlan {
  const work = new WorkingState(state)
  const { groups, rejected, rejectedNotes } = resolveBookRows(rows, work)
  const franchises = groups.map((group) => planFranchise(group, work, options))
  return {
    groups,
    rejected,
    rejectedNotes,
    franchises,
    ...summarizeOutcomes(rows, rejected, franchises, new Map(), rejectedNotes),
    approvals: franchises.flatMap((franchise) => franchise.approvals),
  }
}

/**
 * Counts for a run that stopped before its final tally (interrupted or
 * failed): only what the saved row outcomes show. The write totals are not
 * kept per row, so they read zero.
 */
export function countSavedRows(rows: readonly RowOutcome[]): ImportCounts {
  const counts: ImportCounts = {
    rows: rows.length,
    create: 0,
    update: 0,
    unchanged: 0,
    error: 0,
    warning: 0,
    franchises: new Set(rows.map((row) => row.fid)).size,
    assignmentsCreated: 0,
    assignmentsNeedingApproval: 0,
    assignmentsApproved: 0,
    assignmentsEnded: 0,
    contactsCreated: 0,
    picsSet: 0,
    ccsSet: 0,
    profilesWritten: 0,
    subscriptionsUpdated: 0,
    expiryMismatches: 0,
    priceConflicts: 0,
    failedFranchises: 0,
  }
  for (const row of rows) {
    counts[row.status] += 1
    if (row.warnings.length > 0) counts.warning += 1
    if (row.expiryMismatch) counts.expiryMismatches += 1
  }
  return counts
}

/**
 * Each row's outcome, and the counts, from the franchise plans.
 *
 * `failed` marks franchises whose commit rolled back: their rows become
 * errors with the reason, whatever was planned for them.
 */
export function summarizeOutcomes(
  rows: readonly ParsedBookRow[],
  rejected: ReadonlyMap<number, string[]>,
  franchises: readonly FranchisePlan[],
  failed: ReadonlyMap<string, string> = new Map(),
  rejectedNotes: ReadonlyMap<number, ImportNote[]> = new Map()
): { rows: RowOutcome[]; counts: ImportCounts } {
  const byRow = new Map<number, { plan: FranchisePlan; ops: PlannedOp[] }>()
  for (const plan of franchises) {
    for (const op of plan.ops) {
      for (const row of op.rows) {
        const entry = byRow.get(row) ?? { plan, ops: [] }
        entry.ops.push(op)
        byRow.set(row, entry)
      }
    }
  }
  const planOf = new Map<number, FranchisePlan>()
  for (const plan of franchises) {
    for (const row of [...plan.warnings.keys(), ...plan.errors.keys(), ...plan.notes.keys()]) planOf.set(row, plan)
  }

  const counts: ImportCounts = {
    rows: rows.length,
    create: 0,
    update: 0,
    unchanged: 0,
    error: 0,
    warning: 0,
    franchises: franchises.length,
    assignmentsCreated: 0,
    assignmentsNeedingApproval: 0,
    assignmentsApproved: 0,
    assignmentsEnded: 0,
    contactsCreated: 0,
    picsSet: 0,
    ccsSet: 0,
    profilesWritten: 0,
    subscriptionsUpdated: 0,
    expiryMismatches: 0,
    priceConflicts: 0,
    failedFranchises: failed.size,
  }

  for (const plan of franchises) {
    if (failed.has(plan.franchiseKey)) continue
    counts.priceConflicts += plan.priceConflicts.size
    for (const op of plan.ops) {
      switch (op.kind) {
        case "create_assignment":
          counts.assignmentsCreated += 1
          if (op.needsApproval && !op.approve) counts.assignmentsNeedingApproval += 1
          if (op.approve) counts.assignmentsApproved += 1
          break
        case "approve_assignment":
          counts.assignmentsApproved += 1
          break
        case "deactivate_assignment":
          counts.assignmentsEnded += 1
          break
        case "create_contact":
          counts.contactsCreated += 1
          break
        case "designate":
          if (op.isRenewalPic) counts.picsSet += 1
          else counts.ccsSet += 1
          break
        case "write_profile":
          counts.profilesWritten += 1
          break
        case "update_subscription":
          counts.subscriptionsUpdated += 1
          break
        default:
          break
      }
    }
  }

  const outcomes: RowOutcome[] = rows.map((row) => {
    const plan = byRow.get(row.rowNumber)?.plan ?? planOf.get(row.rowNumber) ?? null
    const ops = byRow.get(row.rowNumber)?.ops ?? []
    const failure = plan ? failed.get(plan.franchiseKey) : undefined
    const errors = [...(rejected.get(row.rowNumber) ?? []), ...(plan?.errors.get(row.rowNumber) ?? [])]
    if (failure) errors.push(`Not saved: ${failure}`)
    const warnings = rejected.has(row.rowNumber) ? [...row.warnings] : [...(plan?.warnings.get(row.rowNumber) ?? row.warnings)]
    const expiryMismatch = Boolean(plan?.expiryMismatches.has(row.rowNumber))

    let status: RowStatus = "unchanged"
    if (errors.length > 0) status = "error"
    else if (ops.some((op) => op.effect === "create")) status = "create"
    else if (ops.length > 0) status = "update"

    counts[status] += 1
    if (warnings.length > 0) counts.warning += 1
    if (expiryMismatch && !failure) counts.expiryMismatches += 1

    const notes: ImportNote[] = [...(rejectedNotes.get(row.rowNumber) ?? []), ...(plan?.notes.get(row.rowNumber) ?? [])]
    if (failure) notes.push({ code: "row_error", detail: null })
    else for (const op of ops) notes.push(...changeNotes(op))
    // A rolled-back row is not counted as differing, so it is not listed either.
    if (expiryMismatch && !failure) notes.push({ code: "expiry_differs", detail: null })
    if (row.unknownStatus) notes.push({ code: "unknown_status", detail: row.unknownStatus.toUpperCase() })

    return {
      rowNumber: row.rowNumber,
      fid: row.fid,
      oid: row.oid,
      outletName: row.outletName,
      status,
      changes: failure ? [] : ops.map((op) => op.summary),
      warnings: warnings.filter(Boolean),
      errors,
      // The row flag agrees with the counter and the summary: a rolled-back row is not counted.
      expiryMismatch: expiryMismatch && !failure,
      notes: uniqueNotes(notes),
    }
  })

  return { rows: outcomes, counts }
}

// ---------------------------------------------------------------------------
// The report summary
// ---------------------------------------------------------------------------

/** The summary headings a planned operation files its rows under. */
function changeNotes(op: PlannedOp): ImportNote[] {
  switch (op.kind) {
    case "create_assignment":
    case "approve_assignment":
    case "deactivate_assignment":
      return [{ code: "change_price", detail: null }]
    case "create_contact":
    case "add_contact_phones":
    case "set_contact_channels":
    case "add_mapping":
    case "designate":
      return [{ code: "change_contact", detail: null }]
    case "write_profile":
      return [{ code: "change_profile", detail: null }]
    case "enable_group_invoice":
      return [{ code: "change_grouping", detail: null }]
    case "update_subscription": {
      const notes: ImportNote[] = []
      if (op.changes.isActive === false) notes.push({ code: "change_outlet_off", detail: null })
      if (op.changes.billingHold === true) notes.push({ code: "change_outlet_hold", detail: null })
      if (op.changes.billedBy === "reseller") notes.push({ code: "change_outlet_reseller", detail: null })
      if (op.changes.shipToAddress !== undefined) notes.push({ code: "change_ship_to", detail: null })
      return notes
    }
  }
}

function uniqueNotes(notes: readonly ImportNote[]): ImportNote[] {
  const seen = new Set<string>()
  return notes.filter((entry) => {
    const key = `${entry.code}\u0001${entry.detail ?? ""}`
    if (seen.has(key)) return false
    seen.add(key)
    return true
  })
}

export type ImportSummaryGroupKey = "fix" | "change" | "info"

export type ImportSummaryRow = {
  rowNumber: number
  fid: string
  oid: string
  /** Agreed prices only: the plan, catalog and book price, and the variance. */
  price?: NotePrice
}

export type ImportSummaryItem = {
  code: ImportNoteCode
  /** The licence, status or what SIMS kept, for codes that group by it. */
  detail: string | null
  label: string
  rows: ImportSummaryRow[]
}

export type ImportSummaryGroup = {
  key: ImportSummaryGroupKey
  title: string
  items: ImportSummaryItem[]
}

const NOTE_ORDER: ReadonlyArray<{ code: ImportNoteCode; group: ImportSummaryGroupKey; label: (detail: string | null) => string }> = [
  { code: "unknown_licence", group: "fix", label: (detail) => `Licence ${detail ?? "?"} has no plan in SIMS` },
  { code: "blank_licence", group: "fix", label: () => "Licence Plan is blank" },
  { code: "no_term_price", group: "fix", label: (detail) => `${detail ?? "The plan"} has no price for the row's term` },
  { code: "duplicate_row", group: "fix", label: () => "Duplicate FID:OID (every copy is skipped)" },
  { code: "blank_oid", group: "fix", label: () => "OID is blank" },
  { code: "unknown_outlet", group: "fix", label: () => "FID or outlet not in SIMS" },
  { code: "row_error", group: "fix", label: () => "Other errors that stop the row" },
  { code: "no_pic_email", group: "fix", label: () => "No renewal PIC email" },
  { code: "no_price", group: "fix", label: () => "No price in the book" },
  { code: "change_price", group: "change", label: () => "Plans and prices" },
  { code: "change_contact", group: "change", label: () => "Contacts, PICs and CCs" },
  { code: "change_profile", group: "change", label: () => "Billing profiles" },
  { code: "change_outlet_off", group: "change", label: () => "Outlets switched off for renewals" },
  { code: "change_outlet_hold", group: "change", label: () => "Outlets put on billing hold" },
  { code: "change_outlet_reseller", group: "change", label: () => "Outlets moved to reseller billing" },
  { code: "change_ship_to", group: "change", label: () => "Ship-to addresses" },
  { code: "change_grouping", group: "change", label: () => "Grouped invoicing switched on: franchise has a 2nd Central" },
  { code: "agreed_price", group: "info", label: () => "Agreed prices off the catalog (the book's price is final)" },
  { code: "expiry_differs", group: "info", label: () => "Expiry differs from SIMS (from POS)" },
  { code: "sims_kept", group: "info", label: (detail) => `SIMS kept over the book: ${detail ?? "value"}` },
  { code: "unknown_status", group: "info", label: (detail) => `Status ${detail ?? "?"} is not one the import knows` },
]

const GROUP_TITLES: Record<ImportSummaryGroupKey, string> = {
  fix: "Fix before commit",
  change: "Will change",
  info: "For information",
}

/** Licence details group ignoring case, spaces and punctuation; other details as written. */
function detailKey(code: ImportNoteCode, detail: string | null): string {
  if (detail === null) return ""
  return code === "unknown_licence" || code === "no_term_price" ? normalizeLicence(detail) : detail
}

/**
 * The report's summary: every row filed under "Fix before commit", "Will
 * change" and "For information", by heading, each heading listing its rows.
 * Built from the row outcomes alone, so a saved run shows it too (runs saved
 * before 4.50.0 carry no notes and show an empty summary).
 */
export function buildImportSummary(rows: readonly RowOutcome[]): ImportSummaryGroup[] {
  const items = new Map<string, ImportSummaryItem & { order: number }>()
  for (const row of rows) {
    for (const entry of row.notes ?? []) {
      const order = NOTE_ORDER.findIndex((candidate) => candidate.code === entry.code)
      if (order < 0) continue
      const key = `${entry.code}\u0001${detailKey(entry.code, entry.detail)}`
      const item =
        items.get(key) ??
        { code: entry.code, detail: entry.detail, label: NOTE_ORDER[order].label(entry.detail), rows: [], order }
      if (!item.rows.some((existing) => existing.rowNumber === row.rowNumber)) {
        item.rows.push({ rowNumber: row.rowNumber, fid: row.fid, oid: row.oid, ...(entry.price ? { price: entry.price } : {}) })
      }
      items.set(key, item)
    }
  }
  const sorted = [...items.values()].sort(
    (left, right) => left.order - right.order || right.rows.length - left.rows.length || left.label.localeCompare(right.label)
  )
  return (["fix", "change", "info"] as const).map((group) => ({
    key: group,
    title: GROUP_TITLES[group],
    items: sorted
      .filter((item) => NOTE_ORDER[item.order].group === group)
      .map((item) => ({
        code: item.code,
        detail: item.detail,
        label: item.label,
        rows: [...item.rows].sort((a, b) => a.rowNumber - b.rowNumber),
      })),
  }))
}

// ---------------------------------------------------------------------------
// Commit guards: pure, so the rules the executor enforces are tested
// ---------------------------------------------------------------------------

/**
 * A franchise's grouped-invoicing state from its settings row (null: none)
 * and the `to` of its latest `group_invoice_changed` audit event (undefined:
 * none). Off counts as a person's choice only when the audit shows someone
 * switched it off; an off row nobody ever switched is the default.
 */
export function groupInvoiceSnapshot(enabled: boolean | null, latestEventTo: unknown): GroupInvoiceSnapshot {
  const on = enabled === true
  const switchedOff =
    !on &&
    typeof latestEventTo === "object" &&
    latestEventTo !== null &&
    (latestEventTo as { groupInvoiceEnabled?: unknown }).groupInvoiceEnabled === false
  return { enabled: on, switchedOffByStaff: switchedOff }
}

/**
 * A catalog plan a franchise's writes leave pricing an outlet, with the
 * prices the plan was decided on. `mustBeActive`: a new or approved price on
 * it is being written, so it must still be open for assignments; a plan an
 * outlet only falls back to (an existing franchise assignment, once the
 * outlet's own ends) may be retired but must still exist.
 */
export type UsedPlan = {
  id: string
  name: string
  priceAnnuallyMinor: number | null
  priceBiAnnuallyMinor: number | null
  mustBeActive: boolean
}

/**
 * Every catalog plan an outlet will be priced from after the franchise's
 * planned writes: new assignments, assignments being approved, and the
 * assignment an outlet falls back to when its own is ended (the franchise
 * one, new or existing). The executor locks and checks all of them.
 */
export function plansUsedBy(
  ops: readonly PlannedOp[],
  assignments: readonly AssignmentSnapshot[],
  plans: readonly PlanSnapshot[]
): UsedPlan[] {
  const used = new Map<string, UsedPlan>()
  const fromCatalog = (planId: string): void => {
    const plan = plans.find((entry) => entry.id === planId)
    used.set(planId, {
      id: planId,
      name: plan?.name ?? `plan ${planId}`,
      priceAnnuallyMinor: plan?.priceAnnuallyMinor ?? null,
      priceBiAnnuallyMinor: plan?.priceBiAnnuallyMinor ?? null,
      mustBeActive: true,
    })
  }
  const fromAssignment = (assignment: AssignmentSnapshot, mustBeActive: boolean): void => {
    const known = used.get(assignment.planId)
    if (known) {
      known.mustBeActive = known.mustBeActive || mustBeActive
      return
    }
    used.set(assignment.planId, {
      id: assignment.planId,
      name: assignment.planName,
      priceAnnuallyMinor: assignment.catalogAnnuallyMinor,
      priceBiAnnuallyMinor: assignment.catalogBiAnnuallyMinor,
      mustBeActive,
    })
  }
  for (const op of ops) {
    if (op.kind === "create_assignment") fromCatalog(op.planId)
  }
  const franchiseCreated = ops.some((op) => op.kind === "create_assignment" && op.scope === "franchise")
  for (const op of ops) {
    if (op.kind === "approve_assignment") {
      const assignment = assignments.find((entry) => entry.id === op.assignmentId)
      if (assignment) fromAssignment(assignment, true)
    }
    if (op.kind === "deactivate_assignment" && !franchiseCreated) {
      const ended = assignments.find((entry) => entry.id === op.assignmentId)
      const fallback = ended ? assignments.find((entry) => entry.scope === "franchise" && entry.franchiseId === ended.franchiseId) : undefined
      if (fallback) fromAssignment(fallback, false)
    }
  }
  return [...used.values()].sort((left, right) => compareIds(left.id, right.id))
}

export type LockedPlanPrice = {
  id: string
  priceAnnuallyMinor: number | null
  priceBiAnnuallyMinor: number | null
  isActive: boolean
  isDeleted: boolean
}

/**
 * Why a franchise's writes must not go ahead because a catalog price or the
 * variance threshold changed, or null. Each plan an outlet will be priced
 * from is compared, as read under lock in the franchise's transaction, with
 * the prices the fresh plan decided on and, where the commit's preflight
 * saw the plan, with those too. Any change rolls the franchise back, so no
 * price is set, approved or exposed (by ending an outlet's own) on a catalog
 * or threshold nobody saw.
 */
export function catalogDrift(
  used: readonly UsedPlan[],
  preflight: readonly PlanSnapshot[],
  locked: readonly LockedPlanPrice[],
  plannedThreshold: number,
  lockedThreshold: number
): string | null {
  if (lockedThreshold !== plannedThreshold) {
    return `The variance threshold changed from ${plannedThreshold}% to ${lockedThreshold}% while the import ran, so nothing of this franchise was saved. Run the dry run again, then commit.`
  }
  for (const plan of used) {
    const now = locked.find((entry) => entry.id === plan.id)
    const before = preflight.find((entry) => entry.id === plan.id)
    const changed =
      !now ||
      now.isDeleted ||
      (plan.mustBeActive && (!now.isActive || !before)) ||
      now.priceAnnuallyMinor !== plan.priceAnnuallyMinor ||
      now.priceBiAnnuallyMinor !== plan.priceBiAnnuallyMinor ||
      (before !== undefined &&
        (now.priceAnnuallyMinor !== before.priceAnnuallyMinor || now.priceBiAnnuallyMinor !== before.priceBiAnnuallyMinor))
    if (changed) {
      return `The catalog price of ${plan.name} changed while the import ran, so nothing of this franchise was saved. Run the dry run again, then commit.`
    }
  }
  return null
}

/** A change the executor left out because SIMS changed under it: the rows, and what was kept. */
export type ExecutionSkip = { opIndex: number; rows: number[]; skipped: string[] }

/**
 * Fold what the executor left out into the franchise's plan, so the row
 * outcomes say what happened: an op with nothing applied is dropped, one
 * applied in part says what was left, and every such row is reported under
 * For information.
 */
export function applyExecutionSkips(plan: FranchisePlan, skips: readonly ExecutionSkip[]): FranchisePlan {
  if (skips.length === 0) return plan
  const ops: PlannedOp[] = []
  for (const [index, op] of plan.ops.entries()) {
    const skip = skips.find((entry) => entry.opIndex === index)
    if (!skip) {
      ops.push(op)
      continue
    }
    const message = `Changed in SIMS during the import, so left as is: ${skip.skipped.join(", ")}.`
    for (const row of skip.rows) {
      const list = plan.warnings.get(row) ?? []
      if (!list.includes(message)) list.push(message)
      plan.warnings.set(row, list)
      addNote(plan.notes, row, { code: "sims_kept", detail: KEPT.changed })
    }
    if (skip.skipped.length >= skippableParts(op)) continue
    if (op.kind === "update_subscription") {
      // Only what was applied stays on the op, so the row and the summary
      // never list a skipped change (a switch-off staff overrode) as made.
      const changes = withoutSkipped(op.changes, skip.skipped)
      ops.push({ ...op, changes, summary: `Outlet: ${describeOutletChanges(changes).join(", ")}. ${message}` })
    } else {
      ops.push({ ...op, summary: `${op.summary} ${message}` })
    }
  }
  return { ...plan, ops }
}

/** The fields each skippable outlet change writes, by the name `buildOutletUpdate` gives it. */
const SKIP_FIELDS: Record<string, ReadonlyArray<keyof SubscriptionFlagChanges>> = {
  "switch off": ["isActive", "offReason"],
  "billing hold": ["billingHold", "holdReason"],
  "reseller billing": ["billedBy", "resellerName"],
  "ship-to address": ["shipToAddress"],
}

function withoutSkipped(changes: SubscriptionFlagChanges, skipped: readonly string[]): SubscriptionFlagChanges {
  const kept: SubscriptionFlagChanges = { ...changes }
  for (const name of skipped) {
    for (const field of SKIP_FIELDS[name] ?? []) delete kept[field]
  }
  return kept
}

/** An outlet op's changes in words, as `planSubscriptions` writes them. */
export function describeOutletChanges(changes: SubscriptionFlagChanges): string[] {
  const described: string[] = []
  if (changes.billedBy === "reseller") described.push(`billed by reseller (${changes.resellerName ?? ""})`)
  if (changes.isActive === false) {
    described.push(changes.offReason ? `switched off for renewals (${changes.offReason})` : "switched off for renewals")
  }
  if (changes.billingHold === true) {
    described.push(`on billing hold (${(changes.holdReason ?? "").slice(BOOK_HOLD_PREFIX.length)})`)
  }
  if (changes.shipToAddress !== undefined) described.push("ship-to address")
  return described
}

/** How many separate changes an op makes that the executor may leave out. */
function skippableParts(op: PlannedOp): number {
  if (op.kind === "update_subscription") {
    const changes = op.changes
    return [changes.isActive === false, changes.billingHold === true, changes.billedBy === "reseller", changes.shipToAddress !== undefined].filter(Boolean)
      .length
  }
  return 1
}
