"use client"

import * as React from "react"
import Link from "next/link"
import { ChevronLeft } from "lucide-react"

import { Button } from "@/components/ui/button"
import {
  Card,
  CardAction,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card"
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
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select"
import { Textarea } from "@/components/ui/textarea"
import { useToast } from "@/components/toast-provider"
import { addressLines, registrationLine } from "@/lib/renewal/document-content"
import { INVOICE_STATUS_HELP } from "@/lib/renewal/help-text"
import { nonRenewalLabel } from "@/lib/renewal/non-renewal"
import { offlinePaymentRefusal } from "@/lib/renewal/offline-payment-rules"
import type { BillToDetails } from "@/lib/renewal/document-content"
import type { TermOption } from "@/lib/renewal/term-change"
import { cn } from "@/lib/utils"

import { NonRenewalDialog } from "../../non-renewal-dialog"
import type { NonRenewalTarget } from "../../non-renewal-dialog"
import {
  INVOICE_STATUS_LABEL,
  INVOICE_STATUS_TONE,
  longDate,
  money,
  OutlinePill,
  Pill,
  plural,
  shortDateTime,
  signedMoney,
  Hint,
  TERM_LABEL,
  TONE_DOT,
} from "../../ui"
import type { Tone } from "../../ui"

type Invoice = {
  id: string
  invoiceNumber: string
  documentType: "proforma" | "tax_invoice"
  issuedAs: "proforma" | "quotation"
  poNumber: string | null
  franchiseId: string
  companyName: string | null
  billTo: (BillToDetails & { bukkuContactCode: string | null }) | null
  groupKey: string
  isGrouped: boolean
  itemCount: number
  billingPlanSelected: "annually" | "bi_annually" | null
  termMonths: number | null
  periodStart: string | null
  periodEnd: string | null
  issueDate: string | null
  dueDate: string | null
  currencyCode: string
  subtotalMinor: number
  adjustmentMinor: number
  taxRatePercent: number
  taxMinor: number
  totalMinor: number
  paymentEmail: string | null
  status: string
  renewalToken: string | null
  pdfObjectKey: string | null
  receiptPdfObjectKey: string | null
  firstOpenedAt: string | null
  openCount: number
  paidAt: string | null
  paidVia: "commercepay" | "manual" | null
  capTransactionNumber: string | null
  paidReference: string | null
  parentInvoiceId: string | null
  extensionStatus: "not_applicable" | "pending" | "applied" | "failed"
  posPushStatus: "not_applicable" | "pending" | "pushed" | "failed"
  payerEmailStatus: "not_applicable" | "pending" | "sent" | "failed"
  payerEmailSentAt: string | null
  payerEmailError: string | null
}

type Proof = {
  id: string
  originalName: string
  contentType: string
  sizeBytes: number
  uploadedByUserId: string | null
  uploadedAt: string
}

/** Mirrors `PROOF_ACCEPT` in `src/lib/renewal/payment-proofs.ts`. */
const PROOF_ACCEPT = ".jpg,.jpeg,.png,.webp,.heic,.pdf,image/jpeg,image/png,image/webp,image/heic,application/pdf"

type Extension = {
  id: string
  outletId: string
  previousValidUntil: string | null
  newValidUntil: string
  termMonths: number
  linePreviousValidUntil: string | null
  appliedAt: string
  posPushStatus: "pending" | "pushed" | "failed"
  posPushAttempts: number
  posPushedAt: string | null
  posPushLastError: string | null
}

type Callback = {
  id: string
  receivedAt: string
  referenceCode: string | null
  gatewayStatusCode: number | null
  amountMinor: number | null
  outcome: string | null
  note: string | null
  signatureValid: boolean
}

type Item = {
  id: string
  outletId: string
  centralId: string | null
  outletName: string | null
  licensePlan: string | null
  billingPlan: string
  catalogAmountMinor: number | null
  effectiveAmountMinor: number
  adjustmentAmountMinor: number
  priceSource: string
  cycleOverrideMinor: number | null
  previousValidUntil: string | null
  newValidUntil: string | null
}

type Event = {
  id: string
  eventType: string
  actorUserId: string | null
  payload: unknown
  createdAt: string
}

type LinkEvent = {
  id: string
  eventType: string
  payload: unknown
  createdAt: string
}

type Session = {
  id: string
  sessionSequence: number
  referenceCode: string
  amountMinor: number
  billingPlan: string
  status: string
  capSessionNumber: string | null
  expiresAt: string | null
  createdAt: string
}

const PRICE_SOURCE_LABELS: Record<string, string> = {
  catalog: "Catalog price",
  assignment_override: "Agreed price",
  cycle_override: "One-off price",
}

type Dispatch = {
  id: string
  dispatchType: "reminder_first" | "reminder_second" | "reminder_final" | "receipt"
  channel: "email" | "whatsapp"
  recipientRole: "pic" | "cc"
  recipientName: string | null
  address: string
  status: "queued" | "sent" | "failed" | "suppressed" | "cancelled"
  statusNote: string | null
  attempts: number
  respondioMessageId: string | null
  sentAt: string | null
  createdAt: string
}

const DISPATCH_LABEL: Record<Dispatch["dispatchType"], string> = {
  reminder_first: "First reminder",
  reminder_second: "Second reminder",
  reminder_final: "Final reminder",
  receipt: "Receipt",
}

const DISPATCH_TONE: Record<Dispatch["status"], Tone> = {
  queued: "amber",
  sent: "green",
  failed: "red",
  suppressed: "gray",
  cancelled: "gray",
}

type TimelineEntry = { key: string; when: string; title: string; actor: string; detail: string; tone: Tone }

/** A message on the timeline: when it went, or when it was queued if it has not. */
function describeDispatch(dispatch: Dispatch): TimelineEntry {
  const channel = dispatch.channel === "whatsapp" ? "WhatsApp" : "Email"
  const who = `${dispatch.recipientName ?? "Recipient"} (${dispatch.recipientRole === "pic" ? "PIC" : "CC"})`
  const state =
    dispatch.status === "sent"
      ? `sent${dispatch.respondioMessageId ? ` · message ${dispatch.respondioMessageId}` : ""}`
      : `${dispatch.status}${dispatch.statusNote ? ` · ${dispatch.statusNote}` : ""}`
  return {
    key: `d-${dispatch.id}`,
    when: shortDateTime(dispatch.sentAt ?? dispatch.createdAt),
    title: `${DISPATCH_LABEL[dispatch.dispatchType]} · ${channel}`,
    actor: "system",
    detail: `${who} · ${dispatch.address} · ${state}`,
    tone: DISPATCH_TONE[dispatch.status],
  }
}

function describeEvent(event: Event, invoice: Invoice): TimelineEntry {
  const payload = (event.payload ?? {}) as Record<string, unknown>
  const actor = event.actorUserId ? `user ${event.actorUserId}` : "system"
  const base = { key: `e-${event.id}`, when: shortDateTime(event.createdAt), actor }
  switch (event.eventType) {
    case "invoice_created":
      return { ...base, title: "Invoice created", tone: "blue", detail: `${invoice.issuedAs === "quotation" ? "Quotation" : "Proforma"} ${invoice.invoiceNumber} · ${plural(Number(payload.outlets ?? invoice.itemCount), "outlet")} · group ${String(payload.groupKey ?? invoice.groupKey)}` }
    case "pdf_rendered":
      return {
        ...base,
        title: payload.forced && event.actorUserId ? "Proforma re-printed" : "PDF rendered",
        tone: "gray",
        detail: String(payload.objectKey ?? ""),
      }
    case "non_renewal_recorded":
      return { ...base, title: `Not renewing: ${nonRenewalLabel(String(payload.reason ?? ""))}`, tone: "red", detail: payload.note ? String(payload.note) : plural(Number(payload.outlets ?? 0), "outlet") }
    case "payment_proof_attached":
      return { ...base, title: "Proof of payment attached", tone: "green", detail: Array.isArray(payload.files) ? payload.files.map(String).join(", ") : "" }
    case "payment_proof_removed":
      return { ...base, title: "Proof of payment removed", tone: "amber", detail: "" }
    case "manually_created":
      return { ...base, title: "Raised by hand", tone: "blue", detail: `${plural(Number(payload.outlets ?? invoice.itemCount), "outlet")} · ${TERM_LABEL[String(payload.term)] ?? ""} term` }
    case "po_number_set":
      return { ...base, title: payload.to ? "PO number set" : "PO number removed", tone: "gray", detail: payload.to ? `PO ${String(payload.to)}${payload.from ? ` (was ${String(payload.from)})` : ""}` : `Was ${String(payload.from ?? "")}` }
    case "document_type_switched": {
      const from = (payload.from ?? {}) as Record<string, unknown>
      const to = (payload.to ?? {}) as Record<string, unknown>
      return { ...base, title: to.issuedAs === "quotation" ? "Re-issued as a quotation" : "Re-issued as a proforma", tone: "amber", detail: `${String(from.invoiceNumber ?? "")} → ${String(to.invoiceNumber ?? "")}` }
    }
    case "cycle_reused":
      return { ...base, title: "Reminder run reused this invoice", tone: "blue", detail: payload.daysToExpiry !== undefined && payload.daysToExpiry !== null ? `T-${String(payload.daysToExpiry)} run` : "" }
    case "term_changed":
      return { ...base, title: `Term changed to ${TERM_LABEL[String(payload.to)] ?? String(payload.to)}`, actor: payload.by === "merchant" ? "merchant" : actor, tone: "amber", detail: `Total ${money(Number(payload.totalMinor ?? 0), invoice.currencyCode)}` }
    case "payment_session_created":
      return { ...base, title: "Payment session opened", actor: "merchant", tone: "amber", detail: `${String(payload.referenceCode ?? "")} · ${money(Number(payload.amountMinor ?? 0), invoice.currencyCode)} · ${TERM_LABEL[String(payload.term)] ?? ""}` }
    case "payment_session_resumed":
      return { ...base, title: "Payment session resumed", actor: "merchant", tone: "amber", detail: String(payload.referenceCode ?? "") }
    case "payment_session_failed":
      return { ...base, title: "Payment session could not be opened", tone: "red", detail: String(payload.message ?? "") }
    case "payment_confirmed":
      return { ...base, title: "Payment confirmed", tone: "green", detail: [payload.paidVia === "manual" ? "Recorded by staff" : payload.source === "sweep" ? "Found by the hourly gateway query" : "Gateway callback", payload.capTransactionNumber ? `txn ${String(payload.capTransactionNumber)}` : null, payload.reference ? String(payload.reference) : null].filter(Boolean).join(" · ") }
    case "offline_payment_recorded":
      return { ...base, title: "Offline payment recorded", tone: "green", detail: [payload.reference ? `Ref ${String(payload.reference)}` : null, payload.note ? String(payload.note) : null].filter(Boolean).join(" · ") }
    case "extension_applied":
      return { ...base, title: "Licence extended", tone: "green", detail: `${plural(Number(payload.outlets ?? 0), "outlet")} moved to the new expiry${Array.isArray(payload.drifted) && payload.drifted.length ? ` · ${payload.drifted.length} had moved since the invoice was raised` : ""}` }
    case "extension_failed":
      return { ...base, title: "Licence extension failed", tone: "red", detail: String(payload.detail ?? "") }
    case "tax_invoice_issued":
      return { ...base, title: "Tax invoice issued", tone: "green", detail: String(payload.taxInvoiceNumber ?? "") }
    case "receipt_rendered":
      return { ...base, title: "Receipt rendered", tone: "gray", detail: String(payload.objectKey ?? "") }
    case "pos_push_succeeded":
      return { ...base, title: "New expiry pushed to the POS", tone: "green", detail: plural(Number(payload.outlets ?? 0), "outlet") }
    case "pos_push_failed":
      return { ...base, title: "POS did not accept the new expiry", tone: "red", detail: Array.isArray(payload.failures) ? payload.failures.map(String).join("; ") : "" }
    case "payer_email_sent":
      return { ...base, title: "Documents emailed to the payer", tone: "green", detail: String(payload.to ?? "") }
    case "payer_email_failed":
      return { ...base, title: "Payer email failed", tone: "red", detail: `${String(payload.to ?? "")} · ${String(payload.message ?? "")}` }
    case "payer_email_resend_requested":
      return { ...base, title: "Payer email re-send requested", tone: "amber", detail: String(payload.to ?? "") }
    case "dispatch_resend_requested":
      return { ...base, title: "Message resend requested", tone: "amber", detail: `${plural(Number(payload.recipients ?? 0), "recipient")}` }
    case "whatsapp_reminder_skipped": {
      const type = String(payload.dispatchType ?? "") as Dispatch["dispatchType"]
      const emailRows = Number(payload.emailRows ?? 0)
      return {
        ...base,
        title: `${DISPATCH_LABEL[type] ?? "Reminder"} · WhatsApp skipped`,
        tone: "amber",
        detail: `${String(payload.reason ?? "")}. ${emailRows > 0 ? `Sent by email only (${plural(emailRows, "recipient")}).` : "Nobody on this invoice has email, so this reminder reaches no one."}`,
      }
    }
    case "post_payment_retry_requested":
      return { ...base, title: "Post-payment steps queued again", tone: "amber", detail: "" }
    case "payment_session_reset":
      return { ...base, title: "Payment session reset", tone: "amber", detail: `${plural(Number(payload.superseded ?? 0), "open session")} superseded` }
    case "payment_session_failed_gateway":
    case "payment_session_cancelled":
    case "payment_session_expired":
      return { ...base, title: `Payment attempt ${event.eventType.slice("payment_session_".length)}`, actor: "gateway", tone: "amber", detail: String(payload.referenceCode ?? "") }
    case "payment_amount_mismatch":
      return { ...base, title: "Payment did not match the invoice", actor: "gateway", tone: "red", detail: `${String(payload.referenceCode ?? "")} · gateway ${money(Number(payload.amount ?? 0), invoice.currencyCode)} vs invoice ${money(Number(payload.invoiceTotalMinor ?? 0), invoice.currencyCode)}` }
    case "payment_overpayment":
      return { ...base, title: "Second payment received", actor: "gateway", tone: "red", detail: String(payload.referenceCode ?? "") }
    case "payment_refunded":
      return { ...base, title: "Refund reported by the gateway", actor: "gateway", tone: "red", detail: String(payload.referenceCode ?? "") }
    case "cycle_override_applied":
      return { ...base, title: payload.amountMinor === null ? "One-off price cleared" : "One-off price applied", tone: "amber", detail: `Outlet ${String(payload.outletId ?? "")} · ${payload.amountMinor === null ? "back to the agreed or catalog price" : money(Number(payload.amountMinor), invoice.currencyCode)}${payload.reason ? ` · ${String(payload.reason)}` : ""}${payload.approved ? " · approved" : ""}` }
    default:
      if (event.eventType.startsWith("status_")) {
        const status = event.eventType.slice("status_".length)
        return { ...base, title: INVOICE_STATUS_LABEL[status] ?? status, tone: INVOICE_STATUS_TONE[status] ?? "gray", detail: String(payload.reason ?? "") }
      }
      return { ...base, title: event.eventType, tone: "gray", detail: "" }
  }
}

function describeLinkEvent(event: LinkEvent): TimelineEntry {
  const payload = (event.payload ?? {}) as Record<string, unknown>
  const base = { key: `l-${event.id}`, when: shortDateTime(event.createdAt), actor: "merchant" }
  switch (event.eventType) {
    case "opened":
      return { ...base, title: "Renewal link opened", tone: "blue", detail: "" }
    case "term_changed":
      return { ...base, title: `Switched to ${TERM_LABEL[String(payload.term)] ?? String(payload.term)} on the page`, tone: "amber", detail: "" }
    case "pay_clicked":
      return { ...base, title: "Renew now clicked", tone: "amber", detail: "" }
    case "pdf_downloaded":
      return { ...base, title: "Proforma printed", tone: "gray", detail: "PDF downloaded from the renewal page" }
    case "receipt_viewed":
      return { ...base, title: "Receipt page viewed", tone: "blue", detail: "" }
    default:
      return { ...base, title: event.eventType, tone: "gray", detail: "" }
  }
}

export function InvoiceDetailView({
  invoiceId,
  canManage,
  canApprove,
  varianceThresholdPct,
  dispatchEnabled,
}: {
  invoiceId: string
  canManage: boolean
  canApprove: boolean
  /** From Renewal Settings; the server enforces the same value. */
  varianceThresholdPct: number
  /** The kill switch; a pending payer email is held while it is off. */
  dispatchEnabled: boolean
}) {
  const { showToast } = useToast()
  const [invoice, setInvoice] = React.useState<Invoice | null>(null)
  const [items, setItems] = React.useState<Item[]>([])
  const [events, setEvents] = React.useState<Event[]>([])
  const [linkEvents, setLinkEvents] = React.useState<LinkEvent[]>([])
  const [sessions, setSessions] = React.useState<Session[]>([])
  const [extensions, setExtensions] = React.useState<Extension[]>([])
  const [taxInvoice, setTaxInvoice] = React.useState<Invoice | null>(null)
  const [callbacks, setCallbacks] = React.useState<Callback[]>([])
  const [dispatches, setDispatches] = React.useState<Dispatch[]>([])
  const [proofs, setProofs] = React.useState<Proof[]>([])
  const [termOptions, setTermOptions] = React.useState<TermOption[]>([])
  const [reasonTarget, setReasonTarget] = React.useState<NonRenewalTarget | null>(null)
  const [loading, setLoading] = React.useState(true)
  const [error, setError] = React.useState<string | null>(null)
  const [copied, setCopied] = React.useState(false)
  const [dialog, setDialog] = React.useState<"override" | "term" | "void" | "markPaid" | "resendEmail" | "po" | null>(null)
  const [busy, setBusy] = React.useState(false)

  const load = React.useCallback(async () => {
    setLoading(true)
    try {
      const response = await fetch(`/api/renewals/invoices/${invoiceId}`, { cache: "no-store" })
      if (!response.ok) {
        throw new Error("Invoice not found.")
      }
      const payload = (await response.json()) as {
        invoice: Invoice
        items: Item[]
        events: Event[]
        linkEvents?: LinkEvent[]
        sessions?: Session[]
        extensions?: Extension[]
        taxInvoice?: Invoice | null
        callbacks?: Callback[]
        dispatches?: Dispatch[]
        proofs?: Proof[]
        termOptions?: TermOption[] | null
      }
      setInvoice(payload.invoice)
      setItems(payload.items ?? [])
      setEvents(payload.events ?? [])
      setLinkEvents(payload.linkEvents ?? [])
      setSessions(payload.sessions ?? [])
      setExtensions(payload.extensions ?? [])
      setTaxInvoice(payload.taxInvoice ?? null)
      setCallbacks(payload.callbacks ?? [])
      setDispatches(payload.dispatches ?? [])
      setProofs(payload.proofs ?? [])
      setTermOptions(payload.termOptions ?? [])
      setError(null)
    } catch (loadError) {
      setInvoice(null)
      setError(loadError instanceof Error ? loadError.message : "Invoice not found.")
    } finally {
      setLoading(false)
    }
  }, [invoiceId])

  React.useEffect(() => {
    void load()
  }, [load])

  // `#documents` (a tax invoice's old link redirects here) scrolls once the
  // page has content to scroll to. The browser's own jump fires before the
  // invoice loads, and the router's scroll after navigation would undo an
  // immediate one, so it waits a moment.
  const documentsAnchor = invoice !== null
  React.useEffect(() => {
    if (!documentsAnchor || window.location.hash !== "#documents") {
      return
    }
    const handle = window.setTimeout(() => {
      document.getElementById("documents")?.scrollIntoView({ block: "start" })
    }, 150)
    return () => window.clearTimeout(handle)
  }, [documentsAnchor])

  async function runAction(body: Record<string, unknown>, success: string) {
    setBusy(true)
    try {
      const response = await fetch(`/api/renewals/invoices/${invoiceId}/actions`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      })
      const payload = (await response.json().catch(() => ({}))) as { error?: string }
      if (!response.ok) {
        showToast(payload.error ?? "The action could not be applied.", "error")
        return false
      }
      showToast(success, "success")
      setDialog(null)
      void load()
      return true
    } catch {
      showToast("Unable to reach the server. Try again.", "error")
      return false
    } finally {
      setBusy(false)
    }
  }

  /** Attach files; returns false (after saying why) when nothing was attached. */
  async function attachProofs(files: readonly File[]): Promise<boolean> {
    if (files.length === 0) return true
    const form = new FormData()
    for (const file of files) form.append("files", file)
    try {
      const response = await fetch(`/api/renewals/invoices/${invoiceId}/proofs`, { method: "POST", body: form })
      const payload = (await response.json().catch(() => ({}))) as { error?: string }
      if (!response.ok) {
        showToast(payload.error ?? "The proof of payment could not be attached.", "error")
        return false
      }
      return true
    } catch {
      showToast("Unable to reach the server to attach the proof. Try again from the Payment proof card.", "error")
      return false
    }
  }

  async function recordOfflinePayment(input: { reference: string; note?: string; payerEmail?: string }, files: File[]) {
    const paid = await runAction({ action: "mark_paid_offline", ...input }, "Payment recorded. Extension, tax invoice and documents follow.")
    if (paid && files.length > 0) {
      setBusy(true)
      if (await attachProofs(files)) {
        showToast(`${plural(files.length, "file")} attached as proof of payment.`, "success")
      }
      setBusy(false)
      void load()
    }
  }

  async function removeProof(proofId: string) {
    setBusy(true)
    try {
      const response = await fetch(`/api/renewals/invoices/${invoiceId}/proofs/${proofId}`, { method: "DELETE" })
      if (!response.ok) {
        showToast("The file could not be removed.", "error")
        return
      }
      showToast("File removed. It stays in the timeline.", "success")
      void load()
    } catch {
      showToast("Unable to reach the server. Try again.", "error")
    } finally {
      setBusy(false)
    }
  }

  if (loading) {
    return <p className="text-muted-foreground text-sm">Loading invoice…</p>
  }

  if (error || !invoice) {
    return (
      <div className="flex flex-col items-start gap-3">
        <p className="text-destructive text-sm">{error ?? "Invoice not found."}</p>
        <Button variant="outline" size="sm" asChild>
          <Link href="/renewal-retention/invoices">Back to invoices</Link>
        </Button>
      </div>
    )
  }

  const term = invoice.billingPlanSelected ?? items[0]?.billingPlan ?? "annually"
  const liveSession = sessions.find((session) => session.status === "created" || session.status === "payment_pending") ?? null
  const isOpen = !["paid", "cancelled", "superseded", "lapsed"].includes(invoice.status)
  const termLocked = Boolean(liveSession) || !isOpen
  const renewalLink = invoice.renewalToken ? `/renew/${invoice.renewalToken}` : null
  const isPaid = invoice.status === "paid"
  const documentName = invoice.issuedAs === "quotation" ? "Quotation" : "Proforma"
  // payment_pending included: it is how a gateway amount mismatch is settled.
  const canMarkPaid = canManage && offlinePaymentRefusal(invoice) === null
  const postPaymentIncomplete =
    isPaid &&
    invoice.documentType === "proforma" &&
    (invoice.extensionStatus !== "applied" || invoice.posPushStatus !== "pushed" || !invoice.receiptPdfObjectKey || !taxInvoice)

  const timeline: TimelineEntry[] = [
    ...events.map((event) => describeEvent(event, invoice)),
    ...linkEvents.map(describeLinkEvent),
    ...dispatches.map(describeDispatch),
  ].sort((a, b) => a.when.localeCompare(b.when))
  // Sorting by the formatted string would be wrong across months; sort by the
  // underlying timestamps instead.
  const timestamps = new Map<string, string>()
  events.forEach((event) => timestamps.set(`e-${event.id}`, event.createdAt))
  linkEvents.forEach((event) => timestamps.set(`l-${event.id}`, event.createdAt))
  dispatches.forEach((dispatch) => timestamps.set(`d-${dispatch.id}`, dispatch.sentAt ?? dispatch.createdAt))
  timeline.sort((a, b) => (timestamps.get(a.key) ?? "").localeCompare(timestamps.get(b.key) ?? ""))

  const stats = [
    {
      label: isPaid ? "Total paid" : "Total due",
      value: money(invoice.totalMinor, invoice.currencyCode),
      meta: invoice.taxRatePercent > 0 ? `Includes ${invoice.taxRatePercent}% SST` : "Tax suppressed at 0%",
    },
    {
      label: "Term selected",
      value: TERM_LABEL[term] ?? term,
      meta: `Renews to ${longDate(invoice.periodEnd)}`,
    },
    {
      label: "Renewal link",
      value: invoice.openCount === 0 ? "Never opened" : `Opened ${invoice.openCount}×`,
      meta: invoice.firstOpenedAt ? `First opened ${shortDateTime(invoice.firstOpenedAt)}` : "No merchant visit yet",
    },
    {
      label: "Payment",
      value: isPaid ? "Paid" : liveSession ? "At gateway" : sessions.length === 0 ? "Not started" : "No open session",
      meta: isPaid
        ? `${invoice.paidVia === "manual" ? "Bank transfer" : "CommercePay"} · ${shortDateTime(invoice.paidAt)}${invoice.capTransactionNumber ? ` · ${invoice.capTransactionNumber}` : invoice.paidReference ? ` · ${invoice.paidReference}` : ""}`
        : liveSession
          ? `${liveSession.referenceCode} · expires ${shortDateTime(liveSession.expiresAt)}`
          : sessions.length > 0
            ? `${plural(sessions.length, "attempt")} so far`
            : "The merchant has not clicked Renew now",
    },
  ]

  return (
    <div className="animate-in fade-in slide-in-from-bottom-2 flex flex-col gap-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <Button variant="outline" size="sm" asChild>
          <Link href="/renewal-retention/invoices">
            <ChevronLeft className="size-4" />
            Back to invoices
          </Link>
        </Button>
        <div className="flex flex-wrap gap-2">
          {renewalLink ? (
            <Button variant="outline" size="sm" asChild>
              <a href={renewalLink} target="_blank" rel="noreferrer">
                Open renewal link
              </a>
            </Button>
          ) : null}
          {renewalLink ? (
            <Button
              variant="outline"
              size="sm"
              onClick={() => {
                const link = `${window.location.origin}${renewalLink}`
                void navigator.clipboard?.writeText(link).then(() => setCopied(true), () => setCopied(false))
                window.setTimeout(() => setCopied(false), 2000)
              }}
            >
              {copied ? "Link copied" : "Copy renewal link"}
            </Button>
          ) : null}
          {canMarkPaid ? (
            <Button size="sm" disabled={busy} onClick={() => setDialog("markPaid")}>
              Mark paid offline
            </Button>
          ) : null}
        </div>
      </div>

      <div>
        <div className="flex flex-wrap items-center gap-2.5">
          <h1 className="font-mono text-[1.375rem] font-semibold">
            {invoice.invoiceNumber}
            {taxInvoice ? (
              <Hint content="Tax invoice issued against this proforma">
                <span className="text-muted-foreground font-normal">
                  {" "}→ {taxInvoice.invoiceNumber}
                </span>
              </Hint>
            ) : null}
          </h1>
          <Hint content={INVOICE_STATUS_HELP[invoice.status]}>
            <Pill tone={INVOICE_STATUS_TONE[invoice.status] ?? "gray"}>
              {INVOICE_STATUS_LABEL[invoice.status] ?? invoice.status}
            </Pill>
          </Hint>
          {invoice.documentType === "proforma" ? (
            <OutlinePill>{invoice.issuedAs === "quotation" ? "Quotation" : "Proforma invoice"}</OutlinePill>
          ) : null}
          {invoice.isGrouped ? (
            <Pill tone="blue" className="font-medium">
              Grouped · {plural(invoice.itemCount, "outlet")}
            </Pill>
          ) : null}
          <OutlinePill>{termLocked ? "Term locked" : "Term unlocked"}</OutlinePill>
        </div>
        <p className="text-muted-foreground mt-1.5 text-sm">
          {invoice.companyName ?? `Franchise ${invoice.franchiseId}`} · FID {invoice.franchiseId}
          {invoice.poNumber ? (
            <>
              {" "}· PO <span className="font-mono text-xs">{invoice.poNumber}</span>
            </>
          ) : null}{" "}
          · group key{" "}
          <span className="font-mono text-xs">{invoice.groupKey}</span> · issued {longDate(invoice.issueDate)} · due{" "}
          {longDate(invoice.dueDate)}
        </p>
      </div>

      <div className="grid gap-4 [grid-template-columns:repeat(auto-fit,minmax(min(100%,190px),1fr))]">
        {stats.map((stat) => (
          <div key={stat.label} className="bg-card rounded-[var(--radius)] border px-4 py-3.5">
            <div className="text-muted-foreground text-xs">{stat.label}</div>
            <div className="mt-1 text-lg font-semibold tabular-nums">{stat.value}</div>
            <div className="text-muted-foreground mt-0.5 text-xs">{stat.meta}</div>
          </div>
        ))}
      </div>

      <DocumentsCard invoice={invoice} taxInvoice={taxInvoice} isPaid={isPaid} />

      <BillToCard invoice={invoice} />

      {invoice.documentType === "proforma" ? (
        <PaymentProofCard
          invoiceId={invoice.id}
          proofs={proofs}
          paidOffline={invoice.paidVia === "manual"}
          canManage={canManage}
          busy={busy}
          onAttach={async (files) => {
            setBusy(true)
            if (await attachProofs(files)) {
              showToast(`${plural(files.length, "file")} attached.`, "success")
              void load()
            }
            setBusy(false)
          }}
          onRemove={(proofId) => void removeProof(proofId)}
        />
      ) : null}

      <div className="grid items-start gap-6 [grid-template-columns:repeat(auto-fit,minmax(min(100%,360px),1fr))]">
        <Card>
          <CardHeader>
            <CardTitle className="text-base">Line items</CardTitle>
            <CardDescription>
              One line per outlet, each carrying its own plan, catalog price, effective price, and price source.
            </CardDescription>
            {canManage && isOpen ? (
              <CardAction>
                <Button variant="outline" size="sm" onClick={() => setDialog("override")}>
                  One-off price
                </Button>
              </CardAction>
            ) : null}
          </CardHeader>
          <CardContent>
            {items.map((item) => (
              <div key={item.id} className="flex items-center justify-between gap-3 border-b py-2.5">
                <div className="flex min-w-0 flex-col gap-0.5">
                  <span className="text-sm">{item.outletName ?? `Outlet ${item.outletId}`}</span>
                  <span className="text-muted-foreground text-xs">
                    OID {item.outletId}
                    {item.centralId ? ` · ${item.centralId}` : ""}
                    {item.licensePlan ? ` · ${item.licensePlan.charAt(0).toUpperCase()}${item.licensePlan.slice(1)}` : ""} ·{" "}
                    {TERM_LABEL[item.billingPlan] ?? item.billingPlan} · renews to {longDate(item.newValidUntil ?? null) === "—" ? longDate(item.previousValidUntil) : longDate(item.newValidUntil)}
                  </span>
                </div>
                <div className="flex shrink-0 flex-col items-end">
                  <span className="text-sm tabular-nums">{money(item.effectiveAmountMinor, invoice.currencyCode)}</span>
                  <span className={cn("text-xs", item.adjustmentAmountMinor !== 0 ? (item.adjustmentAmountMinor < 0 ? "text-amber-700" : "text-sky-700") : "text-muted-foreground")}>
                    {PRICE_SOURCE_LABELS[item.priceSource] ?? item.priceSource}
                    {item.adjustmentAmountMinor !== 0 ? ` · ${signedMoney(item.adjustmentAmountMinor, invoice.currencyCode)}` : ""}
                  </span>
                </div>
              </div>
            ))}
            <div className="flex flex-col gap-1.5 pt-3.5 text-sm">
              <div className="text-muted-foreground flex justify-between">
                <span>Subtotal</span>
                <span className="tabular-nums">{money(invoice.subtotalMinor, invoice.currencyCode)}</span>
              </div>
              {invoice.taxRatePercent > 0 ? (
                <div className="text-muted-foreground flex justify-between">
                  <span>SST {invoice.taxRatePercent}% (exclusive)</span>
                  <span className="tabular-nums">{money(invoice.taxMinor, invoice.currencyCode)}</span>
                </div>
              ) : null}
              <div className="flex justify-between border-t pt-1.5 font-semibold">
                <span>Total</span>
                <span className="tabular-nums">{money(invoice.totalMinor, invoice.currencyCode)}</span>
              </div>
              <p className="text-muted-foreground mt-1 text-xs">
                {invoice.taxRatePercent > 0
                  ? "Tax is calculated on the subtotal and added to it. Plan prices are never treated as tax-inclusive."
                  : "Slurp is not SST-registered, so the rate is 0% and the tax line is suppressed on the document."}
              </p>
            </div>
          </CardContent>
        </Card>

        <div className="flex flex-col gap-6">
          {isPaid && invoice.documentType === "proforma" ? (
            <Card>
              <CardHeader>
                <CardTitle className="text-base">After payment</CardTitle>
                <CardDescription>
                  Each step is recorded on its own. A failure here never touches the payment.
                </CardDescription>
              </CardHeader>
              <CardContent>
                <div className="flex flex-col">
                  <StepRow
                    label="Licence extension"
                    tone={invoice.extensionStatus === "applied" ? "green" : invoice.extensionStatus === "failed" ? "red" : "amber"}
                    value={invoice.extensionStatus === "applied" ? "Applied" : invoice.extensionStatus === "failed" ? "Failed" : "Pending"}
                    detail={
                      extensions.length > 0
                        ? extensions
                            .map((extension) => `${items.find((item) => item.outletId === extension.outletId)?.outletName ?? `Outlet ${extension.outletId}`}: ${longDate(extension.previousValidUntil)} → ${longDate(extension.newValidUntil)}${extension.linePreviousValidUntil ? " (had moved since invoicing)" : ""}`)
                            .join(" · ")
                        : "Every outlet moves from its previous expiry by the paid term."
                    }
                  />
                  <StepRow
                    label="Tax invoice"
                    tone={taxInvoice ? "green" : "amber"}
                    value={taxInvoice ? taxInvoice.invoiceNumber : "Pending"}
                    detail={taxInvoice ? `Issued ${longDate(taxInvoice.issueDate)}${taxInvoice.pdfObjectKey ? " · PDF stored" : " · PDF renders on first download"}` : "Issued by the post-payment job."}
                    href={taxInvoice ? "#documents" : undefined}
                  />
                  <StepRow
                    label="Receipt"
                    tone={invoice.receiptPdfObjectKey ? "green" : "amber"}
                    value={invoice.receiptPdfObjectKey ? "Rendered" : "Pending"}
                    detail={invoice.receiptPdfObjectKey ?? "Rendered by the post-payment job."}
                  />
                  <StepRow
                    label="POS expiry push"
                    tone={invoice.posPushStatus === "pushed" ? "green" : invoice.posPushStatus === "failed" ? "red" : "amber"}
                    value={invoice.posPushStatus === "pushed" ? "Pushed" : invoice.posPushStatus === "failed" ? "Failed" : "Pending"}
                    detail={
                      extensions.length > 0
                        ? extensions
                            .map((extension) => `${extension.outletId}: ${extension.posPushStatus}${extension.posPushLastError ? ` (${extension.posPushLastError})` : ""}${extension.posPushAttempts > 1 ? ` · ${extension.posPushAttempts} attempts` : ""}`)
                            .join(" · ")
                        : "PATCH /api/outlet-valid-until per outlet, after the extension lands."
                    }
                  />
                  <StepRow
                    label="Payer email"
                    tone={invoice.payerEmailStatus === "sent" ? "green" : invoice.payerEmailStatus === "failed" ? "red" : invoice.payerEmailStatus === "not_applicable" ? "gray" : "amber"}
                    value={invoice.payerEmailStatus === "sent" ? "Sent" : invoice.payerEmailStatus === "failed" ? "Failed" : invoice.payerEmailStatus === "not_applicable" ? "No address" : "Pending"}
                    detail={
                      invoice.payerEmailStatus === "sent"
                        ? `${invoice.paymentEmail ?? ""} · ${shortDateTime(invoice.payerEmailSentAt)}`
                        : invoice.payerEmailStatus === "failed"
                          ? `${invoice.paymentEmail ?? ""} · ${invoice.payerEmailError ?? ""}`
                          : invoice.payerEmailStatus === "pending" && !dispatchEnabled
                            ? `${invoice.paymentEmail ?? ""} · held while outbound dispatch is paused; sends when it resumes`
                            : invoice.paymentEmail ?? "No payer email was entered at payment."
                    }
                  />
                  {callbacks.length > 0 ? (
                    <StepRow
                      label="Gateway callbacks"
                      tone={callbacks.some((callback) => callback.outcome === "rejected_signature") ? "red" : "gray"}
                      value={plural(callbacks.length, "callback")}
                      detail={callbacks.map((callback) => `${shortDateTime(callback.receivedAt)} ${callback.outcome ?? "?"}${callback.signatureValid ? "" : " (unsigned)"}`).join(" · ")}
                    />
                  ) : null}
                </div>
              </CardContent>
            </Card>
          ) : null}
          {canManage ? (
            <Card>
              <CardHeader>
                <CardTitle className="text-base">Manual actions</CardTitle>
                <CardDescription>Every action is recorded in the timeline with the acting user.</CardDescription>
              </CardHeader>
              <CardContent>
                <div className="flex flex-wrap gap-2">
                  {invoice.status === "draft" ? (
                    <Hint content="Make the draft a live document. Reminders go out on the next offset night.">
                      <Button variant="outline" size="sm" disabled={busy} onClick={() => void runAction({ action: "issue" }, "Invoice issued.")}>
                        Issue invoice
                      </Button>
                    </Hint>
                  ) : null}
                  <Hint content={isOpen ? "Switch between the 1-year and 6-month term on the merchant's behalf; the lines are repriced" : "Only an open document can change term"}>
                    <Button variant="outline" size="sm" disabled={!isOpen || busy} onClick={() => setDialog("term")}>
                      Override term
                    </Button>
                  </Hint>
                  <Hint content={liveSession ? "Supersede the open gateway session so the merchant starts a fresh one" : "No open payment session"}>
                    <Button
                      variant="outline"
                      size="sm"
                      disabled={!liveSession || busy}
                      onClick={() => void runAction({ action: "reset_session" }, "Payment session reset. The merchant's next Renew now opens a fresh one.")}
                    >
                      Reset payment session
                    </Button>
                  </Hint>
                  <Hint
                    content={
                      dispatches.length === 0
                        ? "Nothing has been sent on this invoice yet"
                        : !dispatchEnabled
                          ? "Outbound dispatch is paused in Renewal Settings"
                          : "Send the latest message again to everyone it went to"
                    }
                  >
                    <Button
                      variant="outline"
                      size="sm"
                      disabled={busy || !dispatchEnabled || !dispatches.some((dispatch) => dispatch.status !== "suppressed")}
                      onClick={() => void runAction({ action: "resend_dispatch" }, "Queued to send again.")}
                    >
                      Resend dispatch
                    </Button>
                  </Hint>
                  <Hint content={isPaid ? "Email the receipt and tax invoice again" : "Available once the invoice is paid"}>
                    <Button
                      variant="outline"
                      size="sm"
                      disabled={!isPaid || busy}
                      onClick={() => setDialog("resendEmail")}
                    >
                      Re-send payer email
                    </Button>
                  </Hint>
                  {postPaymentIncomplete ? (
                    <Button
                      variant="outline"
                      size="sm"
                      disabled={busy}
                      onClick={() => void runAction({ action: "retry_post_payment" }, "Post-payment steps queued and run.")}
                    >
                      Retry post-payment steps
                    </Button>
                  ) : null}
                  {invoice.documentType === "proforma" && isOpen ? (
                    <Hint content={"Re-print with the current company details. Issued tax invoices and receipts keep theirs."}>
                      <Button
                        variant="outline"
                        size="sm"
                        disabled={busy}
                        onClick={() => void runAction({ action: "reprint_proforma" }, `${documentName} re-printed with the current details.`)}
                      >
                        Re-print {documentName.toLowerCase()}
                      </Button>
                    </Hint>
                  ) : null}
                  {invoice.documentType === "proforma" ? (
                    <Hint content={isOpen ? "The merchant's purchase order number, printed on every document" : "Fixed once the invoice is paid or closed"}>
                      <Button
                        variant="outline"
                        size="sm"
                        disabled={!isOpen || busy}
                        onClick={() => setDialog("po")}
                      >
                        {invoice.poNumber ? "Change PO number" : "Add PO number"}
                      </Button>
                    </Hint>
                  ) : null}
                  {invoice.documentType === "proforma" ? (
                    <Hint
                      content={
                        isOpen
                          ? "Takes a new number from the other series. The merchant's link keeps working; an open payment session is reset."
                          : "Only an open document can change type"
                      }
                    >
                      <Button
                        variant="outline"
                        size="sm"
                        disabled={!isOpen || busy}
                        onClick={() => {
                          const next = invoice.issuedAs === "quotation" ? "proforma" : "quotation"
                          void runAction(
                            { action: "switch_document_type", issuedAs: next },
                            next === "quotation" ? "Re-issued as a quotation." : "Re-issued as a proforma invoice."
                          )
                        }}
                      >
                        {invoice.issuedAs === "quotation" ? "Re-issue as proforma" : "Re-issue as quotation"}
                      </Button>
                    </Hint>
                  ) : null}
                  {invoice.documentType === "proforma" && !isPaid ? (
                    <Hint content={"Record why the merchant is not renewing. An open document is voided so no more reminders go out."}>
                      <Button
                        variant="outline"
                        size="sm"
                        disabled={busy || ["cancelled", "superseded"].includes(invoice.status)}
                        onClick={() =>
                          setReasonTarget({
                            franchiseId: invoice.franchiseId,
                            invoiceId: invoice.id,
                            label: invoice.companyName ?? `Franchise ${invoice.franchiseId}`,
                          })
                        }
                      >
                        Not renewing
                      </Button>
                    </Hint>
                  ) : null}
                  <Hint content={isOpen ? "Cancel the document; its link stops working. Use Not renewing instead when the merchant is leaving, so it is counted" : "This document is already closed"}>
                    <Button variant="outline" size="sm" className="text-destructive" disabled={!isOpen || busy} onClick={() => setDialog("void")}>
                      Void invoice
                    </Button>
                  </Hint>
                </div>
              </CardContent>
            </Card>
          ) : null}

          <Card>
            <CardHeader>
              <CardTitle className="text-base">Timeline</CardTitle>
              <CardDescription>Invoice events, payment sessions, and link events in one chronology.</CardDescription>
            </CardHeader>
            <CardContent>
              <div className="flex flex-col">
                {timeline.length === 0 ? (
                  <p className="text-muted-foreground py-4 text-sm">Nothing recorded yet.</p>
                ) : null}
                {timeline.map((entry) => (
                  <div key={entry.key} className="grid grid-cols-[7.5rem_1fr] gap-3 border-b py-2.5">
                    <span className="text-muted-foreground text-xs">{entry.when}</span>
                    <span className="flex flex-col gap-0.5">
                      <span className="flex flex-wrap items-center gap-1.5">
                        <span className={cn("size-1.5 rounded-full", TONE_DOT[entry.tone])} />
                        <span className="text-[0.8125rem] font-medium">{entry.title}</span>
                        <span className="text-muted-foreground text-[0.6875rem]">{entry.actor}</span>
                      </span>
                      {entry.detail ? <span className="text-muted-foreground text-xs">{entry.detail}</span> : null}
                    </span>
                  </div>
                ))}
              </div>
            </CardContent>
          </Card>
        </div>
      </div>

      <CycleOverrideDialog
        open={dialog === "override"}
        onOpenChange={(open) => setDialog(open ? "override" : null)}
        invoice={invoice}
        items={items}
        canApprove={canApprove}
        varianceThresholdPct={varianceThresholdPct}
        onSaved={() => {
          setDialog(null)
          void load()
        }}
      />

      <Dialog open={dialog === "term"} onOpenChange={(open) => setDialog(open ? "term" : null)}>
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>Override term</DialogTitle>
            <DialogDescription>
              Reprices every line on the chosen term and re-renders the document. An open payment session is
              superseded only when the term is applied, because the amount changes; a refused term changes nothing.
            </DialogDescription>
          </DialogHeader>
          <TermPicker
            current={term}
            options={termOptions}
            currency={invoice.currencyCode}
            disabled={busy}
            onPick={(next) => void runAction({ action: "set_term", term: next }, `Term set to ${TERM_LABEL[next]}.`)}
          />
        </DialogContent>
      </Dialog>

      <MarkPaidDialog
        open={dialog === "markPaid"}
        onOpenChange={(open) => setDialog(open ? "markPaid" : null)}
        invoice={invoice}
        busy={busy}
        onConfirm={(input, files) => void recordOfflinePayment(input, files)}
      />

      <ResendEmailDialog
        open={dialog === "resendEmail"}
        onOpenChange={(open) => setDialog(open ? "resendEmail" : null)}
        currentEmail={invoice.paymentEmail}
        busy={busy}
        onConfirm={(email) => void runAction({ action: "resend_payer_email", ...(email ? { payerEmail: email } : {}) }, "Documents sent.")}
      />

      <NonRenewalDialog
        target={reasonTarget}
        onOpenChange={(open) => {
          if (!open) setReasonTarget(null)
        }}
        onSaved={(message) => {
          showToast(message, "success")
          setReasonTarget(null)
          void load()
        }}
      />

      <PoNumberDialog
        open={dialog === "po"}
        onOpenChange={(open) => setDialog(open ? "po" : null)}
        current={invoice.poNumber}
        busy={busy}
        onConfirm={(poNumber) =>
          void runAction({ action: "set_po_number", poNumber }, poNumber ? `PO ${poNumber} added. The document is re-printed.` : "PO number removed.")
        }
      />

      <VoidDialog
        open={dialog === "void"}
        onOpenChange={(open) => setDialog(open ? "void" : null)}
        invoiceNumber={invoice.invoiceNumber}
        busy={busy}
        onConfirm={(reason) => void runAction({ action: "void", reason }, "Invoice voided.")}
      />
    </div>
  )
}

const TERM_REFUSAL_LABEL: Record<NonNullable<TermOption["refusal"]>, string> = {
  not_payable: "the invoice can no longer be changed",
  term_unavailable: "not priced for every outlet",
  agreed_term_only: "an outlet's agreed price is for the other term only",
  requires_approval: "the repriced line needs override approval",
  no_plan: "a line no longer resolves to a plan",
}

function refusalLabel(option: TermOption): string {
  if (option.refusal === "agreed_term_only") {
    // Two terms: the agreed price covers the one this option is not.
    const covered = option.term === "annually" ? "bi_annually" : "annually"
    return `an outlet's agreed price is for ${TERM_LABEL[covered]} only`
  }
  return option.refusal ? TERM_REFUSAL_LABEL[option.refusal] : ""
}

function TermPicker({
  current,
  options,
  currency,
  disabled,
  onPick,
}: {
  current: string
  /** From the invoice API, decided by the same rule as the switch itself. */
  options: TermOption[]
  currency: string
  disabled: boolean
  onPick: (term: "annually" | "bi_annually") => void
}) {
  const choices = options.filter((option) => !option.current && option.refusal === null)
  const refused = options.filter((option) => option.refusal !== null)
  const [term, setTerm] = React.useState<"annually" | "bi_annually" | null>(choices[0]?.term ?? null)
  const picked = choices.find((option) => option.term === term) ?? null
  return (
    <div className="grid gap-4 py-2">
      <div className="grid gap-2">
        <Label htmlFor="overrideTerm">New term</Label>
        {choices.length > 0 ? (
          <Select value={term ?? undefined} onValueChange={(value) => setTerm(value as "annually" | "bi_annually")}>
            <SelectTrigger id="overrideTerm" className="w-full">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {options.map((option) => (
                <SelectItem key={option.term} value={option.term} disabled={option.current || option.refusal !== null}>
                  {TERM_LABEL[option.term] ?? option.term}
                  {option.current ? " (current)" : ""}
                  {option.refusal ? " (not available)" : ""}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        ) : (
          <p className="text-sm">This invoice cannot take another term.</p>
        )}
        {picked && picked.totalMinor !== null ? (
          <p className="text-xs">New total {money(picked.totalMinor, currency)}</p>
        ) : null}
        {refused.length > 0 ? (
          <ul className="text-muted-foreground list-disc pl-4 text-xs">
            {refused.map((option) => (
              <li key={option.term}>
                {TERM_LABEL[option.term] ?? option.term}: {refusalLabel(option)}
              </li>
            ))}
          </ul>
        ) : null}
        <p className="text-muted-foreground text-xs">
          A term is offered only if every line can be priced on it, no outlet&apos;s agreed price is for the other term
          only, and no repriced line would need override approval.
        </p>
      </div>
      <DialogFooter>
        <Button size="sm" disabled={disabled || !picked || term === current} onClick={() => picked && onPick(picked.term)}>
          {disabled ? "Applying…" : picked ? `Apply ${TERM_LABEL[picked.term]}` : "Apply"}
        </Button>
      </DialogFooter>
    </div>
  )
}

function VoidDialog({
  open,
  onOpenChange,
  invoiceNumber,
  busy,
  onConfirm,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  invoiceNumber: string
  busy: boolean
  onConfirm: (reason: string) => void
}) {
  const [reason, setReason] = React.useState("")
  React.useEffect(() => {
    if (open) setReason("")
  }, [open])
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>Void {invoiceNumber}</DialogTitle>
          <DialogDescription>
            The renewal link stops working and any open payment session is superseded. The nightly run raises a
            fresh proforma for these outlets if they are still inside the invoicing window. A paid invoice cannot be voided.
          </DialogDescription>
        </DialogHeader>
        <div className="grid gap-2 py-2">
          <Label htmlFor="voidReason">Why</Label>
          <Textarea id="voidReason" rows={2} value={reason} onChange={(event) => setReason(event.target.value)} placeholder="Recorded in the timeline" />
        </div>
        <DialogFooter>
          <Button variant="outline" size="sm" onClick={() => onOpenChange(false)} disabled={busy}>
            Cancel
          </Button>
          <Button variant="destructive" size="sm" disabled={busy || !reason.trim()} onClick={() => onConfirm(reason.trim())}>
            {busy ? "Voiding…" : "Void invoice"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

function CycleOverrideDialog({
  open,
  onOpenChange,
  invoice,
  items,
  canApprove,
  varianceThresholdPct,
  onSaved,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  invoice: Invoice
  items: Item[]
  canApprove: boolean
  varianceThresholdPct: number
  onSaved: () => void
}) {
  const { showToast } = useToast()
  const [itemId, setItemId] = React.useState<string>(items[0]?.id ?? "")
  const [amount, setAmount] = React.useState("")
  const [reason, setReason] = React.useState("")
  const [saving, setSaving] = React.useState(false)
  const [error, setError] = React.useState<string | null>(null)

  React.useEffect(() => {
    if (open) {
      const first = items[0]
      setItemId(first?.id ?? "")
      setAmount(first?.cycleOverrideMinor !== null && first?.cycleOverrideMinor !== undefined ? (first.cycleOverrideMinor / 100).toFixed(2) : "")
      setReason("")
      setError(null)
    }
  }, [open, items])

  const item = items.find((entry) => entry.id === itemId) ?? null
  const baseline = item?.catalogAmountMinor ?? null
  const parsed = amount.trim() ? Math.round(Number(amount.replace(/,/g, "")) * 100) : null
  const variance =
    baseline && parsed !== null && Number.isFinite(parsed)
      ? { deltaMinor: parsed - baseline, pct: ((parsed - baseline) / baseline) * 100 }
      : null

  async function save(clear: boolean) {
    if (!item) return
    setSaving(true)
    setError(null)
    try {
      const response = await fetch(`/api/renewals/invoices/${invoice.id}/items/${item.id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ amount: clear ? null : amount.trim(), reason: clear ? null : reason.trim() }),
      })
      const payload = (await response.json().catch(() => ({}))) as { error?: string }
      if (!response.ok) {
        setError(payload.error ?? "Unable to apply the one-off price.")
        return
      }
      showToast(clear ? "One-off price cleared." : "One-off price applied.", "success")
      onSaved()
    } catch {
      setError("Unable to reach the server. Try again.")
    } finally {
      setSaving(false)
    }
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>One-off price</DialogTitle>
          <DialogDescription>
            Applies to this invoice line only. The outlet&apos;s agreed or catalog price is untouched, so the next invoice prices from it again.
          </DialogDescription>
        </DialogHeader>
        <div className="grid gap-4 py-2">
          <div className="grid gap-2">
            <Label htmlFor="overrideItem">Line item</Label>
            <Select value={itemId} onValueChange={setItemId}>
              <SelectTrigger id="overrideItem" className="w-full">
                <SelectValue placeholder="Choose an outlet" />
              </SelectTrigger>
              <SelectContent>
                {items.map((entry) => (
                  <SelectItem key={entry.id} value={entry.id}>
                    {entry.outletName ?? `Outlet ${entry.outletId}`} · OID {entry.outletId}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
          <div className="grid grid-cols-2 gap-3">
            <div className="grid gap-2">
              <Label htmlFor="overrideAmount">One-off price (MYR)</Label>
              <Input id="overrideAmount" inputMode="decimal" value={amount} onChange={(event) => setAmount(event.target.value)} placeholder="1150.00" />
              <p className="text-muted-foreground text-xs">
                {baseline !== null ? `Catalog price ${money(baseline, invoice.currencyCode)}` : "No baseline price on this line"}
              </p>
            </div>
            <div className="grid gap-2">
              <Label>Adjustment</Label>
              <div
                className={cn(
                  "bg-muted/40 rounded-[calc(var(--radius)-2px)] border px-3 py-2 text-sm",
                  variance === null ? "text-muted-foreground" : Math.abs(variance.pct) > varianceThresholdPct ? "text-red-700" : variance.deltaMinor < 0 ? "text-amber-700" : "text-sky-700"
                )}
              >
                {variance === null
                  ? "—"
                  : variance.deltaMinor === 0
                    ? "Same as catalog"
                    : `${signedMoney(variance.deltaMinor, invoice.currencyCode)} (${variance.pct > 0 ? "+" : "−"}${Math.abs(variance.pct).toFixed(1)}%)`}
              </div>
            </div>
          </div>
          <div className="grid gap-2">
            <Label htmlFor="overrideReason">Reason</Label>
            <Input id="overrideReason" value={reason} onChange={(event) => setReason(event.target.value)} placeholder="Mandatory. Recorded on the line item." />
          </div>
          <p className="text-muted-foreground text-xs">
            {variance && Math.abs(variance.pct) > varianceThresholdPct
              ? canApprove
                ? `This is more than ${varianceThresholdPct}% from the catalog price. Your price-approval access lets you apply it; the approval is recorded against you.`
                : `This is more than ${varianceThresholdPct}% from the catalog price and needs someone with price-approval access.`
              : "The next invoice prices from the agreed or catalog price again, with no manual reset."}
          </p>
          {error ? <p className="text-destructive text-sm">{error}</p> : null}
        </div>
        <DialogFooter>
          {item?.cycleOverrideMinor !== null && item?.cycleOverrideMinor !== undefined ? (
            <Button variant="ghost" size="sm" disabled={saving} onClick={() => void save(true)}>
              Clear one-off price
            </Button>
          ) : null}
          <Button variant="outline" size="sm" onClick={() => onOpenChange(false)} disabled={saving}>
            Cancel
          </Button>
          <Button size="sm" disabled={saving || !item || !amount.trim() || !reason.trim()} onClick={() => void save(false)}>
            {saving ? "Applying…" : "Apply one-off price"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

function StepRow({
  label,
  value,
  tone,
  detail,
  href,
}: {
  label: string
  value: string
  tone: Tone
  detail: string
  href?: string
}) {
  return (
    <div className="grid grid-cols-[8.5rem_1fr] gap-3 border-b py-2.5 last:border-b-0">
      <span className="text-muted-foreground text-xs">{label}</span>
      <span className="flex min-w-0 flex-col gap-0.5">
        <span className="flex items-center gap-1.5">
          <span className={cn("size-1.5 rounded-full", TONE_DOT[tone])} />
          {href ? (
            <Link href={href} className="text-[0.8125rem] font-medium underline-offset-2 hover:underline">
              {value}
            </Link>
          ) : (
            <span className="text-[0.8125rem] font-medium">{value}</span>
          )}
        </span>
        <span className="text-muted-foreground text-xs break-words">{detail}</span>
      </span>
    </div>
  )
}

function MarkPaidDialog({
  open,
  onOpenChange,
  invoice,
  busy,
  onConfirm,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  invoice: Invoice
  busy: boolean
  onConfirm: (input: { reference: string; note?: string; payerEmail?: string }, files: File[]) => void
}) {
  const [reference, setReference] = React.useState("")
  const [note, setNote] = React.useState("")
  const [email, setEmail] = React.useState(invoice.paymentEmail ?? "")
  const [files, setFiles] = React.useState<File[]>([])
  React.useEffect(() => {
    if (open) {
      setReference("")
      setNote("")
      setEmail(invoice.paymentEmail ?? "")
      setFiles([])
    }
  }, [open, invoice.paymentEmail])
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>Mark {invoice.invoiceNumber} paid</DialogTitle>
          <DialogDescription>
            For a bank transfer or other payment made outside the gateway. Settles the invoice for{" "}
            {money(invoice.totalMinor, invoice.currencyCode)}, extends every outlet from its previous expiry, issues the
            tax invoice and pushes the new dates to the POS. Any open gateway session is superseded.
          </DialogDescription>
        </DialogHeader>
        <div className="grid gap-3 py-2">
          <div className="grid gap-2">
            <Label htmlFor="paidReference">Payment reference</Label>
            <Input id="paidReference" value={reference} onChange={(event) => setReference(event.target.value)} placeholder="Bank reference or receipt number" maxLength={120} />
          </div>
          <div className="grid gap-2">
            <Label htmlFor="paidEmail">Email the documents to</Label>
            <Input id="paidEmail" type="email" value={email} onChange={(event) => setEmail(event.target.value)} placeholder="Optional" maxLength={255} />
          </div>
          <div className="grid gap-2">
            <Label htmlFor="paidNote">Note</Label>
            <Textarea id="paidNote" rows={2} value={note} onChange={(event) => setNote(event.target.value)} placeholder="Recorded in the timeline" maxLength={500} />
          </div>
          <div className="grid gap-2">
            <Label htmlFor="paidProof">Proof of payment</Label>
            <Input
              id="paidProof"
              type="file"
              multiple
              accept={PROOF_ACCEPT}
              onChange={(event) => setFiles(Array.from(event.target.files ?? []).slice(0, 5))}
              className="h-auto py-1.5"
            />
            <span className="text-muted-foreground text-xs">
              {files.length > 0
                ? files.map((file) => file.name).join(", ")
                : "Bank slip, transfer screenshot or remittance PDF. Up to 5 files, 10 MB each. You can also attach them later."}
            </span>
          </div>
        </div>
        <DialogFooter>
          <Button variant="outline" size="sm" onClick={() => onOpenChange(false)} disabled={busy}>
            Cancel
          </Button>
          <Button
            size="sm"
            disabled={busy || !reference.trim()}
            onClick={() =>
              onConfirm(
                {
                  reference: reference.trim(),
                  ...(note.trim() ? { note: note.trim() } : {}),
                  ...(email.trim() ? { payerEmail: email.trim().toLowerCase() } : {}),
                },
                files
              )
            }
          >
            {busy ? "Recording…" : "Record payment"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

function PoNumberDialog({
  open,
  onOpenChange,
  current,
  busy,
  onConfirm,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  current: string | null
  busy: boolean
  onConfirm: (poNumber: string | null) => void
}) {
  const [value, setValue] = React.useState(current ?? "")
  React.useEffect(() => {
    if (open) setValue(current ?? "")
  }, [open, current])
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>Purchase order number</DialogTitle>
          <DialogDescription>
            The merchant&rsquo;s own PO number, printed on this document and copied to the tax invoice and receipt.
            Saving re-prints the document; the merchant&rsquo;s link shows it straight away.
          </DialogDescription>
        </DialogHeader>
        <div className="grid gap-2 py-2">
          <Label htmlFor="poNumber">PO number</Label>
          <Input id="poNumber" value={value} onChange={(event) => setValue(event.target.value)} placeholder="e.g. PO-2026-0142" maxLength={64} />
        </div>
        <DialogFooter>
          {current ? (
            <Button variant="ghost" size="sm" className="mr-auto" disabled={busy} onClick={() => onConfirm(null)}>
              Remove
            </Button>
          ) : null}
          <Button variant="outline" size="sm" onClick={() => onOpenChange(false)} disabled={busy}>
            Cancel
          </Button>
          <Button size="sm" disabled={busy || !value.trim() || value.trim() === current} onClick={() => onConfirm(value.trim())}>
            {busy ? "Saving…" : "Save PO number"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

function ResendEmailDialog({
  open,
  onOpenChange,
  currentEmail,
  busy,
  onConfirm,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  currentEmail: string | null
  busy: boolean
  onConfirm: (email: string | null) => void
}) {
  const [email, setEmail] = React.useState(currentEmail ?? "")
  React.useEffect(() => {
    if (open) setEmail(currentEmail ?? "")
  }, [open, currentEmail])
  const changed = email.trim().toLowerCase() !== (currentEmail ?? "")
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>Re-send the receipt and tax invoice</DialogTitle>
          <DialogDescription>
            Sends both PDFs again. Change the address to correct a typo the merchant made at payment; the new address
            is kept on the invoice.
          </DialogDescription>
        </DialogHeader>
        <div className="grid gap-2 py-2">
          <Label htmlFor="resendEmail">Send to</Label>
          <Input id="resendEmail" type="email" value={email} onChange={(event) => setEmail(event.target.value)} maxLength={255} />
        </div>
        <DialogFooter>
          <Button variant="outline" size="sm" onClick={() => onOpenChange(false)} disabled={busy}>
            Cancel
          </Button>
          <Button size="sm" disabled={busy || !email.trim()} onClick={() => onConfirm(changed ? email.trim().toLowerCase() : null)}>
            {busy ? "Sending…" : "Send"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

/**
 * The renewal's documents in one place: the proforma it was raised as, the
 * tax invoice issued against it on payment, and the receipt. They are one
 * renewal, so they share one page; a tax invoice's own URL redirects here.
 */
function DocumentsCard({ invoice, taxInvoice, isPaid }: { invoice: Invoice; taxInvoice: Invoice | null; isPaid: boolean }) {
  // `number` undefined: the document has no number of its own (a receipt).
  const rows: Array<{ key: string; label: string; number?: string | null; detail: string; href: string | null }> = [
    {
      key: "proforma",
      label: invoice.issuedAs === "quotation" ? "Quotation" : "Proforma invoice",
      number: invoice.invoiceNumber,
      detail: `Issued ${longDate(invoice.issueDate)} · due ${longDate(invoice.dueDate)}`,
      href: `/api/renewals/invoices/${invoice.id}/pdf`,
    },
    {
      key: "tax_invoice",
      label: "Tax invoice",
      number: taxInvoice?.invoiceNumber ?? null,
      detail: taxInvoice
        ? `Issued ${longDate(taxInvoice.issueDate)} against ${invoice.invoiceNumber}`
        : isPaid
          ? "Being issued by the post-payment steps"
          : "Issued automatically when the invoice is paid",
      href: taxInvoice ? `/api/renewals/invoices/${taxInvoice.id}/pdf` : null,
    },
    {
      key: "receipt",
      label: "Receipt",
      detail: isPaid
        ? invoice.receiptPdfObjectKey
          ? `Payment received ${shortDateTime(invoice.paidAt)}`
          : "Being produced by the post-payment steps"
        : "Issued automatically when the invoice is paid",
      href: isPaid && invoice.receiptPdfObjectKey ? `/api/renewals/invoices/${invoice.id}/pdf?document=receipt` : null,
    },
  ]

  return (
    // Clears the sticky page header when scrolled to.
    <Card id="documents" className="scroll-mt-20">
      <CardHeader>
        <CardTitle className="text-base">Documents</CardTitle>
        <CardDescription>
          One renewal, three documents: the {invoice.issuedAs === "quotation" ? "quotation" : "proforma"} the merchant
          pays, and the tax invoice and receipt issued once they have.
        </CardDescription>
      </CardHeader>
      <CardContent className="grid gap-3 [grid-template-columns:repeat(auto-fit,minmax(min(100%,220px),1fr))]">
        {rows.map((row) => (
          <div
            key={row.key}
            className={cn("flex flex-col gap-1 rounded-[var(--radius)] border px-4 py-3", !row.href && "bg-muted/30")}
          >
            <span className="text-muted-foreground text-xs">{row.label}</span>
            {row.number !== undefined ? (
              <span className={cn("font-mono text-sm", !row.number && "text-muted-foreground")}>{row.number ?? "—"}</span>
            ) : null}
            <span className="text-muted-foreground text-xs text-pretty">{row.detail}</span>
            {row.href ? (
              <Button variant="outline" size="sm" className="mt-1.5 self-start" asChild>
                <a href={row.href} target="_blank" rel="noreferrer">
                  Download PDF
                </a>
              </Button>
            ) : null}
          </div>
        ))}
      </CardContent>
    </Card>
  )
}

/**
 * Who the documents are billed to, from the franchise's billing profile. An
 * open proforma follows edits to the profile; a paid one, and its tax invoice,
 * keep what they were paid against.
 */
function BillToCard({ invoice }: { invoice: Invoice }) {
  const details = invoice.billTo
  // The PIC is snapshotted beside the profile, so a document may carry one
  // with no profile behind it: the profile is what the link edits.
  const hasProfileDetails = Boolean(
    details?.legalName ||
      details?.registrationNo ||
      details?.oldRegistrationNo ||
      details?.tin ||
      details?.sstNo ||
      details?.street
  )
  const lines = details
    ? [
        registrationLine(details),
        details.tin ? `TIN ${details.tin}` : null,
        details.sstNo ? `SST ${details.sstNo}` : null,
        details.picName?.trim() ?? null,
        ...addressLines(details),
        details.picPhone?.trim() ?? null,
      ].filter((line): line is string => Boolean(line))
    : []
  const open = !["paid", "cancelled", "superseded", "lapsed"].includes(invoice.status) && invoice.documentType === "proforma"
  return (
    <Card>
      <CardHeader>
        <CardTitle className="text-base">Bill To</CardTitle>
        <CardDescription>
          {open
            ? "From the franchise's billing profile. Editing the profile reprints this proforma."
            : "As printed on the paid documents. Later edits to the billing profile do not change them."}
        </CardDescription>
        <CardAction>
          <Button variant="ghost" size="sm" asChild>
            <Link href={`/renewal-retention/billing-profiles?q=${encodeURIComponent(invoice.franchiseId)}`}>
              {hasProfileDetails ? "Edit billing profile" : "Add billing profile"}
            </Link>
          </Button>
        </CardAction>
      </CardHeader>
      <CardContent>
        <div className="text-sm font-medium">{details?.legalName ?? invoice.companyName ?? `Franchise ${invoice.franchiseId}`}</div>
        {lines.length > 0 ? (
          <div className="text-muted-foreground mt-1 grid gap-0.5 text-xs">
            {lines.map((line, index) => (
              <span key={index}>{line}</span>
            ))}
          </div>
        ) : null}
        {!hasProfileDetails ? (
          <p className="text-muted-foreground mt-1 text-xs">
            No billing profile yet, so only the company name prints. Import the Bukku contacts or add the SSM and TIN by
            hand.
          </p>
        ) : null}
        {details?.bukkuContactCode ? (
          <div className="text-muted-foreground mt-2 text-xs">
            Bukku contact <span className="font-mono">{details.bukkuContactCode}</span>
          </div>
        ) : null}
      </CardContent>
    </Card>
  )
}

function fileSize(bytes: number): string {
  return bytes >= 1024 * 1024 ? `${(bytes / (1024 * 1024)).toFixed(1)} MB` : `${Math.max(1, Math.round(bytes / 1024))} KB`
}

/**
 * The bank slip, screenshot or remittance PDF behind a payment made outside
 * the gateway. Files open through the invoice's own route; removing one keeps
 * it in the timeline.
 */
function PaymentProofCard({
  invoiceId,
  proofs,
  paidOffline,
  canManage,
  busy,
  onAttach,
  onRemove,
}: {
  invoiceId: string
  proofs: Proof[]
  paidOffline: boolean
  canManage: boolean
  busy: boolean
  onAttach: (files: File[]) => void
  onRemove: (proofId: string) => void
}) {
  const input = React.useRef<HTMLInputElement>(null)
  return (
    <Card>
      <CardHeader>
        <CardTitle className="text-base">Payment proof</CardTitle>
        <CardDescription>
          {paidOffline && proofs.length === 0
            ? "Paid offline with no proof attached yet. Attach the bank slip or transfer screenshot the merchant sent."
            : "Bank slips, transfer screenshots or remittance advice for a payment made outside the gateway."}
        </CardDescription>
        {canManage ? (
          <CardAction>
            <input
              ref={input}
              type="file"
              multiple
              accept={PROOF_ACCEPT}
              className="hidden"
              onChange={(event) => {
                const files = Array.from(event.target.files ?? []).slice(0, 5)
                event.target.value = ""
                if (files.length > 0) onAttach(files)
              }}
            />
            <Button variant="outline" size="sm" disabled={busy} onClick={() => input.current?.click()}>
              Attach files
            </Button>
          </CardAction>
        ) : null}
      </CardHeader>
      <CardContent>
        {proofs.length === 0 ? (
          <p className="text-muted-foreground text-sm">Nothing attached.</p>
        ) : (
          <div className="grid gap-2">
            {proofs.map((proof) => (
              <div key={proof.id} className="flex items-center justify-between gap-3 rounded-md border px-3 py-2">
                <div className="flex min-w-0 flex-col">
                  <a
                    href={`/api/renewals/invoices/${invoiceId}/proofs/${proof.id}`}
                    target="_blank"
                    rel="noreferrer"
                    className="text-primary truncate text-sm hover:underline"
                  >
                    {proof.originalName}
                  </a>
                  <span className="text-muted-foreground text-xs">
                    {proof.contentType === "application/pdf" ? "PDF" : "Image"} · {fileSize(proof.sizeBytes)} · attached{" "}
                    {shortDateTime(proof.uploadedAt)}
                    {proof.uploadedByUserId ? ` by user ${proof.uploadedByUserId}` : ""}
                  </span>
                </div>
                {canManage ? (
                  <Button variant="ghost" size="sm" className="text-destructive" disabled={busy} onClick={() => onRemove(proof.id)}>
                    Remove
                  </Button>
                ) : null}
              </div>
            ))}
          </div>
        )}
      </CardContent>
    </Card>
  )
}
