/**
 * The pilot scope, and which outlets the nightly cycle leaves alone.
 *
 * A pilot on real merchant data has to start small: one expiry month onwards,
 * perhaps a handful of franchises. The scope is two settings,
 * `cycle_scope_expiry_from` and `cycle_scope_franchise_ids`, and it narrows
 * three things and nothing else:
 *
 *  - the due pass (invoices and the reminder queued with them),
 *  - the readiness sweep (Actions Required entries ahead of time),
 *  - the missing-expiry check.
 *
 * Invoices that already exist are never scoped. A merchant holding a proforma
 * raised before the scope was narrowed can still pay it, and everything after
 * payment (tax invoice, extension, POS push, receipts) runs as normal. Manual
 * "New renewal" is not scoped either: a person choosing to bill an outlet has
 * already made the decision the scope exists to make.
 *
 * Beside the scope, the cycle also skips outlets SIMS does not bill at all:
 * reseller-billed ones and ones on a billing hold. They were always excluded
 * from invoices; skipping them before the checks means they no longer raise
 * plan or PIC entries nobody needs to fix.
 *
 * Pure and runtime-free so the rules are unit-tested under `node --test`.
 */

export type CycleScope = {
  /** `YYYY-MM-DD`. Outlets expiring before it are out of scope. */
  expiryFrom: string | null
  /** Franchise ids (or FIDs) in scope. Empty means every franchise. */
  franchiseIds: string[]
}

export const UNSCOPED: CycleScope = { expiryFrom: null, franchiseIds: [] }

/** Why the cycle leaves an outlet alone tonight. */
export type CycleSkipReason = "out_of_scope" | "billing_hold" | "reseller_billed"

export type ScopedSubscription = {
  franchiseId: string
  /** `YYYY-MM-DD`, or null where SIMS has no expiry date. */
  validUntilDate: string | null
  billedBy: "slurp" | "reseller"
  billingHold: boolean
}

const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/

/**
 * How franchise ids are compared everywhere in the scope: as trimmed strings,
 * without regard to case. Ids reach here as strings from VARCHAR columns, as
 * numbers or strings from the settings JSON and the form, and MySQL's
 * collation matches them case-insensitively, so the JS side must too.
 */
export function franchiseKey(id: string | number): string {
  return String(id).trim().toLowerCase()
}

/** Trimmed, blanks dropped, de-duplicated by `franchiseKey`, first spelling kept. */
function uniqueFranchiseIds(entries: ReadonlyArray<string | number>): string[] {
  const seen = new Set<string>()
  const ids: string[] = []
  for (const entry of entries) {
    const id = String(entry).trim()
    const key = franchiseKey(id)
    if (id === "" || seen.has(key)) continue
    seen.add(key)
    ids.push(id)
  }
  return ids
}

/** True once either half of the scope is set. */
export function isScopeActive(scope: CycleScope): boolean {
  return scope.expiryFrom !== null || scope.franchiseIds.length > 0
}

/**
 * Whether a franchise is in scope. `inScopeFranchiseIds` is the scope's list
 * already expanded to every key the franchise may be filed under (see
 * `resolveScopeFranchiseKeys`); an empty scope list admits every franchise.
 * Compared by `franchiseKey`.
 */
export function isFranchiseInScope(
  franchiseId: string | number,
  scope: CycleScope,
  inScopeFranchiseIds: ReadonlySet<string> = resolveScopeFranchiseKeys(scope, [])
): boolean {
  return scope.franchiseIds.length === 0 || inScopeFranchiseIds.has(franchiseKey(franchiseId))
}

/**
 * Whether an outlet is in the pilot scope.
 *
 * An outlet with no expiry date passes the date half: its date is the thing
 * that is unknown, and hiding it would hide exactly the gap the
 * missing-expiry check exists to report. The franchise half still applies.
 */
export function isInCycleScope(
  subscription: Pick<ScopedSubscription, "franchiseId" | "validUntilDate">,
  scope: CycleScope,
  inScopeFranchiseIds?: ReadonlySet<string>
): boolean {
  if (!isFranchiseInScope(subscription.franchiseId, scope, inScopeFranchiseIds)) {
    return false
  }
  if (scope.expiryFrom === null || subscription.validUntilDate === null) {
    return true
  }
  return subscription.validUntilDate.slice(0, 10) >= scope.expiryFrom
}

/**
 * Why the cycle should leave this outlet alone, or null to process it.
 *
 * Reseller billing and a billing hold are checked before the scope, so the
 * reason recorded is the one a person would act on.
 */
export function cycleSkipReason(
  subscription: ScopedSubscription,
  scope: CycleScope,
  inScopeFranchiseIds?: ReadonlySet<string>
): CycleSkipReason | null {
  if (subscription.billedBy === "reseller") {
    return "reseller_billed"
  }
  if (subscription.billingHold) {
    return "billing_hold"
  }
  if (!isInCycleScope(subscription, scope, inScopeFranchiseIds)) {
    return "out_of_scope"
  }
  return null
}

/** Split loaded subscriptions into those the cycle processes and those it skips. */
export function splitForCycle<T extends ScopedSubscription>(
  subscriptions: readonly T[],
  scope: CycleScope,
  inScopeFranchiseIds?: ReadonlySet<string>
): { eligible: T[]; skipped: Array<{ subscription: T; reason: CycleSkipReason }> } {
  const eligible: T[] = []
  const skipped: Array<{ subscription: T; reason: CycleSkipReason }> = []
  for (const subscription of subscriptions) {
    const reason = cycleSkipReason(subscription, scope, inScopeFranchiseIds)
    if (reason) {
      skipped.push({ subscription, reason })
    } else {
      eligible.push(subscription)
    }
  }
  return { eligible, skipped }
}

/**
 * Every franchise key the scope admits: each listed id, plus the other
 * identifier of the same merchant. Staff type the FID they see; subscriptions
 * are keyed by the POS id (`merchants.external_id`), and the two can differ.
 *
 * Matched by `franchiseKey`. The set holds each id both as spelled (trimmed),
 * for SQL `IN` lists, and as its `franchiseKey`, for `isFranchiseInScope`.
 */
export function resolveScopeFranchiseKeys(
  scope: CycleScope,
  merchants: ReadonlyArray<{ externalId: string | number; fid: string | number | null }>
): Set<string> {
  const listed = new Set(scope.franchiseIds.map(franchiseKey).filter(Boolean))
  const keys = new Set<string>()
  const add = (id: string | number): void => {
    const spelled = String(id).trim()
    if (spelled === "") return
    keys.add(spelled)
    keys.add(franchiseKey(spelled))
  }
  scope.franchiseIds.forEach(add)
  for (const merchant of merchants) {
    const fid = merchant.fid === null ? null : franchiseKey(merchant.fid)
    if (listed.has(franchiseKey(merchant.externalId)) || (fid !== null && listed.has(fid))) {
      add(merchant.externalId)
      if (merchant.fid !== null) add(merchant.fid)
    }
  }
  return keys
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"]

/** `2027-02-01` as `1 Feb 2027`. */
export function scopeDateLabel(date: string): string {
  const [year, month, day] = date.split("-").map(Number)
  return `${day} ${MONTHS[month - 1] ?? month} ${year}`
}

/**
 * The scope in one sentence, for the Overview and Actions Required headers,
 * or null when no scope is set.
 *
 * "Pilot scope: outlets expiring from 1 Feb 2027, all franchises"
 */
export function describeCycleScope(scope: CycleScope): string | null {
  if (!isScopeActive(scope)) {
    return null
  }
  const expiry = scope.expiryFrom
    ? `outlets expiring from ${scopeDateLabel(scope.expiryFrom)}`
    : "outlets of any expiry"
  const count = scope.franchiseIds.length
  const franchises =
    count === 0
      ? "all franchises"
      : count <= 5
        ? `${count === 1 ? "franchise" : "franchises"} ${scope.franchiseIds.join(", ")}`
        : `${count} franchises`
  return `Pilot scope: ${expiry}, ${franchises}`
}

export type ScopeFieldError = { field: string; message: string }

/**
 * Validate the two scope settings from the Settings form.
 *
 * The date is `YYYY-MM-DD` or blank (no date limit). Franchise ids arrive as
 * an array or as the text box's comma, space or newline separated string;
 * they are trimmed, de-duplicated and kept in the order typed. Ids are the
 * same shape the renewal module accepts everywhere else: no `|`, at most 120
 * characters.
 */
export function validateScopeInput(
  input: { expiryFrom?: unknown; franchiseIds?: unknown },
  errors: ScopeFieldError[]
): { expiryFrom?: string | null; franchiseIds?: string[] } {
  const out: { expiryFrom?: string | null; franchiseIds?: string[] } = {}

  if (input.expiryFrom !== undefined) {
    const raw = input.expiryFrom
    if (raw === null || (typeof raw === "string" && raw.trim() === "")) {
      out.expiryFrom = null
    } else if (typeof raw === "string" && DATE_PATTERN.test(raw.trim()) && isRealDate(raw.trim())) {
      out.expiryFrom = raw.trim()
    } else {
      errors.push({ field: "cycleScopeExpiryFrom", message: "Use a date, YYYY-MM-DD, or leave it blank." })
    }
  }

  if (input.franchiseIds !== undefined) {
    const raw = input.franchiseIds
    const entries =
      raw === null
        ? []
        : Array.isArray(raw)
          ? raw
          : typeof raw === "string"
            ? raw.split(/[\s,;]+/)
            : undefined
    if (entries === undefined || entries.some((entry) => typeof entry !== "string" && typeof entry !== "number")) {
      errors.push({ field: "cycleScopeFranchiseIds", message: "List franchise ids, separated by commas." })
    } else {
      const ids = uniqueFranchiseIds(entries as Array<string | number>)
      if (ids.some((id) => id.includes("|") || id.length > 120)) {
        errors.push({ field: "cycleScopeFranchiseIds", message: "A franchise id cannot contain | or run past 120 characters." })
      } else if (ids.length > 500) {
        errors.push({ field: "cycleScopeFranchiseIds", message: "Keep the list to 500 franchises or fewer." })
      } else {
        out.franchiseIds = ids
      }
    }
  }

  return out
}

/** Read the stored JSON list defensively: anything unusable is an empty list. */
export function parseScopeFranchiseIds(value: unknown): string[] {
  let raw = value
  if (typeof raw === "string") {
    try {
      raw = JSON.parse(raw)
    } catch {
      return []
    }
  }
  if (!Array.isArray(raw)) {
    return []
  }
  return uniqueFranchiseIds(
    raw.filter((entry): entry is string | number => typeof entry === "string" || typeof entry === "number")
  )
}

function isRealDate(value: string): boolean {
  const [year, month, day] = value.split("-").map(Number)
  const date = new Date(Date.UTC(year, month - 1, day))
  return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day
}

/**
 * Which `missing_valid_until` entries to raise and which to close.
 *
 * `missing` is every active outlet with no expiry date. Raised only for
 * Slurp-billed outlets not on hold, and then:
 *
 *  - no scope: every one, as before the scope existed;
 *  - a scope with a franchise list: only outlets of the listed franchises;
 *  - a scope with a date and no franchise list: none. An outlet with no date
 *    cannot be placed against the date, and raising for every franchise would
 *    swamp the queue during a pilot that was narrowed on purpose.
 *
 * Every open entry not raised again is closed, which covers the date
 * arriving, the outlet being switched off, put on hold, billed by a reseller,
 * or leaving the scope. Entries tied to an invoice belong to post-payment and
 * are never touched.
 */
export function planMissingExpiryEntries<T extends ScopedSubscription & { outletId: string }>(
  missing: readonly T[],
  open: ReadonlyArray<{ id: string; franchiseId: string; outletId: string | null; invoiceId: string | null }>,
  scope: CycleScope,
  inScopeFranchiseIds?: ReadonlySet<string>
): { raise: T[]; resolveIds: string[] } {
  const raise = missing.filter((row) => {
    if (cycleSkipReason(row, UNSCOPED) !== null) {
      return false
    }
    if (!isScopeActive(scope)) {
      return true
    }
    return scope.franchiseIds.length > 0 && isFranchiseInScope(row.franchiseId, scope, inScopeFranchiseIds)
  })
  const outletKey = (franchiseId: string, outletId: string): string => `${franchiseKey(franchiseId)}|${outletId.trim()}`
  const raised = new Set(raise.map((row) => outletKey(row.franchiseId, row.outletId)))
  const resolveIds = open
    .filter((entry) => entry.invoiceId === null)
    .filter((entry) => entry.outletId === null || !raised.has(outletKey(entry.franchiseId, entry.outletId)))
    .map((entry) => entry.id)
  return { raise, resolveIds }
}
