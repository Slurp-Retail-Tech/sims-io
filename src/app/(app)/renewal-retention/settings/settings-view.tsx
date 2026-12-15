"use client"

import * as React from "react"
import { X } from "lucide-react"

import { Button } from "@/components/ui/button"
import { Checkbox } from "@/components/ui/checkbox"
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card"
import { Input } from "@/components/ui/input"
import { Textarea } from "@/components/ui/textarea"
import { useToast } from "@/components/toast-provider"
import type { SellerBlock } from "@/lib/renewal/seller"
import { describeCycleScope } from "@/lib/renewal/cycle-scope"
import { buildSettingsTimeline } from "@/lib/renewal/settings-timeline"
import type { SettingsTimeline } from "@/lib/renewal/settings-timeline"
import { cn } from "@/lib/utils"

import { PageHeader } from "../ui"
import { DocumentPreview } from "./document-preview"

type Settings = {
  reminderOffsets: number[]
  readinessWindowDays: number
  defaultBillingPlan: "annually" | "bi_annually"
  taxRatePercent: number
  overrideVarianceThresholdPct: number
  graceWindowDays: number
  dispatchEnabled: boolean
  sendWindowStart: string
  sendWindowEnd: string
  sessionExpiryMinutes: number
  maxSessionRetries: number
  receiptPollCeilingSeconds: number
  respondioWhatsappChannelId: string | null
  whatsappV3TemplatesEnabled: boolean
  bukkuDescriptionFormat: string | null
  bukkuAccountCode: string | null
  bukkuTaxCode: string | null
  bukkuClassificationCode: string | null
  sellerName: string | null
  sellerRegistrationNo: string | null
  sellerAddress: string | null
  sellerContact: string | null
  paymentTerm: string | null
  bankTransferRemarks: string | null
  defaultSalesAgent: string | null
  cycleScopeExpiryFrom: string | null
  cycleScopeFranchiseIds: string[]
  proformaNumberPrefix: string
  quotationNumberPrefix: string
  taxInvoiceNumberPrefix: string
  posClosedStatuses: string[]
  updatedAt: string | null
}

/** The cadence agreed for the pilot: reminders at T-30, 15, 5 and 1, checked from 45 days out. */
const PILOT_CADENCE = { offsets: [30, 15, 5, 1], readinessWindowDays: 45 }

type Draft = {
  readinessWindowDays: string
  taxRatePercent: string
  overrideVarianceThresholdPct: string
  graceWindowDays: string
  defaultBillingPlan: "annually" | "bi_annually"
  sendWindowStart: string
  sendWindowEnd: string
  sessionExpiryMinutes: string
  receiptPollCeilingSeconds: string
  maxSessionRetries: string
  respondioWhatsappChannelId: string
  bukkuDescriptionFormat: string
  bukkuAccountCode: string
  bukkuTaxCode: string
  bukkuClassificationCode: string
  sellerName: string
  sellerRegistrationNo: string
  sellerAddress: string
  sellerContact: string
  paymentTerm: string
  bankTransferRemarks: string
  defaultSalesAgent: string
  cycleScopeExpiryFrom: string
  cycleScopeFranchiseIds: string
  proformaNumberPrefix: string
  quotationNumberPrefix: string
  taxInvoiceNumberPrefix: string
  posClosedStatuses: string
}

function toDraft(settings: Settings): Draft {
  return {
    readinessWindowDays: String(settings.readinessWindowDays),
    taxRatePercent: String(settings.taxRatePercent),
    overrideVarianceThresholdPct: String(settings.overrideVarianceThresholdPct),
    graceWindowDays: String(settings.graceWindowDays),
    defaultBillingPlan: settings.defaultBillingPlan,
    sendWindowStart: settings.sendWindowStart.slice(0, 5),
    sendWindowEnd: settings.sendWindowEnd.slice(0, 5),
    sessionExpiryMinutes: String(settings.sessionExpiryMinutes),
    receiptPollCeilingSeconds: String(settings.receiptPollCeilingSeconds),
    maxSessionRetries: String(settings.maxSessionRetries),
    respondioWhatsappChannelId: settings.respondioWhatsappChannelId ?? "",
    bukkuDescriptionFormat: settings.bukkuDescriptionFormat ?? "",
    bukkuAccountCode: settings.bukkuAccountCode ?? "",
    bukkuTaxCode: settings.bukkuTaxCode ?? "",
    bukkuClassificationCode: settings.bukkuClassificationCode ?? "",
    sellerName: settings.sellerName ?? "",
    sellerRegistrationNo: settings.sellerRegistrationNo ?? "",
    sellerAddress: settings.sellerAddress ?? "",
    sellerContact: settings.sellerContact ?? "",
    paymentTerm: settings.paymentTerm ?? "",
    bankTransferRemarks: settings.bankTransferRemarks ?? "",
    defaultSalesAgent: settings.defaultSalesAgent ?? "",
    cycleScopeExpiryFrom: settings.cycleScopeExpiryFrom ?? "",
    cycleScopeFranchiseIds: settings.cycleScopeFranchiseIds.join(", "),
    proformaNumberPrefix: settings.proformaNumberPrefix,
    quotationNumberPrefix: settings.quotationNumberPrefix,
    taxInvoiceNumberPrefix: settings.taxInvoiceNumberPrefix,
    posClosedStatuses: settings.posClosedStatuses.join(", "),
  }
}

/**
 * Renewal Settings, to the design: the kill switch first, then cadence and
 * dispatch, then pricing, tax and grace.
 *
 * The kill switch saves on its own click. Everything else is a form with one
 * Save, so a half-edited page never reaches the database.
 */
export function SettingsView({ canManage }: { canManage: boolean }) {
  const { showToast } = useToast()
  const [settings, setSettings] = React.useState<Settings | null>(null)
  const [sellerFallback, setSellerFallback] = React.useState<SellerBlock>({ name: "Slurp", lines: [] })
  const [draft, setDraft] = React.useState<Draft | null>(null)
  const [offsets, setOffsets] = React.useState<number[]>([])
  const [newOffset, setNewOffset] = React.useState("")
  const [loading, setLoading] = React.useState(true)
  const [error, setError] = React.useState<string | null>(null)
  const [fieldErrors, setFieldErrors] = React.useState<Record<string, string>>({})
  const [saving, setSaving] = React.useState(false)
  const [toggling, setToggling] = React.useState(false)
  const [switchingTemplates, setSwitchingTemplates] = React.useState(false)

  const load = React.useCallback(async () => {
    setLoading(true)
    setError(null)
    try {
      const response = await fetch("/api/renewals/settings", { cache: "no-store" })
      if (!response.ok) {
        throw new Error("Unable to load the settings.")
      }
      const payload = (await response.json()) as { settings: Settings; sellerFallback?: SellerBlock }
      setSettings(payload.settings)
      if (payload.sellerFallback) {
        setSellerFallback(payload.sellerFallback)
      }
      setDraft(toDraft(payload.settings))
      setOffsets(payload.settings.reminderOffsets)
    } catch (loadError) {
      setError(loadError instanceof Error ? loadError.message : "Unable to load the settings.")
    } finally {
      setLoading(false)
    }
  }, [])

  React.useEffect(() => {
    void load()
  }, [load])

  async function patch(body: Record<string, unknown>): Promise<boolean> {
    const response = await fetch("/api/renewals/settings", {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    })
    const payload = (await response.json().catch(() => ({}))) as {
      settings?: Settings
      error?: string
      errors?: Array<{ field: string; message: string }>
    }
    if (!response.ok) {
      const map: Record<string, string> = {}
      for (const entry of payload.errors ?? []) {
        map[entry.field] = entry.message
      }
      setFieldErrors(map)
      showToast(payload.error ?? "Unable to save the settings.", "error")
      return false
    }
    if (payload.settings) {
      setSettings(payload.settings)
      setDraft(toDraft(payload.settings))
      setOffsets(payload.settings.reminderOffsets)
    }
    setFieldErrors({})
    return true
  }

  async function toggleDispatch() {
    if (!settings) return
    setToggling(true)
    try {
      const ok = await patch({ dispatchEnabled: !settings.dispatchEnabled })
      if (ok) {
        showToast(settings.dispatchEnabled ? "Outbound dispatch paused." : "Outbound dispatch resumed.", "success")
      }
    } catch {
      showToast("Unable to reach the server. Try again.", "error")
    } finally {
      setToggling(false)
    }
  }

  async function toggleV3Templates(next: boolean) {
    setSwitchingTemplates(true)
    try {
      const ok = await patch({ whatsappV3TemplatesEnabled: next })
      if (ok) {
        showToast(next ? "Reminders now use the _v3 WhatsApp templates." : "Reminders are back on the _v2 WhatsApp templates.", "success")
      }
    } catch {
      showToast("Unable to reach the server. Try again.", "error")
    } finally {
      setSwitchingTemplates(false)
    }
  }

  async function save() {
    if (!draft) return
    setSaving(true)
    try {
      const ok = await patch({
        reminderOffsets: offsets,
        readinessWindowDays: draft.readinessWindowDays,
        taxRatePercent: draft.taxRatePercent,
        overrideVarianceThresholdPct: draft.overrideVarianceThresholdPct,
        graceWindowDays: draft.graceWindowDays,
        defaultBillingPlan: draft.defaultBillingPlan,
        sendWindowStart: draft.sendWindowStart,
        sendWindowEnd: draft.sendWindowEnd,
        sessionExpiryMinutes: draft.sessionExpiryMinutes,
        receiptPollCeilingSeconds: draft.receiptPollCeilingSeconds,
        maxSessionRetries: draft.maxSessionRetries,
        respondioWhatsappChannelId: draft.respondioWhatsappChannelId,
        bukkuDescriptionFormat: draft.bukkuDescriptionFormat,
        bukkuAccountCode: draft.bukkuAccountCode,
        bukkuTaxCode: draft.bukkuTaxCode,
        bukkuClassificationCode: draft.bukkuClassificationCode,
        sellerName: draft.sellerName,
        sellerRegistrationNo: draft.sellerRegistrationNo,
        sellerAddress: draft.sellerAddress,
        sellerContact: draft.sellerContact,
        paymentTerm: draft.paymentTerm,
        bankTransferRemarks: draft.bankTransferRemarks,
        defaultSalesAgent: draft.defaultSalesAgent,
        cycleScopeExpiryFrom: draft.cycleScopeExpiryFrom,
        cycleScopeFranchiseIds: draft.cycleScopeFranchiseIds,
        proformaNumberPrefix: draft.proformaNumberPrefix,
        quotationNumberPrefix: draft.quotationNumberPrefix,
        taxInvoiceNumberPrefix: draft.taxInvoiceNumberPrefix,
        posClosedStatuses: draft.posClosedStatuses,
      })
      if (ok) {
        showToast("Settings saved.", "success")
      }
    } catch {
      showToast("Unable to reach the server. Try again.", "error")
    } finally {
      setSaving(false)
    }
  }

  function addOffset() {
    const value = Number(newOffset.trim())
    if (!Number.isInteger(value) || value < 0 || value > 365) {
      setFieldErrors((current) => ({ ...current, reminderOffsets: "Offsets are whole days, 0 to 365." }))
      return
    }
    setOffsets((current) => [...new Set([...current, value])].sort((a, b) => b - a))
    setNewOffset("")
    setFieldErrors((current) => ({ ...current, reminderOffsets: "" }))
  }

  if (loading) {
    return <p className="text-muted-foreground text-sm">Loading settings…</p>
  }
  if (error || !settings || !draft) {
    return (
      <div>
        <p className="text-destructive text-sm">{error ?? "Unable to load the settings."}</p>
        <Button size="sm" variant="outline" className="mt-3" onClick={() => void load()}>
          Try again
        </Button>
      </div>
    )
  }

  const field = (key: keyof Draft, label: string, hint: string, extra?: React.InputHTMLAttributes<HTMLInputElement>) => (
    <div className="flex items-center justify-between gap-4 border-b pb-2.5">
      <span className="flex min-w-0 flex-col">
        <span className="text-sm">{label}</span>
        <span className="text-muted-foreground text-xs text-pretty">{hint}</span>
        {fieldErrors[key] ? <span className="text-destructive text-xs">{fieldErrors[key]}</span> : null}
      </span>
      <Input
        className="h-8 w-32 shrink-0 text-right tabular-nums"
        value={draft[key]}
        onChange={(event) => setDraft((current) => (current ? { ...current, [key]: event.target.value } : current))}
        disabled={!canManage}
        aria-invalid={Boolean(fieldErrors[key])}
        {...extra}
      />
    </div>
  )

  return (
    <div className="animate-in fade-in slide-in-from-bottom-2 flex flex-col gap-5">
      <PageHeader
        title="Renewal Settings"
        description="Cadence, readiness window, dispatch window, tax, grace window and price-approval threshold. Changes need the settings manage key."
      />

      <div
        className={cn(
          "flex items-start gap-4 rounded-[calc(var(--radius)+2px)] border px-5 py-4",
          settings.dispatchEnabled ? "bg-card" : "border-amber-500/40 bg-amber-500/10"
        )}
      >
        <div className="flex min-w-0 flex-1 flex-col gap-1">
          <span className={cn("text-[0.9375rem] font-semibold", !settings.dispatchEnabled && "text-amber-800 dark:text-amber-200")}>
            {settings.dispatchEnabled ? "Outbound dispatch is on" : "Outbound dispatch is paused"}
          </span>
          <span className="text-muted-foreground text-[0.8125rem] text-pretty">
            Invoices, PDFs and renewal links are generated either way. The switch suspends every outbound WhatsApp
            and email, the payer&apos;s receipt email included. Anything held back goes out when dispatch resumes.
          </span>
        </div>
        {canManage ? (
          <Button variant={settings.dispatchEnabled ? "outline" : "default"} size="sm" disabled={toggling} onClick={() => void toggleDispatch()}>
            {toggling ? "Saving…" : settings.dispatchEnabled ? "Pause dispatch" : "Resume dispatch"}
          </Button>
        ) : null}
      </div>

      <TimelineCard
        timeline={buildSettingsTimeline({
          readinessWindowDays: Number(draft.readinessWindowDays),
          reminderOffsets: offsets,
          graceWindowDays: Number(draft.graceWindowDays),
        })}
      />

      <div className="grid items-start gap-6 [grid-template-columns:repeat(auto-fit,minmax(min(100%,320px),1fr))]">
        <Card>
          <CardHeader>
            <CardTitle className="text-base">Cadence and dispatch</CardTitle>
            <CardDescription>The cadence ends at T-1. There is no post-expiry chase.</CardDescription>
          </CardHeader>
          <CardContent>
            <div className="flex flex-col gap-3.5">
              <div>
                <div className="text-muted-foreground mb-1.5 text-xs">Reminder offsets before expiry</div>
                <div className="flex flex-wrap items-center gap-1.5">
                  {offsets.map((offset) => (
                    <span key={offset} className="inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-[0.8125rem]">
                      T-{offset}
                      {canManage ? (
                        <button
                          type="button"
                          aria-label={`Remove T-${offset}`}
                          className="text-muted-foreground hover:text-foreground"
                          onClick={() => setOffsets((current) => current.filter((entry) => entry !== offset))}
                        >
                          <X className="size-3" />
                        </button>
                      ) : null}
                    </span>
                  ))}
                  {canManage ? (
                    <span className="inline-flex items-center gap-1">
                      <Input
                        className="h-7 w-16 text-xs"
                        inputMode="numeric"
                        placeholder="days"
                        value={newOffset}
                        onChange={(event) => setNewOffset(event.target.value)}
                        onKeyDown={(event) => {
                          if (event.key === "Enter") {
                            event.preventDefault()
                            addOffset()
                          }
                        }}
                      />
                      <Button variant="outline" size="sm" className="h-7 px-2 text-xs" onClick={addOffset}>
                        Add offset
                      </Button>
                    </span>
                  ) : null}
                </div>
                {fieldErrors.reminderOffsets ? <p className="text-destructive mt-1 text-xs">{fieldErrors.reminderOffsets}</p> : null}
                {canManage ? (
                  <button
                    type="button"
                    className="text-primary mt-1.5 text-xs hover:underline"
                    onClick={() => {
                      setOffsets([...PILOT_CADENCE.offsets])
                      setDraft({ ...draft, readinessWindowDays: String(PILOT_CADENCE.readinessWindowDays) })
                    }}
                  >
                    Use the pilot cadence: T-30, T-15, T-5, T-1, checked from 45 days out
                  </button>
                ) : null}
              </div>
              {field("readinessWindowDays", "Readiness window", "Days ahead the nightly run checks plan and PIC without invoicing. At least the furthest offset", { inputMode: "numeric" })}
              <div className="flex items-center justify-between gap-4 border-b pb-2.5">
                <span className="flex min-w-0 flex-col">
                  <span className="text-sm">Send window</span>
                  <span className="text-muted-foreground text-xs">Dispatches outside the window defer to the next one, Kuala Lumpur time</span>
                  {fieldErrors.sendWindowStart || fieldErrors.sendWindowEnd ? (
                    <span className="text-destructive text-xs">{fieldErrors.sendWindowStart ?? fieldErrors.sendWindowEnd}</span>
                  ) : null}
                </span>
                <span className="flex shrink-0 items-center gap-1">
                  <Input type="time" className="h-8 w-28" value={draft.sendWindowStart} disabled={!canManage} onChange={(event) => setDraft({ ...draft, sendWindowStart: event.target.value })} />
                  <span className="text-muted-foreground text-xs">to</span>
                  <Input type="time" className="h-8 w-28" value={draft.sendWindowEnd} disabled={!canManage} onChange={(event) => setDraft({ ...draft, sendWindowEnd: event.target.value })} />
                </span>
              </div>
              {field("respondioWhatsappChannelId", "WhatsApp channel id", "Respond.io channel used for every template send; blank falls back to the environment", { className: "h-8 w-40 shrink-0" })}
              <label htmlFor="whatsappV3TemplatesEnabled" className="flex items-center justify-between gap-4 border-b pb-2.5">
                <span className="flex min-w-0 flex-col">
                  <span className="text-sm">Use the term-neutral WhatsApp reminders (_v3)</span>
                  <span className="text-muted-foreground text-xs text-pretty">
                    Turn on only after Meta has approved renewal_reminder_first_v3 and renewal_reminder_second_v3. While
                    off, the approved _v2 reminders are used, and an invoice whose agreed price covers one term only gets
                    those two reminders by email only, because _v2 offers a 1-year or 6-month choice.
                  </span>
                </span>
                <Checkbox
                  id="whatsappV3TemplatesEnabled"
                  checked={settings.whatsappV3TemplatesEnabled}
                  disabled={!canManage || switchingTemplates}
                  onCheckedChange={(checked) => void toggleV3Templates(checked === true)}
                />
              </label>
              {field("maxSessionRetries", "Max session retries", "Failed payment session attempts before the renewal PIC is notified", { inputMode: "numeric" })}
            </div>
          </CardContent>
        </Card>

        <Card>
          <CardHeader>
            <CardTitle className="text-base">Pricing, tax and grace</CardTitle>
            <CardDescription>Tax is exclusive. At 0% the tax line is suppressed on every document.</CardDescription>
          </CardHeader>
          <CardContent>
            <div className="flex flex-col gap-3.5">
              {field("taxRatePercent", "Tax rate (%)", "Exclusive. Slurp is not SST-registered, so the line is suppressed at 0", { inputMode: "decimal" })}
              {field("overrideVarianceThresholdPct", "Price-approval threshold (%)", "An agreed or one-off price further than this from catalog, up or down, needs approval", { inputMode: "decimal" })}
              {field("graceWindowDays", "Grace window after expiry (days)", "The link stays payable; a payment inside it still renews from the original expiry", { inputMode: "numeric" })}
              <div className="flex items-center justify-between gap-4 border-b pb-2.5">
                <span className="flex min-w-0 flex-col">
                  <span className="text-sm">Default billing term</span>
                  <span className="text-muted-foreground text-xs">The term the nightly job prices the proforma at</span>
                </span>
                <div className="flex shrink-0 gap-1">
                  {(["annually", "bi_annually"] as const).map((term) => (
                    <button
                      key={term}
                      type="button"
                      disabled={!canManage}
                      aria-pressed={draft.defaultBillingPlan === term}
                      onClick={() => setDraft({ ...draft, defaultBillingPlan: term })}
                      className={cn(
                        "rounded-full border px-3 py-1 text-xs font-medium",
                        draft.defaultBillingPlan === term ? "border-primary bg-primary text-primary-foreground" : "text-muted-foreground"
                      )}
                    >
                      {term === "annually" ? "1 year" : "6 months"}
                    </button>
                  ))}
                </div>
              </div>
              {field("sessionExpiryMinutes", "Payment session expiry (minutes)", "CommercePay expiredInMinutes. 1440 is a day", { inputMode: "numeric" })}
              {field("receiptPollCeilingSeconds", "Receipt page wait (seconds)", "How long the page waits for the payment to confirm before promising the documents by email. 10 to 600", { inputMode: "numeric" })}
              {field("bukkuDescriptionFormat", "Bukku line description", "Blank uses the document heading and period. Or compose from {heading}, {plan}, {outlet} and {period}", { className: "h-8 w-44 shrink-0" })}
              {field("bukkuAccountCode", "Bukku income account", "The account code every exported line is booked to. Bukku requires one", { className: "h-8 w-28 shrink-0" })}
              {field("bukkuTaxCode", "Bukku tax code", "Named on lines only while the tax rate is above 0", { className: "h-8 w-28 shrink-0" })}
              {field("bukkuClassificationCode", "MyInvois classification", "Classification code on every line, e.g. 022 for Others", { className: "h-8 w-28 shrink-0" })}
              {canManage ? (
                <Button size="sm" className="self-start" disabled={saving} onClick={() => void save()}>
                  {saving ? "Saving…" : "Save settings"}
                </Button>
              ) : null}
              {settings.updatedAt ? (
                <p className="text-muted-foreground text-xs">Last saved {settings.updatedAt.slice(0, 16).replace("T", " ")} UTC</p>
              ) : null}
            </div>
          </CardContent>
        </Card>
      </div>

      <PilotScopeCard
        draft={draft}
        setDraft={setDraft}
        fieldErrors={fieldErrors}
        canManage={canManage}
        saving={saving}
        onSave={() => void save()}
      />

      <Card>
        <CardHeader>
          <CardTitle className="text-base">Company details on documents</CardTitle>
          <CardDescription className="text-pretty">
            Printed at the top of every proforma, tax invoice and receipt, and on the merchant&rsquo;s renewal page.
            Documents already issued keep the details they were printed with; an open proforma can be re-printed
            from its invoice page.
          </CardDescription>
        </CardHeader>
        <CardContent>
          <div className="grid gap-5 [grid-template-columns:repeat(auto-fit,minmax(min(100%,300px),1fr))]">
            <div className="flex flex-col gap-3.5">
              <SellerField
                label="Company name"
                hint="The legal entity, as it should appear on a tax invoice"
                error={fieldErrors.sellerName}
              >
                <Input
                  value={draft.sellerName}
                  onChange={(event) => setDraft({ ...draft, sellerName: event.target.value })}
                  placeholder="Slurp Retail Tech Sdn Bhd"
                  disabled={!canManage}
                  maxLength={255}
                />
              </SellerField>
              <SellerField
                label="Registration number"
                hint="Printed as “Reg No:” beneath the name"
                error={fieldErrors.sellerRegistrationNo}
              >
                <Input
                  value={draft.sellerRegistrationNo}
                  onChange={(event) => setDraft({ ...draft, sellerRegistrationNo: event.target.value })}
                  placeholder="202101045205 / 1445505-V"
                  disabled={!canManage}
                  maxLength={120}
                />
              </SellerField>
            </div>
            <div className="flex flex-col gap-3.5">
              <SellerField
                label="Address"
                hint="One line per printed line, up to 6. Long lines wrap on the document."
                error={fieldErrors.sellerAddress}
              >
                <Textarea
                  rows={4}
                  value={draft.sellerAddress}
                  onChange={(event) => setDraft({ ...draft, sellerAddress: event.target.value })}
                  placeholder={"Unit 807A, Kompleks Diamond, Bangi Business Park\nJalan Medan Bangi, Off Persiaran Bandar\n43650 Bandar Baru Bangi, Selangor, Malaysia"}
                  disabled={!canManage}
                />
              </SellerField>
              <SellerField
                label="Contact"
                hint="Phone, email, website. One per line, up to 4."
                error={fieldErrors.sellerContact}
              >
                <Textarea
                  rows={3}
                  value={draft.sellerContact}
                  onChange={(event) => setDraft({ ...draft, sellerContact: event.target.value })}
                  placeholder={"60387442331\nhello@getslurp.com\ngetslurp.com"}
                  disabled={!canManage}
                />
              </SellerField>
            </div>
          </div>
          <div className="mt-5 grid gap-5 border-t pt-5 [grid-template-columns:repeat(auto-fit,minmax(min(100%,300px),1fr))]">
            <div className="flex flex-col gap-3.5">
              <SellerField
                label="Payment term"
                hint="Printed in the document's details, e.g. NET30. Blank prints no row."
                error={fieldErrors.paymentTerm}
              >
                <Input
                  value={draft.paymentTerm}
                  onChange={(event) => setDraft({ ...draft, paymentTerm: event.target.value })}
                  placeholder="NET30"
                  disabled={!canManage}
                  maxLength={40}
                />
              </SellerField>
              <SellerField
                label="Sales agent"
                hint="The account manager named on every document. A franchise can name its own on Billing Profiles. Blank prints no row."
                error={fieldErrors.defaultSalesAgent}
              >
                <Input
                  value={draft.defaultSalesAgent}
                  onChange={(event) => setDraft({ ...draft, defaultSalesAgent: event.target.value })}
                  placeholder="Aisyah Rahman"
                  disabled={!canManage}
                  maxLength={120}
                />
              </SellerField>
            </div>
            <SellerField
              label="Bank transfer remarks"
              hint="Bank, account number, account name, and where to send proof of payment. One line per printed line, up to 8. Blank hides the block; the online payment link is unaffected."
              error={fieldErrors.bankTransferRemarks}
            >
              <Textarea
                rows={6}
                value={draft.bankTransferRemarks}
                onChange={(event) => setDraft({ ...draft, bankTransferRemarks: event.target.value })}
                placeholder={
                  "Bank transfer: Sample Bank 0000 0000 0000, Slurp Retail Tech Sdn Bhd\nWrite your outlet name in the transfer reference.\nEmail the proof of payment to renewals@getslurp.com."
                }
                disabled={!canManage}
              />
            </SellerField>
          </div>
          <div className="mt-4 flex flex-wrap items-center gap-2">
            {canManage ? (
              <Button size="sm" disabled={saving} onClick={() => void save()}>
                {saving ? "Saving…" : "Save settings"}
              </Button>
            ) : null}
            <DocumentPreview
              draft={{
                sellerName: draft.sellerName,
                sellerRegistrationNo: draft.sellerRegistrationNo,
                sellerAddress: draft.sellerAddress,
                sellerContact: draft.sellerContact,
                paymentTerm: draft.paymentTerm,
                bankTransferRemarks: draft.bankTransferRemarks,
                defaultSalesAgent: draft.defaultSalesAgent,
              }}
              fallback={sellerFallback}
              taxRatePercent={previewTaxRate(draft.taxRatePercent, settings.taxRatePercent)}
              unsaved={documentDetailsChanged(draft, toDraft(settings))}
            />
          </div>
        </CardContent>
      </Card>
    </div>
  )
}

/**
 * The pilot scope and the document number prefixes. The scope sentence
 * redraws as it is typed, matching what Overview and Actions Required will
 * say once it is saved.
 */
function PilotScopeCard({
  draft,
  setDraft,
  fieldErrors,
  canManage,
  saving,
  onSave,
}: {
  draft: Draft
  setDraft: (draft: Draft) => void
  fieldErrors: Record<string, string>
  canManage: boolean
  saving: boolean
  onSave: () => void
}) {
  const typedIds = [...new Set(draft.cycleScopeFranchiseIds.split(/[\s,;]+/).map((id) => id.trim()).filter(Boolean))]
  const sentence =
    describeCycleScope({
      expiryFrom: /^\d{4}-\d{2}-\d{2}$/.test(draft.cycleScopeExpiryFrom) ? draft.cycleScopeExpiryFrom : null,
      franchiseIds: typedIds,
    }) ?? "No pilot scope: the nightly check covers every outlet."
  const prefix = (key: "proformaNumberPrefix" | "quotationNumberPrefix" | "taxInvoiceNumberPrefix", label: string) => (
    <SellerField label={label} hint={`${draft[key] || "?"}-2027/02-001`} error={fieldErrors[key]}>
      <Input
        value={draft[key]}
        onChange={(event) => setDraft({ ...draft, [key]: event.target.value.toUpperCase() })}
        disabled={!canManage}
        maxLength={6}
        className="w-28 font-mono"
      />
    </SellerField>
  )

  return (
    <Card>
      <CardHeader>
        <CardTitle className="text-base">Pilot scope, closed outlets and document numbers</CardTitle>
        <CardDescription className="text-pretty">
          The scope limits which outlets the nightly check invoices, lists in Actions Required and reminds. Invoices
          already raised, payments and New renewal are never limited. Leave both blank to cover every outlet.
        </CardDescription>
      </CardHeader>
      <CardContent className="flex flex-col gap-4">
        <div className="grid gap-5 [grid-template-columns:repeat(auto-fit,minmax(min(100%,300px),1fr))]">
          <SellerField
            label="Outlets expiring from"
            hint="Outlets expiring before this date are left alone. Blank for no date limit."
            error={fieldErrors.cycleScopeExpiryFrom}
          >
            <Input
              type="date"
              value={draft.cycleScopeExpiryFrom}
              onChange={(event) => setDraft({ ...draft, cycleScopeExpiryFrom: event.target.value })}
              disabled={!canManage}
              className="w-44"
            />
          </SellerField>
          <SellerField
            label="Franchises (FID)"
            hint="Separated by commas. Blank for every franchise."
            error={fieldErrors.cycleScopeFranchiseIds}
          >
            <Input
              value={draft.cycleScopeFranchiseIds}
              onChange={(event) => setDraft({ ...draft, cycleScopeFranchiseIds: event.target.value })}
              placeholder="1358, 1782"
              disabled={!canManage}
            />
          </SellerField>
        </div>
        <p className="rounded-md border border-sky-500/30 bg-sky-500/8 px-3 py-2 text-[0.8125rem] text-sky-900 dark:text-sky-100">
          {sentence}
        </p>
        <SellerField
          label="POS statuses that mean closed"
          hint="Fill this only with POS status values that mean the outlet has closed for good, not ones about the licence (an expired or lapsed outlet still has to renew). The nightly sync switches outlets with these statuses off for renewals, and back on when POS stops reporting them. Outlets staff switched on or off by hand are never changed. Separated by commas, any case. Blank: POS status never switches an outlet off."
          error={fieldErrors.posClosedStatuses}
        >
          <Input
            value={draft.posClosedStatuses}
            onChange={(event) => setDraft({ ...draft, posClosedStatuses: event.target.value })}
            placeholder="Permanently closed"
            disabled={!canManage}
          />
        </SellerField>
        <div>
          <div className="text-sm">Document number prefixes</div>
          <p className="text-muted-foreground mb-2 text-xs text-pretty">
            2 to 6 capital letters, different for each document. Each prefix keeps its own monthly counter, so a new
            prefix starts at 001 and no number is ever issued twice. Documents already issued keep their numbers.
          </p>
          <div className="flex flex-wrap gap-5">
            {prefix("proformaNumberPrefix", "Proforma")}
            {prefix("quotationNumberPrefix", "Quotation")}
            {prefix("taxInvoiceNumberPrefix", "Tax invoice")}
          </div>
        </div>
        {canManage ? (
          <Button size="sm" className="self-start" disabled={saving} onClick={onSave}>
            {saving ? "Saving…" : "Save settings"}
          </Button>
        ) : null}
      </CardContent>
    </Card>
  )
}

/** The form's tax rate when it is a usable number, otherwise the saved one. */
function previewTaxRate(typed: string, saved: number): number {
  const value = Number(typed.trim())
  return typed.trim() !== "" && Number.isFinite(value) && value >= 0 && value <= 100 ? value : saved
}

/** Whether the form differs from what is saved in anything a document prints. */
function documentDetailsChanged(draft: Draft, saved: Draft): boolean {
  const fields = [
    "sellerName",
    "sellerRegistrationNo",
    "sellerAddress",
    "sellerContact",
    "paymentTerm",
    "bankTransferRemarks",
    "defaultSalesAgent",
  ] as const
  return (
    fields.some((field) => draft[field].trim() !== saved[field].trim()) ||
    previewTaxRate(draft.taxRatePercent, -1) !== Number(saved.taxRatePercent)
  )
}

function SellerField({
  label,
  hint,
  error,
  children,
}: {
  label: string
  hint: string
  error?: string
  children: React.ReactNode
}) {
  return (
    <label className="flex flex-col gap-1.5">
      <span className="text-sm">{label}</span>
      {children}
      <span className="text-muted-foreground text-xs text-pretty">{hint}</span>
      {error ? <span className="text-destructive text-xs">{error}</span> : null}
    </label>
  )
}

const SEGMENT_TONE: Record<SettingsTimeline["segments"][number]["key"], string> = {
  readiness: "bg-sky-500/25 dark:bg-sky-400/25",
  invoicing: "bg-amber-500/35 dark:bg-amber-400/30",
  grace: "bg-zinc-400/30 dark:bg-zinc-500/30",
}

/**
 * The four time settings on one line: readiness, invoicing (derived from the
 * furthest offset), the reminders, and grace. Redraws as the fields change,
 * before anything is saved.
 */
function TimelineCard({ timeline }: { timeline: SettingsTimeline }) {
  // Keep edge labels inside the card instead of centring them off its side.
  const anchor = (pct: number) => (pct < 6 ? "translate-x-0" : pct > 94 ? "-translate-x-full" : "-translate-x-1/2")

  return (
    <Card>
      <CardHeader>
        <CardTitle className="text-base">How the renewal clock runs</CardTitle>
        <CardDescription>
          Days around each outlet&apos;s expiry date. Redraws as you edit the fields below, before you save.
        </CardDescription>
      </CardHeader>
      <CardContent className="flex flex-col gap-4">
        <div className="relative h-16" aria-hidden="true">
          {timeline.markers
            .filter((marker) => marker.kind === "reminder")
            .map((marker) => (
              <span
                key={marker.key}
                className={cn("text-muted-foreground absolute top-0 text-[0.6875rem] tabular-nums", anchor(marker.pct))}
                style={{ left: `${marker.pct}%` }}
              >
                {marker.label}
              </span>
            ))}
          <div className="bg-muted absolute inset-x-0 top-6 h-3 overflow-hidden rounded-full">
            {timeline.segments.map((segment) => (
              <div
                key={segment.key}
                className={cn("absolute inset-y-0", SEGMENT_TONE[segment.key])}
                style={{ left: `${segment.fromPct}%`, width: `${segment.toPct - segment.fromPct}%` }}
              />
            ))}
          </div>
          {timeline.markers.map((marker) => (
            <span
              key={`${marker.key}-tick`}
              className={cn(
                "absolute top-5 h-5 w-px -translate-x-1/2",
                marker.kind === "expiry" ? "bg-foreground" : "bg-foreground/40"
              )}
              style={{ left: `${marker.pct}%` }}
            />
          ))}
          {timeline.markers
            .filter((marker) => marker.kind === "expiry")
            .map((marker) => (
              <span
                key={marker.key}
                className={cn("absolute top-11 text-[0.6875rem] font-medium", anchor(marker.pct))}
                style={{ left: `${marker.pct}%` }}
              >
                {marker.label}
              </span>
            ))}
        </div>

        <ul className="grid gap-3 [grid-template-columns:repeat(auto-fit,minmax(min(100%,220px),1fr))]">
          {timeline.segments.map((segment) => (
            <li key={segment.key} className="flex gap-2.5">
              <span className={cn("mt-1 size-3 shrink-0 rounded-sm", SEGMENT_TONE[segment.key])} />
              <span className="flex min-w-0 flex-col">
                <span className="text-sm font-medium">{segment.label}</span>
                <span className="text-muted-foreground text-xs text-pretty">{segment.detail}</span>
              </span>
            </li>
          ))}
          <li className="flex gap-2.5">
            <span className="bg-foreground/40 mt-0.5 h-4 w-px shrink-0" />
            <span className="flex min-w-0 flex-col">
              <span className="text-sm font-medium">Reminders</span>
              <span className="text-muted-foreground text-xs text-pretty">
                {timeline.markers.filter((marker) => marker.kind === "reminder").map((marker) => marker.label).join(", ") || "None"}.
                Reminders go out on these days only; the invoice may already exist.
              </span>
            </span>
          </li>
        </ul>

        {timeline.notes.map((note) => (
          <p key={note} className="text-xs text-amber-800 dark:text-amber-200">
            {note}
          </p>
        ))}
      </CardContent>
    </Card>
  )
}
