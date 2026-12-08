/**
 * Who may use Renewal -> Import.
 *
 * The import has no key of its own. It writes what four existing keys
 * already govern, so it asks for those keys rather than minting a fifth
 * that would let someone do in bulk what they may not do one at a time:
 *
 * - Opening the page and running a dry run: Plan Catalog manage. The dry run
 *   writes nothing, but it shows every outlet's price and PIC changes, which
 *   is what a plan manager already sees.
 * - Committing: all four of Plan Catalog manage (plan assignments and agreed
 *   prices), Billing Profiles manage (billing profiles), Subscriptions manage
 *   (renewal PICs and the outlet's billing flags) and Contacts (creating
 *   contacts). The last two together are exactly what designating a renewal
 *   PIC needs (`designation-access.ts`).
 * - Approving imported prices on commit: the approve-override key as well.
 *   The approver recorded is the person committing.
 *
 * `evaluateApiAccess` ORs the paths it is given, so the AND is spelled out.
 * Pure, so the matrix is unit-tested.
 */

import { evaluateApiAccess } from "../api-access.ts"
import type { ApiAuthUser } from "../api-access.ts"

export const IMPORT_PAGE_PATH = "/renewal-retention/import"
export const PLANS_MANAGE_KEY = "/renewal-retention/plans/manage"
export const PLANS_APPROVE_KEY = "/renewal-retention/plans/approve-override"

const COMMIT_KEYS: ReadonlyArray<{ path: string; label: string }> = [
  { path: PLANS_MANAGE_KEY, label: "Plan Catalog — manage" },
  { path: "/renewal-retention/billing-profiles/manage", label: "Billing Profiles — import and edit" },
  { path: "/renewal-retention/subscriptions/manage", label: "Subscriptions — manage and designate renewal PIC" },
  { path: "/contacts", label: "Contacts" },
]

export type ImportAccess = {
  canDryRun: boolean
  canCommit: boolean
  /** The keys a person lacks for commit, by their User Management label. */
  missingForCommit: string[]
  canApprovePrices: boolean
}

function holds(user: Pick<ApiAuthUser, "role" | "pageAccess">, path: string): boolean {
  return evaluateApiAccess(user, { allowedPaths: [path] }).allowed
}

export function evaluateImportAccess(user: Pick<ApiAuthUser, "role" | "pageAccess">): ImportAccess {
  const missingForCommit = COMMIT_KEYS.filter((key) => !holds(user, key.path)).map((key) => key.label)
  const canCommit = missingForCommit.length === 0
  return {
    canDryRun: holds(user, PLANS_MANAGE_KEY),
    canCommit,
    missingForCommit,
    canApprovePrices: canCommit && holds(user, PLANS_APPROVE_KEY),
  }
}
