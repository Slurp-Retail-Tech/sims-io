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
import { BOOK_HOLD_PREFIX, phoneVariants } from "./book-import-parse.ts"
import type { BookBilling, BookPerson, ParsedBookRow } from "./book-import-parse.ts"
import { isMobileNumber } from "./channel-defaults.ts"
import { decidePicMapping } from "./pic-mapping.ts"
import { isUsableEmail, toE164 } from "./pic-resolution.ts"
import type { Channel } from "./pic-resolution.ts"
import { requiresOverrideApproval } from "./plan-resolution.ts"
import type { ApprovalStatus, AssignmentScope, BillingTerm } from "./plan-resolution.ts"
import { LICENSE_PLANS } from "./plan-validation.ts"
import type { LicensePlan } from "./plan-validation.ts"

/** Every agreed price the import sets carries this reason, followed by the import date. */
export const IMPORT_REASON_PREFIX = "Imported from renewal book"

// ---------------------------------------------------------------------------
// State: what SIMS holds now, as the loader reads it.
// ---------------------------------------------------------------------------

export type PlanSnapshot = {
  id: string
  name: string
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
  overrideReason: string | null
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
}

export type BookImportOptions = {
  /** The plan each SIMS licence tier is priced from. */
  planByTier: Partial<Record<LicensePlan, string>>
  /** The plan for a blank or unknown Licence Plan. */
  defaultPlanId: string | null
  /** Approve agreed prices beyond the threshold on commit. Checked against the approve key by the caller. */
  approvePrices: boolean
  /**
   * The approvals the person reviewed in the dry run (`ApprovalItem.key`).
   * Null in a dry run: every eligible price is listed. On commit only these
   * are approved; anything else is left waiting for approval.
   */
  approvedKeys: ReadonlySet<string> | null
  /** The book's SHA-256. Approval keys carry it, so an approval reviewed for one file never applies to another. */
  fileSha256: string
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
  billingHold?: true
  holdReason?: string
  shipToAddress?: string
}

export type ChannelSetting = { channel: Channel; isEnabled: boolean }

export type ImportOp =
  | { kind: "update_subscription"; subscriptionId: string; outletId: string; changes: SubscriptionFlagChanges }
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
  | { kind: "deactivate_assignment"; assignmentId: string }
  | { kind: "approve_assignment"; assignmentId: string }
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

/** An agreed price the commit approves, as the confirmation lists it. */
export type ApprovalItem = {
  /** Binds the approval to this file, scope, plan, term and price. */
  key: string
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
  expiryMismatches: Set<number>
  /** Rows whose SIMS price was kept over the book's. */
  priceConflicts: Set<number>
  approvals: ApprovalItem[]
}

export type BookImportPlan = {
  groups: FranchiseGroup[]
  /** Rows that could not be imported, with why. */
  rejected: Map<number, string[]>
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
// Options
// ---------------------------------------------------------------------------

/**
 * Check the form's plan choices against the catalog: every plan named must
 * be an active plan, and a tier's plan must carry that tier.
 */
export function validateImportOptions(
  options: Pick<BookImportOptions, "planByTier" | "defaultPlanId">,
  plans: readonly PlanSnapshot[]
): string[] {
  const errors: string[] = []
  const byId = new Map(plans.map((plan) => [plan.id, plan]))
  if (options.defaultPlanId && !byId.has(options.defaultPlanId)) {
    errors.push("The default plan is not an active plan in the catalog.")
  }
  for (const tier of LICENSE_PLANS) {
    const planId = options.planByTier[tier]
    if (!planId) continue
    const plan = byId.get(planId)
    if (!plan) {
      errors.push(`The plan chosen for ${tier} is not an active plan in the catalog.`)
    } else if (plan.licensePlan !== tier) {
      errors.push(`${plan.name} is a ${plan.licensePlan} plan, so it cannot price ${tier} outlets.`)
    }
  }
  return errors
}

export type ImportOptionsInput = Pick<BookImportOptions, "planByTier" | "defaultPlanId" | "approvePrices"> & {
  /** The approval keys listed in the reviewed dry run. Sent on commit; null in a dry run. */
  approvedKeys: string[] | null
}

/** More approvals than outlets in a book is not a list anyone reviewed. */
const MAX_APPROVED_KEYS = 5000

/**
 * Read the import form's options from the request: the plan per tier, the
 * default plan, whether to approve imported prices and, on commit, which
 * approvals the person reviewed. Ids are strings of digits; anything else is
 * refused rather than ignored.
 */
export function parseImportOptionsInput(value: unknown): { ok: true; value: ImportOptionsInput } | { ok: false; message: string } {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return { ok: false, message: "Send the import options." }
  }
  const record = value as Record<string, unknown>
  const id = (entry: unknown): string | null | undefined => {
    if (entry === null || entry === undefined || entry === "") return null
    return typeof entry === "string" && /^\d+$/.test(entry) ? entry : undefined
  }

  const defaultPlanId = id(record.defaultPlanId)
  if (defaultPlanId === undefined) {
    return { ok: false, message: "The default plan is not a plan id." }
  }
  const planByTier: Partial<Record<LicensePlan, string>> = {}
  const tiers = record.planByTier ?? {}
  if (typeof tiers !== "object" || Array.isArray(tiers) || tiers === null) {
    return { ok: false, message: "The plan per licence tier is not readable." }
  }
  for (const [tier, entry] of Object.entries(tiers as Record<string, unknown>)) {
    if (!(LICENSE_PLANS as readonly string[]).includes(tier)) {
      return { ok: false, message: `"${tier}" is not a licence tier.` }
    }
    const planId = id(entry)
    if (planId === undefined) {
      return { ok: false, message: `The plan for ${tier} is not a plan id.` }
    }
    if (planId) planByTier[tier as LicensePlan] = planId
  }

  let approvedKeys: string[] | null = null
  if (record.approvedKeys !== undefined && record.approvedKeys !== null) {
    const keys = record.approvedKeys
    if (
      !Array.isArray(keys) ||
      keys.length > MAX_APPROVED_KEYS ||
      !keys.every((key) => typeof key === "string" && key.length > 0 && key.length <= 400)
    ) {
      return { ok: false, message: "The list of approved prices is not readable." }
    }
    approvedKeys = keys as string[]
  }
  return { ok: true, value: { planByTier, defaultPlanId, approvePrices: record.approvePrices === true, approvedKeys } }
}

/**
 * The form's plan choices before any are made: for each tier, its plan when
 * the catalog has exactly one active plan of that tier.
 */
export function defaultPlanByTier(plans: readonly PlanSnapshot[]): Partial<Record<LicensePlan, string>> {
  const result: Partial<Record<LicensePlan, string>> = {}
  for (const tier of LICENSE_PLANS) {
    const matching = plans.filter((plan) => plan.licensePlan === tier)
    if (matching.length === 1) result[tier] = matching[0].id
  }
  return result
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
): { groups: FranchiseGroup[]; rejected: Map<number, string[]> } {
  const rejected = new Map<number, string[]>()
  const reject = (row: ParsedBookRow, message: string) => {
    const list = rejected.get(row.rowNumber) ?? [...row.errors]
    if (!list.includes(message)) list.push(message)
    rejected.set(row.rowNumber, list)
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
      reject(row, row.errors[0])
    } else if (twins.length > 1) {
      const others = twins.filter((twin) => twin !== row).map((twin) => twin.rowNumber)
      reject(row, `FID:OID ${row.fid}:${row.oid} is also on row ${others.join(", ")}; every copy is skipped.`)
    } else if (!franchiseKey && work.ambiguousFids.has(row.fid)) {
      reject(
        row,
        `FID ${row.fid} is the fid of more than one merchant in SIMS (${(work.ambiguousFids.get(row.fid) ?? []).join(", ")}), so the row was skipped. Use the merchant's own FID.`
      )
    } else if (!franchiseKey) {
      reject(row, `No franchise with FID ${row.fid} is in SIMS. Run the subscription sync, or check the FID.`)
    } else if (!work.subscription(franchiseKey, row.oid)) {
      reject(row, `FID ${row.fid} has no outlet with OID ${row.oid} in SIMS.`)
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
      reject(row, `Row ${others.join(", ")} imports the same outlet under another FID; every copy is skipped.`)
      group(row.franchiseKey).blockedRows += 1
    } else {
      group(row.franchiseKey).rows.push(row)
    }
  }

  return {
    groups: [...groups.values()].sort((left, right) => compareIds(left.franchiseKey, right.franchiseKey)),
    rejected,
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

/**
 * Plan one franchise's writes against the working state, updating the state
 * as it goes. Rows whose outlet has vanished since resolution become errors.
 */
export function planFranchise(group: FranchiseGroup, work: WorkingState, options: BookImportOptions): FranchisePlan {
  const collector: Collector = {
    ops: [],
    warnings: new Map(),
    errors: new Map(),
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
      }
    } else if (subscription.billedBy === "reseller") {
      warn(
        collector,
        rowNumbers,
        `SIMS has this outlet billed by reseller ${subscription.resellerName ?? "(no name)"}; the book's Branch names no reseller. SIMS was kept; switch it to Slurp by hand if the book is right.`
      )
    }

    // Active: off only.
    if (flags.activity.kind === "off") {
      if (subscription.isActive && subscription.activitySetBy === "staff") {
        warn(
          collector,
          rowNumbers,
          `The book says ${flags.activity.reason}, but staff set this outlet on in SIMS, so it was kept on. Switch it off by hand if the book is right.`
        )
      } else if (subscription.isActive) {
        changes.isActive = false
        described.push(`switched off for renewals (${flags.activity.reason})`)
      }
    } else if (flags.saysActive && !subscription.isActive) {
      warn(collector, rowNumbers, "Off in SIMS, active in the book: switch it on by hand if that is right.")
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
        rows: rowNumbers,
        effect: "update",
        summary: `Outlet: ${described.join(", ")}.`,
      })
      Object.assign(subscription, changes)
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

/** An assignment an earlier run of this import made: its reason carries the import's prefix. */
export function isImportedAssignment(assignment: AssignmentSnapshot): boolean {
  return (assignment.overrideReason ?? "").startsWith(IMPORT_REASON_PREFIX)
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

/** The plan, term and agreed price the book asks for, or null with the reason as a warning. */
function desiredPrice(row: ResolvedRow, work: WorkingState, options: BookImportOptions, collector: Collector): DesiredPrice | null {
  const rowNumbers = [row.rowNumber]
  if (row.priceMinor === null) {
    warn(collector, rowNumbers, "No price in the book, so no plan was assigned.")
    return null
  }
  if (!row.term) {
    return null
  }

  let planId: string | null = null
  if (row.tier) {
    planId = options.planByTier[row.tier] ?? null
    if (!planId && options.defaultPlanId) {
      warn(collector, rowNumbers, `No plan was chosen for the ${row.tier} tier, so the default plan was used.`)
      planId = options.defaultPlanId
    }
  } else {
    if (row.unknownTier && options.defaultPlanId) {
      warn(collector, rowNumbers, `Licence Plan "${row.unknownTier}" is not a SIMS licence plan, so the default plan was used.`)
    }
    planId = options.defaultPlanId
  }
  if (!planId) {
    warn(collector, rowNumbers, "No default plan was chosen for rows without a known licence plan, so no plan was assigned.")
    return null
  }
  const plan = work.plans.get(planId)
  if (!plan) {
    warn(collector, rowNumbers, "The chosen plan is not an active plan, so no plan was assigned.")
    return null
  }

  const catalogMinor = row.term === "annually" ? plan.priceAnnuallyMinor : plan.priceBiAnnuallyMinor
  if (catalogMinor === null) {
    warn(collector, rowNumbers, `${plan.name} has no ${TERM_LABEL[row.term]} price, so no plan was assigned.`)
    return null
  }
  const override = row.priceMinor === catalogMinor ? null : row.priceMinor
  return {
    planId,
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

/** The key that binds an approval to this file, scope, plan, term and price. */
export function approvalKey(
  fileSha256: string,
  franchiseKey: string,
  outletId: string | null,
  price: { planId: string; term: BillingTerm; priceMinor: number }
): string {
  return [fileSha256, franchiseKey, outletId ?? "*", price.planId, price.term, price.priceMinor].join("|")
}

/**
 * Whether the commit approves this price, recording it in the approval list
 * when it does. Approval needs the box ticked and, on commit, the price in
 * the list the person reviewed in the dry run.
 */
function approves(
  franchiseKey: string,
  outletId: string | null,
  price: DesiredPrice,
  rowNumbers: number[],
  work: WorkingState,
  options: BookImportOptions,
  collector: Collector
): boolean {
  if (!options.approvePrices) return false
  const key = approvalKey(options.fileSha256, franchiseKey, outletId, price)
  if (options.approvedKeys !== null && !options.approvedKeys.has(key)) {
    warn(collector, rowNumbers, `The agreed price ${formatMinor(price.priceMinor)} was not in the approvals you reviewed, so it waits for approval.`)
    return false
  }
  collector.approvals.push({
    key,
    franchiseId: franchiseKey,
    outletId,
    outletName: outletId === null ? null : (work.subscription(franchiseKey, outletId)?.outletName ?? null),
    planName: price.planName,
    term: price.term,
    catalogMinor: price.catalogMinor,
    agreedMinor: price.priceMinor,
    variancePercent: Math.round(((price.priceMinor - price.catalogMinor) / price.catalogMinor) * 1000) / 10,
    rows: rowNumbers,
  })
  return true
}

/**
 * Plan the assignment at a scope, given what prices the outlet or franchise
 * today (`current`, already known to be absent, matching, or made by an
 * earlier import). A matching assignment still waiting for approval is
 * approved when the person committing asked for it and the import made it.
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
    if (current.approvalStatus === "rejected") {
      warn(collector, rowNumbers, "This agreed price was rejected before, so it was not submitted again.")
    } else if (current.approvalStatus === "pending") {
      const currentOutlet = current.scope === "franchise" ? null : current.outletId
      if (isImportedAssignment(current) && approves(franchiseKey, currentOutlet, price, rowNumbers, work, options, collector)) {
        collector.ops.push({
          kind: "approve_assignment",
          assignmentId: current.id,
          rows: rowNumbers,
          effect: "update",
          summary: `Approve the agreed price ${formatMinor(price.priceMinor)} for ${current.scope === "franchise" ? "the whole franchise" : "this outlet"}.`,
        })
        work.setApproved(current.id)
      } else {
        warn(collector, rowNumbers, `The agreed price ${formatMinor(price.priceMinor)} is still waiting for approval.`)
      }
    }
    return
  }

  const approve = price.needsApproval && approves(franchiseKey, targetOutlet, price, rowNumbers, work, options, collector)
  const suffix = price.needsApproval ? (approve ? " Approved on commit." : " Needs approval before it can be invoiced.") : ""
  const replaced = current ? ` Replaces the earlier imported ${describeAssignment(current)}.` : ""
  const op: PlannedOp = {
    kind: "create_assignment",
    scope,
    outletId: targetOutlet,
    planId: price.planId,
    term: price.term,
    overrideAnnuallyMinor: price.overrideAnnuallyMinor,
    overrideBiAnnuallyMinor: price.overrideBiAnnuallyMinor,
    // Every assignment the import makes carries the reason, catalog price
    // included: it is how a later import tells its own from a person's.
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
    approvalStatus: price.needsApproval ? (approve ? "approved" : "pending") : "not_required",
    overrideReason: op.overrideReason,
    planName: price.planName,
    catalogAnnuallyMinor: plan?.priceAnnuallyMinor ?? null,
    catalogBiAnnuallyMinor: plan?.priceBiAnnuallyMinor ?? null,
  })
}

/**
 * Prices for the franchise's billable rows.
 *
 * A row whose outlet is priced today by an assignment a person made, at a
 * different price, is a conflict: SIMS is kept and the row says so. Only an
 * assignment an earlier import made is replaced. Franchise scope needs every
 * row to agree, no conflicts and no blocked rows, and every billable SIMS
 * outlet of the franchise to be in the book, so a franchise price never
 * reaches an outlet nobody looked at.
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
      const where = current.scope === "franchise" ? "the franchise's" : "this outlet's"
      const kept = assignmentPriceMinor(current)
      warn(
        collector,
        [row.rowNumber],
        `SIMS price ${kept === null ? "(none)" : formatMinor(kept)} kept (${where} ${describeAssignment(current)}, set in SIMS); the book says ${formatMinor(price.priceMinor)} (${price.planName}, ${TERM_LABEL[price.term]}). Change it in the Plan Catalog if the book is right.`
      )
    }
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
    const rowNumbers = billable.map((row) => row.rowNumber)
    planAssignment(franchiseKey, "franchise", null, first, franchiseCurrent, rowNumbers, work, options, collector)

    // An outlet's own assignment beats the franchise one. One an earlier
    // import made that says something else is ended; one a person made never
    // reaches here, because it is a conflict and rules out franchise scope.
    for (const row of billable) {
      const own = work.assignmentAt(franchiseKey, "outlet", row.oid)
      if (own && !matchesPrice(own, first) && isImportedAssignment(own)) {
        collector.ops.push({
          kind: "deactivate_assignment",
          assignmentId: own.id,
          rows: [row.rowNumber],
          effect: "update",
          summary: `End this outlet's earlier imported price (${describeAssignment(own)}), so the franchise price applies.`,
        })
        work.removeAssignment(own.id)
      }
    }
    return
  }

  for (const row of billable) {
    const price = desired.get(row.rowNumber)
    if (!price || conflicted.has(row.rowNumber)) continue
    const current = effectiveAssignment(work, franchiseKey, row.oid)
    if (current && matchesPrice(current, price)) {
      planAssignment(franchiseKey, current.scope, row.oid, price, current, [row.rowNumber], work, options, collector)
    } else {
      planAssignment(franchiseKey, "outlet", row.oid, price, work.assignmentAt(franchiseKey, "outlet", row.oid), [row.rowNumber], work, options, collector)
    }
  }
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
      return
    }
    const franchiseHolder = target.outletId === null ? null : work.picHolder(franchiseKey, null)
    if (franchiseHolder && franchiseHolder.contactId !== existing?.id) {
      warn(
        collector,
        target.rows,
        `${franchiseHolder.contactName} is the renewal PIC for the whole franchise; the book names ${email} for this outlet. ${franchiseHolder.contactName} was kept; change it by hand if the book is right.`
      )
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
    work.setProfile({ ...desired, franchiseId: franchiseKey, source: "renewal_book", matchStatus: "auto" })
    return
  }

  const ours = current.source === "renewal_book" && current.matchStatus === "auto"
  const fields: Partial<ProfileFields> = {}
  const changedLabels: string[] = []
  const differences: string[] = []
  for (const [field, label] of PROFILE_FIELDS) {
    const wanted = desired[field]
    if (isBlank(wanted) || normalizedField(current[field]) === normalizedField(wanted)) continue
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
  const { groups, rejected } = resolveBookRows(rows, work)
  const franchises = groups.map((group) => planFranchise(group, work, options))
  return {
    groups,
    rejected,
    franchises,
    ...summarizeOutcomes(rows, rejected, franchises),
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
  failed: ReadonlyMap<string, string> = new Map()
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
    for (const row of [...plan.warnings.keys(), ...plan.errors.keys()]) planOf.set(row, plan)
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

    return {
      rowNumber: row.rowNumber,
      fid: row.fid,
      oid: row.oid,
      outletName: row.outletName,
      status,
      changes: failure ? [] : ops.map((op) => op.summary),
      warnings: warnings.filter(Boolean),
      errors,
      expiryMismatch,
    }
  })

  return { rows: outcomes, counts }
}
