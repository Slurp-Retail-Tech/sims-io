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
 * - Outlet flags follow Branch and Status. Holds the import did not set are
 *   never lifted. Expiry is reported against `valid_until`, never written.
 * - Prices become plan assignments: franchise scope when every billable
 *   outlet of the franchise in the book agrees on plan, term and price,
 *   outlet scope otherwise. The book's price is an override when it differs
 *   from the catalog.
 * - PIC 1 becomes the renewal PIC and PIC 2 and 3 CCs, on the same scope rule.
 *   Contacts are reused by email. A PIC slot held by someone else is kept.
 * - The billing profile is written only when the franchise's rows agree, and
 *   never over a profile entered by hand or linked to Bukku.
 *
 * Pure: no database, no next/server. Unit-tested.
 */

import type { ContactMapping } from "../contact-mappings.ts"
import { BOOK_HOLD_PREFIX, phoneVariants } from "./book-import-parse.ts"
import type { BookBilling, BookPerson, ParsedBookRow } from "./book-import-parse.ts"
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
}

export type BookImportOptions = {
  /** The plan each SIMS licence tier is priced from. */
  planByTier: Partial<Record<LicensePlan, string>>
  /** The plan for a blank or unknown Licence Plan. */
  defaultPlanId: string | null
  /** Approve agreed prices beyond the threshold on commit. Checked against the approve key by the caller. */
  approvePrices: boolean
  thresholdPercent: number
  /** `YYYY-MM-DD` in Kuala Lumpur, written into the override reason. */
  importDate: string
}

// ---------------------------------------------------------------------------
// Operations: what the apply layer executes, in order.
// ---------------------------------------------------------------------------

/** Ids starting with `new:` name a row this plan creates; the executor maps them to real ids. */
export const NEW_ID_PREFIX = "new:"

export type SubscriptionFlagChanges = {
  billedBy?: "slurp" | "reseller"
  resellerName?: string | null
  isActive?: boolean
  billingHold?: boolean
  holdReason?: string | null
  shipToAddress?: string | null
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
  | { kind: "write_profile"; profile: ProfileFields }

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
}

export type BookImportPlan = {
  groups: FranchiseGroup[]
  /** Rows that could not be imported, with why. */
  rejected: Map<number, string[]>
  franchises: FranchisePlan[]
  rows: RowOutcome[]
  counts: ImportCounts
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
    for (const subscription of state.subscriptions) {
      this.subscriptions.set(slotKey(subscription.franchiseId, subscription.outletId), { ...subscription })
      const list = this.subscriptionsByFranchise.get(subscription.franchiseId) ?? []
      list.push(subscription)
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

export type ImportOptionsInput = Pick<BookImportOptions, "planByTier" | "defaultPlanId" | "approvePrices">

/**
 * Read the import form's options from the request: the plan per tier, the
 * default plan and whether to approve imported prices. Ids are strings of
 * digits; anything else is refused rather than ignored.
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
  return { ok: true, value: { planByTier, defaultPlanId, approvePrices: record.approvePrices === true } }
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

function isBillable(row: ResolvedRow): boolean {
  return row.flags.billedBy === "slurp" && row.flags.isActive !== false
}

type Collector = {
  ops: PlannedOp[]
  warnings: Map<number, string[]>
  errors: Map<number, string[]>
  expiryMismatches: Set<number>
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
  planPricing(group.franchiseKey, rows, blocked, work, options, collector)
  planContacts(group.franchiseKey, rows, blocked, work, collector)
  planProfile(group.franchiseKey, rows, work, collector)

  return { franchiseKey: group.franchiseKey, ...collector }
}

// --- Outlet flags, ship-to and expiry ---------------------------------------

function planSubscriptions(
  franchiseKey: string,
  rows: readonly ResolvedRow[],
  work: WorkingState,
  collector: Collector
): void {
  for (const row of rows) {
    const subscription = work.subscription(franchiseKey, row.oid)
    if (!subscription) continue

    if (row.expiryDate) {
      if (!subscription.validUntilDate) {
        warn(collector, [row.rowNumber], `SIMS has no expiry date for this outlet; the book says ${row.expiryDate}. Fix it in POS.`)
        collector.expiryMismatches.add(row.rowNumber)
      } else if (subscription.validUntilDate !== row.expiryDate) {
        warn(
          collector,
          [row.rowNumber],
          `Expiry differs: the book says ${row.expiryDate}, SIMS (from POS) says ${subscription.validUntilDate}. Fix it in POS if the book is right.`
        )
        collector.expiryMismatches.add(row.rowNumber)
      }
    }

    const changes: SubscriptionFlagChanges = {}
    const described: string[] = []
    const { flags } = row

    if (subscription.billedBy !== flags.billedBy || (subscription.resellerName ?? null) !== flags.resellerName) {
      changes.billedBy = flags.billedBy
      changes.resellerName = flags.resellerName
      described.push(flags.billedBy === "reseller" ? `billed by reseller (${flags.resellerName})` : "billed by Slurp")
    }
    if (flags.isActive !== null && subscription.isActive !== flags.isActive) {
      changes.isActive = flags.isActive
      described.push(flags.isActive ? "active again" : "inactive")
    }

    const importHold = subscription.billingHold && (subscription.holdReason ?? "").startsWith(BOOK_HOLD_PREFIX)
    if (flags.hold.kind === "set") {
      if (!subscription.billingHold) {
        changes.billingHold = true
        changes.holdReason = flags.hold.reason
        described.push(`on hold (${flags.hold.reason.slice(BOOK_HOLD_PREFIX.length)})`)
      } else if (importHold && subscription.holdReason !== flags.hold.reason) {
        changes.holdReason = flags.hold.reason
        described.push(`hold reason ${flags.hold.reason.slice(BOOK_HOLD_PREFIX.length)}`)
      }
    } else if (flags.hold.kind === "clear" && subscription.billingHold) {
      if (importHold) {
        changes.billingHold = false
        changes.holdReason = null
        described.push("hold lifted")
      } else {
        warn(
          collector,
          [row.rowNumber],
          `The outlet is on hold in SIMS (${subscription.holdReason ?? "no reason given"}); the book says active, but a hold set by staff is kept.`
        )
      }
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
        rows: [row.rowNumber],
        effect: "update",
        summary: `Outlet: ${described.join(", ")}.`,
      })
      Object.assign(subscription, changes)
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

/**
 * Plan the assignment, or keep the one that already says the same thing.
 * A matching assignment still waiting for approval is approved when the
 * person committing asked for it and the import created it.
 */
function planAssignment(
  franchiseKey: string,
  scope: AssignmentScope,
  outletId: string | null,
  price: DesiredPrice,
  rowNumbers: number[],
  work: WorkingState,
  options: BookImportOptions,
  collector: Collector
): void {
  const scopeLabel = scope === "franchise" ? "the whole franchise" : "this outlet"
  const current = work.assignmentAt(franchiseKey, scope, outletId)

  if (current && matchesPrice(current, price)) {
    if (current.approvalStatus === "rejected") {
      warn(collector, rowNumbers, "This agreed price was rejected before, so it was not submitted again.")
    } else if (current.approvalStatus === "pending") {
      if (options.approvePrices && (current.overrideReason ?? "").startsWith(IMPORT_REASON_PREFIX)) {
        collector.ops.push({
          kind: "approve_assignment",
          assignmentId: current.id,
          rows: rowNumbers,
          effect: "update",
          summary: `Approve the agreed price ${formatMinor(price.priceMinor)} for ${scopeLabel}.`,
        })
        work.setApproved(current.id)
      } else {
        warn(collector, rowNumbers, `The agreed price ${formatMinor(price.priceMinor)} is still waiting for approval.`)
      }
    }
    return
  }

  const approve = price.needsApproval && options.approvePrices
  const suffix = price.needsApproval ? (approve ? " Approved on commit." : " Needs approval before it can be invoiced.") : ""
  const hasOverride = price.overrideAnnuallyMinor !== null || price.overrideBiAnnuallyMinor !== null
  const op: PlannedOp = {
    kind: "create_assignment",
    scope,
    outletId: scope === "franchise" ? null : outletId,
    planId: price.planId,
    term: price.term,
    overrideAnnuallyMinor: price.overrideAnnuallyMinor,
    overrideBiAnnuallyMinor: price.overrideBiAnnuallyMinor,
    overrideReason: hasOverride ? `${IMPORT_REASON_PREFIX} ${options.importDate}` : null,
    needsApproval: price.needsApproval,
    approve,
    rows: rowNumbers,
    effect: current ? "update" : "create",
    summary: `${current ? "Replace the plan with" : "Assign"} ${describePrice(price, scopeLabel)}.${suffix}`,
  }
  collector.ops.push(op)
  work.replaceAssignment({
    id: work.nextId("assignment"),
    planId: price.planId,
    scope,
    franchiseId: franchiseKey,
    outletId: op.outletId,
    term: price.term,
    overrideAnnuallyMinor: price.overrideAnnuallyMinor,
    overrideBiAnnuallyMinor: price.overrideBiAnnuallyMinor,
    approvalStatus: price.needsApproval ? (approve ? "approved" : "pending") : "not_required",
    overrideReason: op.overrideReason,
  })
}

function planPricing(
  franchiseKey: string,
  rows: readonly ResolvedRow[],
  blockedRows: number,
  work: WorkingState,
  options: BookImportOptions,
  collector: Collector
): void {
  const billable = rows.filter(isBillable)
  if (billable.length === 0) return

  const desired = new Map<number, DesiredPrice | null>()
  for (const row of billable) {
    desired.set(row.rowNumber, desiredPrice(row, work, options, collector))
  }
  const prices = billable.map((row) => desired.get(row.rowNumber) ?? null)
  const first = prices[0]
  const franchiseScope =
    blockedRows === 0 && first !== null && prices.every((price) => price !== null && priceKey(price) === priceKey(first))

  if (franchiseScope && first) {
    const rowNumbers = billable.map((row) => row.rowNumber)
    planAssignment(franchiseKey, "franchise", null, first, rowNumbers, work, options, collector)

    // An outlet's own assignment beats the franchise one, so one that says
    // something else would hide the book's price.
    for (const row of billable) {
      const own = work.assignmentAt(franchiseKey, "outlet", row.oid)
      if (own && !matchesPrice(own, first)) {
        collector.ops.push({
          kind: "deactivate_assignment",
          assignmentId: own.id,
          rows: [row.rowNumber],
          effect: "update",
          summary: "End this outlet's own plan assignment, so the franchise price applies.",
        })
        work.removeAssignment(own.id)
      }
    }

    const inBook = new Set(rows.map((row) => row.oid))
    const others = work.outletsOf(franchiseKey).filter((outlet) => outlet.isActive && !inBook.has(outlet.outletId))
    if (others.length > 0) {
      warn(
        collector,
        rowNumbers,
        `The franchise price also applies to ${others.length} outlet${others.length === 1 ? "" : "s"} in SIMS that ${others.length === 1 ? "is" : "are"} not in the book (OID ${others.map((outlet) => outlet.outletId).join(", ")}).`
      )
    }
    return
  }

  for (const row of billable) {
    const price = desired.get(row.rowNumber)
    if (price) {
      planAssignment(franchiseKey, "outlet", row.oid, price, [row.rowNumber], work, options, collector)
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
  rows: readonly ResolvedRow[],
  blockedRows: number,
  work: WorkingState,
  collector: Collector
): void {
  const billable = rows.filter(isBillable)
  if (billable.length === 0) return

  const people = billable.map(peopleOf)
  for (const [index, entry] of people.entries()) {
    if (!entry.pic) {
      warn(collector, [billable[index].rowNumber], "No renewal PIC: PIC 1 has no usable email.")
    }
  }

  const firstKey = peopleKey(people[0])
  const franchiseScope = blockedRows === 0 && people.every((entry) => peopleKey(entry) === firstKey)
  const targets: ContactTarget[] = franchiseScope
    ? [{ outletId: null, rows: billable.map((row) => row.rowNumber), ...people[0] }]
    : billable.map((row, index) => ({ outletId: row.oid, rows: [row.rowNumber], ...people[index] }))

  for (const target of targets) {
    if (target.pic) planPerson(franchiseKey, target, target.pic, "pic", work, collector)
    for (const cc of target.ccs) planPerson(franchiseKey, target, cc, "cc", work, collector)
  }
}

/** The channels a contact can be reached on: email when its address is usable, WhatsApp when it has a mobile. */
function channelsFor(email: string, phones: readonly string[]): ChannelSetting[] {
  const channels: ChannelSetting[] = []
  if (isUsableEmail(email)) channels.push({ channel: "email", isEnabled: true })
  if (phones.length > 0 && toE164(phones[0])) channels.push({ channel: "whatsapp", isEnabled: true })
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
  const slotOutlet = decision.kind === "reuse" && decision.scope === "franchise" ? null : target.outletId
  if (role === "pic") {
    const holder = work.picHolder(franchiseKey, slotOutlet)
    if (holder && holder.contactId !== existing?.id) {
      warn(
        collector,
        target.rows,
        `${holder.contactName} is already the renewal PIC for ${slotOutlet === null ? "the franchise" : "this outlet"}, so ${email} was not made PIC.`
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

function normalizedField(value: string | null): string {
  return (value ?? "").replace(/\s+/g, " ").trim().toUpperCase()
}

function sameProfile(left: ProfileFields, right: ProfileFields): boolean {
  const keys: Array<keyof ProfileFields> = [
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
  return keys.every((key) => (left[key] ?? "").trim() === (right[key] ?? "").trim())
}

function planProfile(franchiseKey: string, rows: readonly ResolvedRow[], work: WorkingState, collector: Collector): void {
  const billable = rows.filter(isBillable)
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
    billable.map((row) => row.billing[field]).find((value) => Boolean(value && value.trim())) ?? null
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
  if (!desired.legalName) {
    warn(collector, rowNumbers, "Company Name is blank, so no billing profile was written.")
    return
  }

  const current = work.profile(franchiseKey)
  if (current && sameProfile(current, desired)) return
  if (current && current.matchStatus === "manual") {
    warn(collector, rowNumbers, "The billing profile was entered by hand, so the book did not change it.")
    return
  }
  if (current && current.source !== "renewal_book") {
    warn(collector, rowNumbers, "The billing profile is linked to Bukku, so the book did not change it.")
    return
  }

  const changed = current
    ? PROFILE_FIELDS.filter(([field]) => normalizedField(current[field]) !== normalizedField(desired[field])).map(([, label]) => label)
    : []
  collector.ops.push({
    kind: "write_profile",
    profile: desired,
    rows: rowNumbers,
    effect: current ? "update" : "create",
    summary: current
      ? `Update the billing profile (${changed.join(", ") || "address details"}).`
      : `Create the billing profile for ${desired.legalName}.`,
  })
  work.setProfile({ ...desired, franchiseId: franchiseKey, source: "renewal_book", matchStatus: "auto" })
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
  return { groups, rejected, franchises, ...summarizeOutcomes(rows, rejected, franchises) }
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
  }

  for (const plan of franchises) {
    if (failed.has(plan.franchiseKey)) continue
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
