/**
 * The renewal message copy, in one place.
 *
 * Five dispatch types: three reminders, the receipt to the PIC, and the
 * payer documents email. WhatsApp copy is what is submitted to Meta for
 * template approval and must match the approved template body exactly;
 * email copy is sent as written. Both channels go through Respond.io.
 *
 * Every message opens with the same general greeting, "Dear Valued
 * Merchant,", rather than the PIC's name: the name on file is often a
 * cashier or a nickname, and a message forwarded inside the business should
 * still read correctly. Changing the greeting changed every WhatsApp body and
 * so the order of its parameters, which is why the templates carry a `_v2`
 * name: Meta must approve them as new templates before dispatch is switched
 * on, and a send can never pair the new parameters with an old body.
 *
 * Variables are `{name}` placeholders substituted at send time. Keeping the
 * copy here, rather than in the dispatch job, means the Templates page shows
 * exactly what a merchant will receive and a copy change is one edit.
 *
 * Pure and runtime-free so substitution is unit-tested.
 */

export type TemplateKey =
  | "reminder_first"
  | "reminder_second"
  | "reminder_final"
  | "receipt"
  | "payer_documents"

/** The greeting every renewal message opens with. */
export const GREETING = "Dear Valued Merchant,"

export type TemplateVariables = {
  /** The recipient's name. No longer in the copy; kept for templates that may want it. */
  picName: string
  /** `proforma` or `quotation`: what the merchant was sent. */
  documentLabel: string
  companyName: string
  outletCount: number
  expiryDate: string
  daysToExpiry: number
  invoiceNumber: string
  /**
   * The 1-year total, or the invoice total when there is no 1-year quote.
   * Only the WhatsApp reminder bodies still use it, because they are
   * Meta-approved as written (see `whatsappBody`).
   */
  totalAnnual: string
  totalBiAnnual: string | null
  /** The invoice's own total on its current term (`term`). */
  totalCurrent: string
  /**
   * The other term, when the invoice can take it (`availableTermsForInvoice`),
   * and its total. Null when it cannot: an outlet whose agreed price covers
   * one term is never told it can choose the other.
   */
  otherTerm: string | null
  totalOther: string | null
  /** "1 year" or "6 months": the invoice's current term. */
  term: string
  newExpiryDate: string
  amountPaid: string
  taxInvoiceNumber: string
  periodStart: string
  periodEnd: string
  graceDays: number
}

export type MessageTemplate = {
  key: TemplateKey
  label: string
  /** Meta template name, or null where the type is email-only. */
  whatsappTemplate: string | null
  whatsappBody: string | null
  whatsappButton: string | null
  whatsappNote: string
  emailSubject: string
  emailBody: string
  emailNote: string
  /** Whether the email carries the receipt and tax invoice PDFs. */
  emailAttachments: boolean
}

const outlets = (count: number) => (count === 1 ? "1 outlet" : `${count} outlets`)

export const MESSAGE_TEMPLATES: readonly MessageTemplate[] = [
  {
    key: "reminder_first",
    label: "T-15 reminder",
    whatsappTemplate: "renewal_reminder_first_v2",
    whatsappBody:
      "Dear Valued Merchant,\n\n{companyName}'s Slurp licence for {outletCount} expires on {expiryDate}, {daysToExpiry} days from today.\n\nYour {documentLabel} {invoiceNumber} is ready. You can review it, choose a 1-year or 6-month term, and pay online.",
    whatsappButton: "View and renew",
    whatsappNote: "Sent at T-15 to the renewal PIC and every CC contact with WhatsApp enabled.",
    emailSubject: "Renewal due in {daysToExpiry} days: {companyName} ({outletCount})",
    emailBody:
      "Dear Valued Merchant,\n\n{companyName}'s Slurp licence for {outletCount} expires on {expiryDate}.\n\n{documentLabelCapital} {invoiceNumber} totals {totalCurrent} for {term}.{termSwitchSentence} Opening the link shows the new expiry date, lets you print the {documentLabel}, and lets you pay by card or FPX.\n\nSlurp Renewals",
    emailNote: "One dispatch row per recipient and channel. A failure on one channel is retried only on that channel.",
    emailAttachments: false,
  },
  {
    key: "reminder_second",
    label: "T-5 reminder",
    whatsappTemplate: "renewal_reminder_second_v2",
    whatsappBody:
      "Dear Valued Merchant,\n\nA reminder that {companyName}'s licence for {outletCount} expires on {expiryDate}, {daysToExpiry} days away.\n\n{documentLabelCapital} {invoiceNumber} · {totalAnnual} at the 1-year term.",
    whatsappButton: "View and renew",
    whatsappNote: "Sent at T-5 against the same invoice created at T-15. No new number.",
    emailSubject: "Renewal due in {daysToExpiry} days: {companyName} ({outletCount})",
    emailBody:
      "Dear Valued Merchant,\n\n{companyName}'s licence for {outletCount} expires on {expiryDate}, in {daysToExpiry} days.\n\n{documentLabelCapital} {invoiceNumber} is still open at {totalCurrent} for {term}{otherTermClause}.\n\nSlurp Renewals",
    emailNote: "The T-5 and T-1 runs reuse the invoice created at T-15, so the merchant's existing link keeps working.",
    emailAttachments: false,
  },
  {
    key: "reminder_final",
    label: "T-1 reminder",
    whatsappTemplate: "renewal_reminder_final_v2",
    whatsappBody:
      "Dear Valued Merchant,\n\n{companyName}'s licence for {outletCount} expires tomorrow, {expiryDate}.\n\nRenewing today keeps every outlet running without interruption.",
    whatsappButton: "Renew now",
    whatsappNote: "The last message in the cadence. There is no post-expiry chase.",
    emailSubject: "Renewal due tomorrow: {companyName} ({outletCount})",
    emailBody:
      "Dear Valued Merchant,\n\n{companyName}'s licence for {outletCount} expires tomorrow, {expiryDate}.\n\n{documentLabelCapital} {invoiceNumber} · {totalCurrent} for {term}. The renewal link stays payable for {graceDays} days after expiry, and a payment inside that window still extends from {expiryDate}.\n\nSlurp Renewals",
    emailNote: "Cadence ends here. Follow-up on a non-renewed subscription is worked from the Renewal List.",
    emailAttachments: false,
  },
  {
    key: "receipt",
    label: "Receipt to PIC",
    whatsappTemplate: "renewal_payment_receipt_v2",
    whatsappBody:
      "Dear Valued Merchant,\n\nPayment received. Thank you.\n\n{companyName} · {outletCount} renewed for {term}.\nAmount: {amountPaid}\nNew expiry: {newExpiryDate}\n\nYour receipt and tax invoice are ready.",
    whatsappButton: "View receipt",
    whatsappNote: "Sent on confirmed payment to the PIC and CC contacts, carrying a link to the receipt page.",
    emailSubject: "Payment received: {companyName} renewal",
    emailBody:
      "Dear Valued Merchant,\n\nWe have received {amountPaid} for {companyName}'s renewal. {outletCountCapital} now valid until {newExpiryDate}.\n\nThe receipt and tax invoice are on the receipt page, and were emailed to the address entered at payment.\n\nSlurp Renewals",
    emailNote: "Where the payer email matches the PIC's, one email is sent and the PIC's email receipt is suppressed. Their WhatsApp receipt still goes out.",
    emailAttachments: false,
  },
  {
    key: "payer_documents",
    label: "Payer documents",
    whatsappTemplate: null,
    whatsappBody: null,
    whatsappButton: null,
    whatsappNote: "Email only. It carries the PDFs to whoever paid, who may not be a WhatsApp contact at all.",
    emailSubject: "Your receipt and tax invoice: {companyName}",
    emailBody:
      "Dear Valued Merchant,\n\nThank you for your payment of {amountPaid}.\n\nAttached are the receipt and the tax invoice {taxInvoiceNumber} for {companyName}, covering {outletCount} for the period {periodStart} to {periodEnd}.\n\nSlurp Renewals",
    emailNote: "Sent immediately on confirmed payment. A payer who is not already a Respond.io contact is created as one, tagged renewal-payer, with the conversation closed immediately.",
    emailAttachments: true,
  },
]

export function getTemplate(key: TemplateKey): MessageTemplate {
  const template = MESSAGE_TEMPLATES.find((entry) => entry.key === key)
  if (!template) {
    throw new Error(`Unknown message template: ${key}`)
  }
  return template
}

/**
 * Substitute `{name}` placeholders. An unknown placeholder is left in place
 * rather than silently blanked, so a typo in a template is visible in the
 * preview instead of producing a message with a hole in it.
 */
export function renderTemplate(text: string, variables: TemplateVariables): string {
  const values: Record<string, string> = {
    picName: variables.picName,
    documentLabel: variables.documentLabel,
    documentLabelCapital: variables.documentLabel.charAt(0).toUpperCase() + variables.documentLabel.slice(1),
    companyName: variables.companyName,
    outletCount: outlets(variables.outletCount),
    outletCountCapital:
      variables.outletCount === 1 ? "The outlet is" : `All ${variables.outletCount} outlets are`,
    expiryDate: variables.expiryDate,
    daysToExpiry: String(variables.daysToExpiry),
    invoiceNumber: variables.invoiceNumber,
    totalAnnual: variables.totalAnnual,
    totalCurrent: variables.totalCurrent,
    otherTermClause:
      variables.otherTerm && variables.totalOther ? `, or ${variables.totalOther} for ${variables.otherTerm}` : "",
    termSwitchSentence:
      variables.otherTerm && variables.totalOther
        ? ` You can switch to ${variables.otherTerm} (${variables.totalOther}) on the renewal page.`
        : "",
    term: variables.term,
    newExpiryDate: variables.newExpiryDate,
    amountPaid: variables.amountPaid,
    taxInvoiceNumber: variables.taxInvoiceNumber,
    periodStart: variables.periodStart,
    periodEnd: variables.periodEnd,
    graceDays: String(variables.graceDays),
  }
  return text.replace(/\{([a-zA-Z]+)\}/g, (match, name: string) =>
    name in values ? values[name] : match
  )
}

/** Sample values for the Templates page preview. */
export const SAMPLE_VARIABLES: TemplateVariables = {
  picName: "Tan Wei Ling",
  documentLabel: "proforma",
  companyName: "Teh Tarik House",
  outletCount: 6,
  expiryDate: "2 Oct 2026",
  daysToExpiry: 15,
  invoiceNumber: "PI-2026/09-014",
  totalAnnual: "RM 8,400.00",
  totalBiAnnual: "RM 4,900.00",
  totalCurrent: "RM 8,400.00",
  otherTerm: "6 months",
  totalOther: "RM 4,900.00",
  term: "1 year",
  newExpiryDate: "2 Oct 2027",
  amountPaid: "RM 8,400.00",
  taxInvoiceNumber: "INV-2026/09-014",
  periodStart: "2 Oct 2026",
  periodEnd: "2 Oct 2027",
  graceDays: 30,
}
