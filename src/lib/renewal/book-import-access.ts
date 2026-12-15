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
 * - Committing a book with any agreed price over the variance threshold:
 *   the approve-override key as well. The book's price is final, so a
 *   commit approves every imported price, the committer recorded as
 *   approver; without the key such a book is refused, never committed with
 *   prices left pending (`priceApprovalRefusal`).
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
  /** May commit a book whose prices over the variance threshold the commit approves. */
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

/**
 * Why this person cannot commit a book with `overThreshold` agreed prices
 * over the variance threshold, or null when they can. Committing approves
 * them in the committer's name, so it needs the approve-override key.
 */
export function priceApprovalRefusal(overThreshold: number, access: Pick<ImportAccess, "canApprovePrices">): string | null {
  if (overThreshold === 0 || access.canApprovePrices) {
    return null
  }
  return `This book has ${overThreshold} agreed ${overThreshold === 1 ? "price" : "prices"} over the variance threshold. Committing approves them, which needs the Plan Catalog approve-override key. Ask someone who holds it to commit.`
}
