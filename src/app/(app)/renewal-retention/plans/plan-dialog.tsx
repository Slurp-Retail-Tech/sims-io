"use client"

import * as React from "react"
import { AlertCircle } from "lucide-react"

import { Button } from "@/components/ui/button"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { Textarea } from "@/components/ui/textarea"

import { minorToInput } from "./format"
import type { FieldError, Plan } from "./types"

type PlanDialogProps = {
  open: boolean
  onOpenChange: (open: boolean) => void
  /** Null when creating. */
  plan: Plan | null
  /**
   * Licences already in the catalog, offered as suggestions. When omitted the
   * dialog reads them from the catalog itself when it opens.
   */
  licenceSuggestions?: string[]
  onSaved: () => void
}

/** Distinct licences, compared case-insensitively, first spelling kept, sorted. */
function distinctLicences(values: readonly string[]): string[] {
  const seen = new Map<string, string>()
  for (const value of values) {
    const trimmed = value.trim()
    // The import's comparison (`normalizeLicence`): letters and digits of any script.
    const key = trimmed.normalize("NFKC").toLowerCase().normalize("NFKC").replace(/[^\p{L}\p{N}]/gu, "")
    if (key && !seen.has(key)) seen.set(key, trimmed)
  }
  return [...seen.values()].sort((left, right) => left.localeCompare(right))
}

type FormState = {
  planCode: string
  planName: string
  licensePlan: string
  priceAnnually: string
  priceBiAnnually: string
  description: string
  isActive: boolean
}

function emptyForm(): FormState {
  return {
    planCode: "",
    planName: "",
    licensePlan: "",
    priceAnnually: "",
    priceBiAnnually: "",
    description: "",
    isActive: true,
  }
}

function formFromPlan(plan: Plan): FormState {
  return {
    planCode: plan.planCode,
    planName: plan.planName,
    licensePlan: plan.licensePlan,
    priceAnnually: minorToInput(plan.priceAnnuallyMinor),
    priceBiAnnually: minorToInput(plan.priceBiAnnuallyMinor),
    description: plan.description ?? "",
    isActive: plan.isActive,
  }
}

/**
 * Create or edit a plan.
 *
 * Leaving a term's price empty is deliberate and supported: the renewal page
 * then offers only the term that has a price. The form says so rather than
 * treating a blank as an error, because a plan sold only annually is normal.
 */
export function PlanDialog({
  open,
  onOpenChange,
  plan,
  licenceSuggestions,
  onSaved,
}: PlanDialogProps) {
  const [form, setForm] = React.useState<FormState>(emptyForm)
  const [fetchedLicences, setFetchedLicences] = React.useState<string[]>([])
  const [errors, setErrors] = React.useState<FieldError[]>([])
  const [generalError, setGeneralError] = React.useState<string | null>(null)
  const [saving, setSaving] = React.useState(false)

  // Reset whenever the dialog opens, so a cancelled edit never leaks into the
  // next one.
  React.useEffect(() => {
    if (open) {
      setForm(plan ? formFromPlan(plan) : emptyForm())
      setErrors([])
      setGeneralError(null)
    }
  }, [open, plan])

  // Suggestions are a convenience: when the caller has no catalog to hand,
  // read it once per opening, and show none if that fails.
  React.useEffect(() => {
    if (!open || licenceSuggestions) return
    let cancelled = false
    fetch("/api/renewals/plans?includeInactive=true", { cache: "no-store" })
      .then((response) => (response.ok ? response.json() : null))
      .then((payload: { plans?: Array<{ licensePlan: string }> } | null) => {
        if (!cancelled && payload?.plans) {
          setFetchedLicences(payload.plans.map((entry) => entry.licensePlan))
        }
      })
      .catch(() => undefined)
    return () => {
      cancelled = true
    }
  }, [open, licenceSuggestions])

  const licences = React.useMemo(
    () => distinctLicences(licenceSuggestions ?? fetchedLicences),
    [licenceSuggestions, fetchedLicences]
  )

  const errorFor = (field: string) =>
    errors.find((error) => error.field === field)?.message ?? null

  async function handleSubmit(event: React.FormEvent) {
    event.preventDefault()
    setSaving(true)
    setErrors([])
    setGeneralError(null)

    try {
      const response = await fetch(
        plan ? `/api/renewals/plans/${plan.id}` : "/api/renewals/plans",
        {
          method: plan ? "PATCH" : "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            planCode: form.planCode,
            planName: form.planName,
            licensePlan: form.licensePlan,
            priceAnnually: form.priceAnnually,
            priceBiAnnually: form.priceBiAnnually,
            description: form.description,
            isActive: form.isActive,
          }),
        }
      )

      const payload = (await response.json().catch(() => null)) as {
        error?: string
        errors?: FieldError[]
      } | null

      if (!response.ok) {
        setErrors(payload?.errors ?? [])
        setGeneralError(
          payload?.errors?.length ? null : payload?.error ?? "Unable to save the plan."
        )
        return
      }

      onSaved()
      onOpenChange(false)
    } catch {
      setGeneralError("Unable to reach the server. Try again.")
    } finally {
      setSaving(false)
    }
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-lg">
        <form onSubmit={handleSubmit}>
          <DialogHeader>
            <DialogTitle>{plan ? "Edit plan" : "New plan"}</DialogTitle>
            <DialogDescription>
              A plan is priced once and assigned to any number of outlets or
              franchises.
            </DialogDescription>
          </DialogHeader>

          <div className="grid gap-4 py-4">
            {generalError ? (
              <p
                role="alert"
                className="text-destructive flex items-center gap-2 text-sm"
              >
                <AlertCircle className="size-4 shrink-0" />
                {generalError}
              </p>
            ) : null}

            <div className="grid grid-cols-2 gap-4">
              <div className="grid gap-2">
                <Label htmlFor="planCode">Plan code</Label>
                <Input
                  id="planCode"
                  value={form.planCode}
                  onChange={(event) =>
                    setForm((current) => ({
                      ...current,
                      planCode: event.target.value,
                    }))
                  }
                  placeholder="ESS-STD"
                  aria-invalid={Boolean(errorFor("planCode"))}
                />
                {errorFor("planCode") ? (
                  <p className="text-destructive text-xs">{errorFor("planCode")}</p>
                ) : null}
              </div>

              <div className="grid gap-2">
                <Label htmlFor="licensePlan">Licence</Label>
                <Input
                  id="licensePlan"
                  list="plan-licence-suggestions"
                  value={form.licensePlan}
                  maxLength={40}
                  onChange={(event) =>
                    setForm((current) => ({
                      ...current,
                      licensePlan: event.target.value,
                    }))
                  }
                  placeholder="PREMIUM"
                  autoComplete="off"
                  aria-invalid={Boolean(errorFor("licensePlan"))}
                  aria-describedby="licensePlan-help"
                />
                <datalist id="plan-licence-suggestions">
                  {licences.map((licence) => (
                    <option key={licence} value={licence} />
                  ))}
                </datalist>
                {errorFor("licensePlan") ? (
                  <p className="text-destructive text-xs">{errorFor("licensePlan")}</p>
                ) : null}
              </div>
            </div>

            <p id="licensePlan-help" className="text-muted-foreground -mt-2 text-xs">
              The licence is the renewal book&apos;s Licence Plan for this plan and
              is printed on its documents as &ldquo;SLURP! &lt;LICENCE&gt; LICENSE
              RENEWAL&rdquo;. Plans may share a licence (e.g. two PLUS plans at
              different prices); the import picks the one whose price matches.
            </p>

            <div className="grid gap-2">
              <Label htmlFor="planName">Plan name</Label>
              <Input
                id="planName"
                value={form.planName}
                onChange={(event) =>
                  setForm((current) => ({
                    ...current,
                    planName: event.target.value,
                  }))
                }
                placeholder="Essential Standard"
                aria-invalid={Boolean(errorFor("planName"))}
              />
              {errorFor("planName") ? (
                <p className="text-destructive text-xs">{errorFor("planName")}</p>
              ) : null}
            </div>

            <div className="grid grid-cols-2 gap-4">
              <div className="grid gap-2">
                <Label htmlFor="priceAnnually">1 year (RM)</Label>
                <Input
                  id="priceAnnually"
                  inputMode="decimal"
                  value={form.priceAnnually}
                  onChange={(event) =>
                    setForm((current) => ({
                      ...current,
                      priceAnnually: event.target.value,
                    }))
                  }
                  placeholder="1200.00"
                  aria-invalid={Boolean(errorFor("priceAnnually"))}
                />
                {errorFor("priceAnnually") ? (
                  <p className="text-destructive text-xs">
                    {errorFor("priceAnnually")}
                  </p>
                ) : null}
              </div>

              <div className="grid gap-2">
                <Label htmlFor="priceBiAnnually">6 months (RM)</Label>
                <Input
                  id="priceBiAnnually"
                  inputMode="decimal"
                  value={form.priceBiAnnually}
                  onChange={(event) =>
                    setForm((current) => ({
                      ...current,
                      priceBiAnnually: event.target.value,
                    }))
                  }
                  placeholder="700.00"
                  aria-invalid={Boolean(errorFor("priceBiAnnually"))}
                />
                {errorFor("priceBiAnnually") ? (
                  <p className="text-destructive text-xs">
                    {errorFor("priceBiAnnually")}
                  </p>
                ) : null}
              </div>
            </div>

            <p className="text-muted-foreground text-xs">
              Leave a term blank to stop offering it. Merchants on this plan then
              only see the term that has a price.
            </p>

            <div className="grid gap-2">
              <Label htmlFor="description">Description</Label>
              <Textarea
                id="description"
                value={form.description}
                onChange={(event) =>
                  setForm((current) => ({
                    ...current,
                    description: event.target.value,
                  }))
                }
                rows={2}
              />
            </div>

            <label className="flex items-center gap-2 text-sm">
              <input
                type="checkbox"
                className="size-4"
                checked={form.isActive}
                onChange={(event) =>
                  setForm((current) => ({
                    ...current,
                    isActive: event.target.checked,
                  }))
                }
              />
              Available for new assignments
            </label>
          </div>

          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              onClick={() => onOpenChange(false)}
              disabled={saving}
            >
              Cancel
            </Button>
            <Button type="submit" disabled={saving}>
              {saving ? "Saving…" : plan ? "Save plan" : "Create plan"}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  )
}
