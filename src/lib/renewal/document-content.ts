/**
 * What a renewal document says: the one source for the merchant's web page
 * and the printed PDF.
 *
 * The proforma, tax invoice and receipt are rendered twice: as the document
 * card on `/renew/{token}` and as a PDF. They used to be shaped separately,
 * and drifted: different column sets, different titles, "RM1,200.00" on paper
 * and "RM 1,200.00" on screen. Both now take their wording, figures and order
 * from here, and only decide how to draw it.
 *
 * Pure and runtime-free (no React, no database), so it is unit-tested and can
 * be imported by client components and the PDF renderer alike.
 */

export type DocumentKind = "proforma" | "tax_invoice" | "receipt"

/**
 * What the pre-payment document is called. A quotation is a proforma in
 * every respect but its title and number, for companies that will only pay
 * against one.
 */
export type IssuedAs = "proforma" | "quotation"

/**
 * The registered customer printed under Bill To: the franchise's billing
 * profile, matched from Bukku or entered by staff. Every field is optional;
 * a franchise with no profile prints its company name alone.
 */
export type BillToDetails = {
  legalName: string | null
  /** Bukku's Reg. No. Type: BRN (an SSM number), NRIC or PASSPORT. */
  regNoType: string | null
  registrationNo: string | null
  oldRegistrationNo: string | null
  tin: string | null
  sstNo: string | null
  street: string | null
  city: string | null
  state: string | null
  postcode: string | null
  country: string | null
  /**
   * The renewal PIC printed under Bill To, snapshotted onto the document when
   * it was issued so a later change of contact does not rewrite it. Optional:
   * billing profiles never carry them, only invoices do.
   */
  picName?: string | null
  picPhone?: string | null
}

export type DocumentSourceLine = {
  outletId: string
  outletName: string | null
  licensePlan: string | null
  /** The expiry this line renews from. */
  previousValidUntil: string | null
  /** The expiry it moved to, once extended; otherwise null. */
  newValidUntil: string | null
  catalogMinor: number | null
  adjustmentMinor: number
  amountMinor: number
  /**
   * The outlet's street address, snapshotted on the line when the document was
   * issued. Null or blank omits the address under Ship To.
   */
  shipToAddress?: string | null
}

/** Everything a document needs, from either the public view or the database. */
export type DocumentSource = {
  kind: DocumentKind
  /** The number this document carries: PI- or QT- for a proforma or receipt, INV- for a tax invoice. */
  invoiceNumber: string
  /**
   * What the pre-payment document was issued as. On a proforma or receipt,
   * this document; on a tax invoice, the one it settles. Defaults to proforma.
   */
  issuedAs?: IssuedAs
  /** The merchant's purchase order number, printed on every document of the renewal. */
  poNumber?: string | null
  /** On a tax invoice: the proforma (or quotation) it settles. */
  proformaNumber?: string | null
  /** On a receipt: the tax invoice issued against the payment. */
  taxInvoiceNumber?: string | null
  issueDate: string | null
  dueDate: string | null
  paidAt: string | null
  paidVia: "commercepay" | "manual" | null
  paymentReference: string | null
  companyName: string | null
  /**
   * The franchise's brand name from the POS merchant record (`merchants.name`),
   * which the heading names. Falls back to the company name on old rows.
   */
  franchiseName?: string | null
  /** The billing profile snapshotted on the document; null prints the company name alone. */
  billTo?: BillToDetails | null
  franchiseId: string
  paymentEmail: string | null
  /** The payment term printed in the meta block, e.g. NET30. Null prints no row. */
  paymentTerm?: string | null
  /** The sales agent printed in the meta block. Null prints no row. */
  salesAgent?: string | null
  /** Bank transfer details for the remarks block, one printed line per line. */
  bankTransferRemarks?: string | null
  isGrouped: boolean
  outletCount: number
  term: string
  /** The invoice's projected period end, for lines not yet extended. */
  periodEnd: string | null
  currencyCode: string
  lines: readonly DocumentSourceLine[]
  totals: { subtotalMinor: number; taxRatePercent: number; taxMinor: number; totalMinor: number }
}

export type DocMetaRow = { label: string; value: string; mono?: boolean }

export type DocumentLineRow = {
  key: string
  no: string
  description: string
  outlet: string
  /**
   * The outlet's street address, printed under the description on a grouped
   * invoice only: a single-outlet document prints it once, under Ship To.
   */
  address: string | null
  duration: string
  qty: string
  unitPrice: string
  amount: string
}

export type DocumentContent = {
  docTypeTitle: string
  docMeta: DocMetaRow[]
  billTo: { name: string; lines: string[] }
  shipTo: { name: string; lines: string[] }
  docTitle: string
  lines: DocumentLineRow[]
  subtotal: string
  taxVisible: boolean
  taxLabel: string
  tax: string
  totalLabel: string
  total: string
  /** Bank transfer details, one printed line per line; empty hides the block. */
  remarksLines: readonly string[]
  termsLines: readonly string[]
}

/** The three legal lines every renewal document carries. */
export const RENEWAL_TERMS_LINES: readonly string[] = [
  "Slurp! POS System is a cloud-based system with bi-annual/yearly subscription basis. Renewal is required to ensure the system is active and functional.",
  "Once renewed, payments are non-refundable.",
  "Accounts that are not renewed for more than 6 months will be permanently removed from our database and can not be recovered.",
]

export const DOC_TYPE_TITLES: Record<DocumentKind, string> = {
  proforma: "PROFORMA INVOICE",
  tax_invoice: "TAX INVOICE",
  receipt: "OFFICIAL RECEIPT",
}

/** The document's title: QUOTATION for a proforma issued as one. */
export function docTypeTitle(source: Pick<DocumentSource, "kind" | "issuedAs">): string {
  return source.kind === "proforma" && source.issuedAs === "quotation" ? "QUOTATION" : DOC_TYPE_TITLES[source.kind]
}

/** `proforma` or `quotation`, as running text calls it. */
export function documentLabel(issuedAs: IssuedAs | null | undefined): string {
  return issuedAs === "quotation" ? "quotation" : "proforma"
}

const TERM_LABELS: Record<string, string> = { annually: "1 year", bi_annually: "6 months" }
const TERM_DOC_LABELS: Record<string, string> = { annually: "YEARLY", bi_annually: "HALF-YEARLY" }
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"]

/** `RM 8,400.00`, spaced as the design writes it. */
export function docMoney(minor: number | null | undefined, currency = "MYR"): string {
  if (minor === null || minor === undefined) {
    return "—"
  }
  const negative = minor < 0
  const absolute = Math.abs(minor)
  const whole = String(Math.trunc(absolute / 100)).replace(/\B(?=(\d{3})+(?!\d))/g, ",")
  const prefix = currency === "MYR" ? "RM " : `${currency} `
  return `${negative ? "-" : ""}${prefix}${whole}.${String(absolute % 100).padStart(2, "0")}`
}

/**
 * `2026-10-02` (or a DATETIME starting with it) as `2 Oct 2026`. Read
 * literally, never through `Date`, so no timezone can shift it.
 */
export function docLongDate(value: string | null | undefined): string {
  if (!value) {
    return "—"
  }
  const match = /^(\d{4})-(\d{2})-(\d{2})/.exec(value)
  if (!match) {
    return value
  }
  return `${Number(match[3])} ${MONTHS[Number(match[2]) - 1] ?? match[2]} ${match[1]}`
}

/**
 * The same date as `08/10/2026`, the form the finance team writes it in.
 * Read literally, never through `Date`, so no timezone can shift it.
 */
export function docShortDate(value: string | null | undefined): string {
  if (!value) {
    return "—"
  }
  const match = /^(\d{4})-(\d{2})-(\d{2})/.exec(value)
  if (!match) {
    return value
  }
  return `${match[3]}/${match[2]}/${match[1]}`
}

/** `30 JAN 2025 - 30 JAN 2026`, as the manual document writes the subscription period. */
function docPeriod(start: string | null | undefined, end: string | null | undefined): string {
  return `${docLongDate(start).toUpperCase()} - ${docLongDate(end).toUpperCase()}`
}

function termDocLabel(term: string): string {
  return TERM_DOC_LABELS[term] ?? term.toUpperCase()
}

/** The name a document is addressed to: the registered name where known. */
export function billToName(source: Pick<DocumentSource, "billTo" | "companyName" | "franchiseId">): string {
  return source.billTo?.legalName?.trim() || source.companyName || `Franchise ${source.franchiseId}`
}

const REGISTRATION_LABELS: Record<string, string> = { BRN: "SSM", NRIC: "NRIC", PASSPORT: "Passport" }

/** `SSM 202103124055 (TR0241344-W)`: the new-format number, then the old one. */
export function registrationLine(details: BillToDetails): string | null {
  const numbers = [details.registrationNo, details.oldRegistrationNo].map((value) => value?.trim()).filter(Boolean)
  if (numbers.length === 0) {
    return null
  }
  const label = REGISTRATION_LABELS[details.regNoType?.toUpperCase() ?? ""] ?? "SSM"
  const [first, second] = numbers
  return `${label} ${first}${second && second !== first ? ` (${second})` : ""}`
}

/** One free-text address line: trimmed, no trailing or leading commas, no blank lines. */
function cleanAddressLine(line: string): string | null {
  const trimmed = line.trim().replace(/[\s,]+$/, "").replace(/^[\s,]+/, "")
  // Bukku's cells and the renewal book both carry "Email: …" lines; an address
  // block is not the place for one.
  return trimmed.length > 0 && !trimmed.includes("@") ? trimmed : null
}

/**
 * A free-text address as printed lines, at most four: the same rule Bill To
 * uses, without postcode/city/state appended, for an address already written
 * out in full by the renewal book.
 */
export function printedAddressLines(text: string | null | undefined): string[] {
  const lines = (text ?? "")
    .split(/\r?\n/)
    .map(cleanAddressLine)
    .filter((line): line is string => line !== null)
  if (lines.length <= 4) {
    return lines
  }
  return [...lines.slice(0, 3), lines.slice(3).join(", ")]
}

/**
 * The billing address as printed lines, at most four.
 *
 * Bukku's street cells are free text typed over years: trailing commas, an
 * `Email:` line, the outlet's trading name above the address. Email lines and
 * empty lines go; the postcode, city and state are appended unless the street
 * already spells them out.
 */
export function addressLines(details: BillToDetails): string[] {
  const street = (details.street ?? "")
    .split(/\r?\n/)
    .map(cleanAddressLine)
    .filter((line): line is string => line !== null)
  const lines = [...street]
  const written = street.join(" ").toUpperCase()
  const locality = [details.postcode, details.city]
    .map((value) => value?.trim())
    .filter((value): value is string => Boolean(value) && !written.includes(value!.toUpperCase()))
    .join(" ")
  if (locality) {
    lines.push(locality)
  }
  const state = details.state?.trim()
  if (state && !written.includes(state.toUpperCase())) {
    lines.push(state)
  }
  const country = details.country?.trim().toUpperCase()
  if (country && country !== "MY" && !written.includes(country)) {
    lines.push(country)
  }
  if (lines.length <= 4) {
    return lines
  }
  return [...lines.slice(0, 3), lines.slice(3).join(", ")]
}

export function buildBillTo(source: DocumentSource): { name: string; lines: string[] } {
  const lines: string[] = []
  const details = source.billTo
  if (details) {
    const registration = registrationLine(details)
    if (registration) lines.push(registration)
    if (details.tin?.trim()) lines.push(`TIN ${details.tin.trim()}`)
    if (details.sstNo?.trim()) lines.push(`SST ${details.sstNo.trim()}`)
    // The person the renewal is addressed to, as the manual document prints
    // them: name, then the address, then the number to call.
    if (details.picName?.trim()) lines.push(details.picName.trim())
    lines.push(...addressLines(details))
    if (details.picPhone?.trim()) lines.push(details.picPhone.trim())
  }
  if (source.paymentEmail) {
    lines.push(source.paymentEmail)
  }
  return { name: billToName(source), lines }
}

export function buildShipTo(source: DocumentSource): { name: string; lines: string[] } {
  const outletName = (line: DocumentSourceLine): string => line.outletName ?? `Outlet ${line.outletId}`

  if (source.isGrouped && source.lines.length > 1) {
    // Every outlet already names itself, and gives its own address, on its
    // line below. Repeating twenty of them here buried the line items pages
    // deep, so the grouped block only counts them.
    return {
      name: `${source.outletCount} outlets (see items)`,
      lines: [`FID ${source.franchiseId}`],
    }
  }

  const only = source.lines[0]
  return {
    name: `Outlet Name: ${only ? outletName(only) : "—"}`,
    // Null on an outlet with no address on file, and on every document issued
    // before the column existed, so the line is simply left out.
    lines: [...printedAddressLines(only?.shipToAddress), `OID ${only?.outletId ?? "—"}`, `FID ${source.franchiseId}`],
  }
}

/** What the heading reads: the Bukku export builds it from paid lines, not a whole document. */
export type DocTitleSource = Pick<
  DocumentSource,
  "franchiseName" | "billTo" | "companyName" | "franchiseId" | "isGrouped" | "outletCount" | "term"
> & { lines: ReadonlyArray<Pick<DocumentSourceLine, "outletId" | "outletName" | "licensePlan">> }

/** The one licence plan on the invoice, when every line shares it. */
function sharedLicensePlan(source: DocTitleSource): string | null {
  const plans = [
    ...new Set(
      source.lines
        .map((line) => (line.licensePlan ?? "").trim().toUpperCase())
        .filter((plan) => plan.length > 0)
    ),
  ]
  return plans.length === 1 ? plans[0] : null
}

export function buildDocTitle(source: DocTitleSource, suffix?: string): string {
  // The manual document heads with the franchise's trading name and the
  // outlet, not the billing entity: the merchant recognises the outlet.
  const who = (source.franchiseName?.trim() || billToName(source)).toUpperCase()
  const where =
    source.isGrouped || source.lines.length !== 1
      ? `${source.outletCount} ${source.outletCount === 1 ? "OUTLET" : "OUTLETS"}`
      : (source.lines[0]?.outletName ?? `OUTLET ${source.lines[0]?.outletId ?? "—"}`).toUpperCase()
  const plan = sharedLicensePlan(source)
  const product = plan ? `SLURP! ${plan} LICENSE RENEWAL` : "SLURP! LICENSE RENEWAL"
  return `(RN) ${who} @ ${where} - ${product} (${termDocLabel(source.term)})${suffix ? ` - ${suffix}` : ""}`
}

export function buildDocLines(source: DocumentSource): DocumentLineRow[] {
  const term = termDocLabel(source.term)
  // A single-outlet document prints its address once, under Ship To; a
  // grouped one prints each outlet's address on its own line.
  const addressOnLine = source.isGrouped && source.lines.length > 1
  return source.lines.map((line, index) => {
    const plan = (line.licensePlan ?? "SLURP").toUpperCase()
    // Before the licence is extended the line has no new expiry yet; the
    // invoice's projected period end is the date the term selector shows.
    const periodEnd = line.newValidUntil ?? source.periodEnd
    const address = addressOnLine ? printedAddressLines(line.shipToAddress).join(", ") : ""
    return {
      key: line.outletId,
      no: String(index + 1),
      description: `(RN) SLURP! ${plan} LICENSE RENEWAL (${term})`,
      outlet: `${(line.outletName ?? `OUTLET ${line.outletId}`).toUpperCase()} · OID ${line.outletId}`,
      address: address || null,
      duration: `SUBSCRIPTION DURATION: ${docPeriod(line.previousValidUntil, periodEnd)}`,
      qty: "1",
      // The price actually charged, which is the agreed price. The catalog
      // price and the difference stay in the data; no document prints
      // "catalog minus adjustment" any more.
      unitPrice: docMoney(line.amountMinor, source.currencyCode),
      amount: docMoney(line.amountMinor, source.currencyCode),
    }
  })
}

function paymentMethod(source: DocumentSource): string {
  return source.paidVia === "manual" ? "Bank transfer" : "CommercePay"
}

/** The payment term row, e.g. NET30. Hidden when no term is configured. */
function paymentTermRow(source: Pick<DocumentSource, "paymentTerm">): DocMetaRow[] {
  const term = source.paymentTerm?.trim()
  return term ? [{ label: "Payment Term", value: term }] : []
}

/** The sales agent row. Hidden when nobody is named, per document or per franchise. */
function salesAgentRow(source: Pick<DocumentSource, "salesAgent">): DocMetaRow[] {
  const agent = source.salesAgent?.trim()
  return agent ? [{ label: "Sales Agent", value: agent }] : []
}

export function buildDocMeta(source: DocumentSource): DocMetaRow[] {
  const reference = source.paymentReference ? [{ label: "Reference", value: source.paymentReference, mono: true }] : []
  const po = source.poNumber?.trim() ? [{ label: "PO No.", value: source.poNumber.trim(), mono: true }] : []
  const quotation = source.issuedAs === "quotation"
  switch (source.kind) {
    case "proforma":
      return [
        { label: "No.", value: source.invoiceNumber, mono: true },
        ...po,
        // dd/mm/yyyy, as the finance team writes it on the manual document.
        { label: "Date", value: docShortDate(source.issueDate) },
        ...paymentTermRow(source),
        ...salesAgentRow(source),
        // A quotation is an offer: its due date is how long the price holds.
        { label: quotation ? "Valid until" : "Due date", value: docShortDate(source.dueDate) },
        { label: "Term", value: TERM_LABELS[source.term] ?? source.term },
      ]
    case "receipt":
      return [
        { label: "No.", value: source.invoiceNumber, mono: true },
        ...po,
        { label: "Tax invoice", value: source.taxInvoiceNumber ?? "Pending", mono: Boolean(source.taxInvoiceNumber) },
        { label: "Date", value: docShortDate(source.paidAt) },
        ...paymentTermRow(source),
        ...salesAgentRow(source),
        { label: "Method", value: paymentMethod(source) },
        ...reference,
      ]
    case "tax_invoice":
      return [
        { label: "No.", value: source.invoiceNumber, mono: true },
        ...(source.proformaNumber
          ? [{ label: quotation ? "Quotation" : "Proforma", value: source.proformaNumber, mono: true }]
          : []),
        ...po,
        { label: "Date", value: docShortDate(source.issueDate) },
        ...paymentTermRow(source),
        ...salesAgentRow(source),
        { label: "Method", value: paymentMethod(source) },
        ...reference,
      ]
  }
}

/**
 * Bank transfer details as printed lines: one per line typed, blank lines
 * dropped, at most the eight the settings validator accepts. An email address
 * in here is meaningful (where to send proof of payment), so nothing is
 * filtered but blank lines.
 */
export function bankRemarkLines(text: string | null | undefined): string[] {
  return (text ?? "")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .slice(0, 8)
}

/** The whole document, in reading order. */
export function buildDocumentContent(source: DocumentSource): DocumentContent {
  const currency = source.currencyCode
  return {
    docTypeTitle: docTypeTitle(source),
    docMeta: buildDocMeta(source),
    billTo: buildBillTo(source),
    shipTo: buildShipTo(source),
    docTitle: buildDocTitle(source, source.kind === "proforma" ? undefined : "PAID"),
    lines: buildDocLines(source),
    subtotal: docMoney(source.totals.subtotalMinor, currency),
    taxVisible: source.totals.taxRatePercent > 0,
    taxLabel: `SST ${source.totals.taxRatePercent}% (exclusive)`,
    tax: docMoney(source.totals.taxMinor, currency),
    totalLabel: source.kind === "proforma" ? "Total due" : "Total paid",
    total: docMoney(source.totals.totalMinor, currency),
    // Payment is still being asked for on the pre-payment document only, so
    // that is where the bank transfer instructions belong; a receipt or tax
    // invoice records a payment already made.
    remarksLines: source.kind === "proforma" ? bankRemarkLines(source.bankTransferRemarks) : [],
    termsLines: RENEWAL_TERMS_LINES,
  }
}
