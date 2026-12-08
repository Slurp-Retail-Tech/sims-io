import type { Metadata } from "next"

import { requirePageAccess } from "@/lib/auth-server"
import { evaluateImportAccess, PLANS_MANAGE_KEY } from "@/lib/renewal/book-import-access"
import { defaultPlanByTier } from "@/lib/renewal/book-import-plan"
import { listPlans } from "@/lib/renewal/plans"

import { ImportView } from "./import-view"
import type { CatalogPlan } from "./import-view"

export const metadata: Metadata = {
  title: "Renewal – Import",
}

export default async function RenewalImportPage() {
  const user = await requirePageAccess([PLANS_MANAGE_KEY])
  const plans = await listPlans()
  const catalog: CatalogPlan[] = plans.map((plan) => ({
    id: plan.id,
    name: plan.planName,
    licensePlan: plan.licensePlan,
    priceAnnuallyMinor: plan.priceAnnuallyMinor,
    priceBiAnnuallyMinor: plan.priceBiAnnuallyMinor,
  }))
  return (
    <ImportView
      access={evaluateImportAccess(user)}
      plans={catalog}
      initialPlanByTier={defaultPlanByTier(catalog)}
    />
  )
}
