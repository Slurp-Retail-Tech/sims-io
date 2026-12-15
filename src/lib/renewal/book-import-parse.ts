/**
 * Reading the renewal book: one spreadsheet row per outlet, turned into the
 * typed values the import plans with.
 *
 * Every cell is read here and nowhere else, so each of the book's quirks is
 * handled once and tested: thousands commas in prices, several phone numbers
 * in one cell, registration numbers a spreadsheet turned into `2.01E+11`,
 * dates typed as `d/m/yyyy` or stored as Excel serials, and names on several
 * lines. A row that cannot be imported safely carries `errors`; a row that
 * can, but with something a person should look at, carries `warnings`.
 *
 * Pure apart from `readBookWorkbook`, which only turns file bytes into cell
 * arrays with the xlsx library, within fixed limits. No database, no
 * next/server.
 */

import * as XLSX from "xlsx"

import { isUsableEmail, toE164 } from "./pic-resolution.ts"
import { parseAmountToMinor } from "./money.ts"
import type { BillingTerm } from "./plan-resolution.ts"

/** A problem with the file itself (no header, no rows), shown to the person as is. */
export class BookFileError extends Error {}

/** More rows than this is not a renewal book; refuse rather than run for minutes. */
export const MAX_BOOK_ROWS = 5000

/** The largest file the import accepts. A renewal book is a few hundred kilobytes. */
export const MAX_BOOK_BYTES = 5 * 1024 * 1024

/** Rows above the header the reader looks through for it. */
const HEADER_SCAN_ROWS = 20

/** Columns past this are not read; the book has about thirty. */
const MAX_BOOK_COLUMNS = 200

/** Reading a book that takes longer than this is refused (see `readBookWorkbook`). */
const MAX_PARSE_MS = 15_000

/** Prefix on every hold reason the import writes, so it can tell its holds from staff ones. */
export const BOOK_HOLD_PREFIX = "Renewal book: "

/** Slurp's own mailbox domains. A renewal must never be addressed to ourselves. */
const INTERNAL_EMAIL_DOMAINS = ["getslurp.com"]

export type BookColumn =
  | "fid"
  | "oid"
  | "companyName"
  | "franchiseName"
  | "outletName"
  | "expiryDate"
  | "branch"
  | "paymentPlan"
  | "licencePlan"
  | "status"
  | "price"
  | "renewalDate"
  | "email1"
  | "email2"
  | "email3"
  | "contact1"
  | "contact2"
  | "contact3"
  | "pic1"
  | "pic2"
  | "pic3"
  | "registrationNo"
  | "oldRegistrationNo"
  | "tin"
  | "sstNo"
  | "billingAddress"
  | "shippingAddress"

/** Header text squashed to lowercase letters and digits, per column. */
const HEADER_ALIASES: Record<BookColumn, readonly string[]> = {
  fid: ["fid"],
  oid: ["oid"],
  companyName: ["companyname"],
  franchiseName: ["franchisename"],
  outletName: ["outletname"],
  expiryDate: ["expirydate"],
  branch: ["branch"],
  paymentPlan: ["paymentplan"],
  licencePlan: ["licenceplan", "licenseplan"],
  status: ["status"],
  price: ["price"],
  renewalDate: ["renewaldate"],
  email1: ["email1"],
  email2: ["email2"],
  email3: ["email3"],
  contact1: ["contactnumber1"],
  contact2: ["contactnumber2"],
  contact3: ["contactnumber3"],
  pic1: ["merchantpic1"],
  pic2: ["merchantpic2"],
  pic3: ["merchantpic3"],
  registrationNo: ["registrationidno", "registrationno"],
  oldRegistrationNo: ["oldregistrationno"],
  tin: ["tin"],
  sstNo: ["sstregistrationno", "sstno"],
  billingAddress: ["billingaddress"],
  shippingAddress: ["shippingaddress"],
}

const REQUIRED_COLUMNS: readonly BookColumn[] = ["fid", "oid", "expiryDate", "paymentPlan"]

const COLUMN_LABELS: Record<BookColumn, string> = {
  fid: "FID",
  oid: "OID",
  companyName: "Company Name",
  franchiseName: "Franchise Name",
  outletName: "Outlet Name",
  expiryDate: "Expiry Date",
  branch: "Branch",
  paymentPlan: "Payment Plan",
  licencePlan: "Licence Plan",
  status: "Status",
  price: "Price",
  renewalDate: "Renewal Date",
  email1: "Email 1",
  email2: "Email 2",
  email3: "Email 3",
  contact1: "Contact Number 1",
  contact2: "Contact Number 2",
  contact3: "Contact Number 3",
  pic1: "Merchant PIC 1",
  pic2: "Merchant PIC 2",
  pic3: "Merchant PIC 3",
  registrationNo: "Registration / ID No",
  oldRegistrationNo: "Old Registration No",
  tin: "TIN",
  sstNo: "SST Registration No",
  billingAddress: "Billing Address",
  shippingAddress: "Shipping Address",
}

/**
 * What the Branch and Status columns say about billing the outlet.
 *
 * The import only ever takes an outlet out of billing; it never puts one
 * back. A book that says active is compared with SIMS and reported, because
 * its Status lags POS and staff decisions.
 */
export type BookFlags = {
  /** The reseller's name when Branch names one. Null never moves an outlet back to Slurp billing. */
  reseller: string | null
  /** off: switch the outlet off for renewals, with the book's reason. none: leave it as SIMS has it. */
  activity: { kind: "off"; reason: string } | { kind: "none" }
  /** set: put the outlet on billing hold with this reason. none: leave it as SIMS has it. */
  hold: { kind: "set"; reason: string } | { kind: "none" }
  /** Status reads as trading (ACTIVE, ALMOST EXPIRY, Account Renewed or blank). Used only to report disagreements. */
  saysActive: boolean
}

/** One merchant person from a PIC / Email / Contact Number triple. */
export type BookPerson = {
  slot: 1 | 2 | 3
  /** Null when the PIC cell is blank; the planner falls back to the email. */
  name: string | null
  /** Lowercased and usable, or null. */
  email: string | null
  /** Malaysian mobiles in E.164, first one primary. */
  mobiles: string[]
}

export type BookBilling = {
  legalName: string | null
  registrationNo: string | null
  regNoType: string | null
  oldRegistrationNo: string | null
  tin: string | null
  sstNo: string | null
  street: string | null
  postcode: string | null
  state: string | null
}

export type ParsedBookRow = {
  /** The row's number in the sheet, counting the header, as a person sees it. */
  rowNumber: number
  fid: string
  oid: string
  companyName: string | null
  franchiseName: string | null
  outletName: string | null
  /** `YYYY-MM-DD`, or null when blank or unreadable. */
  expiryDate: string | null
  term: BillingTerm | null
  /**
   * The Licence Plan cell as written (trimmed, spaces collapsed), e.g.
   * "PREMIUM" or "2ND CENTRAL"; null when blank. The planner finds the plan
   * whose Licence matches it (see `resolveLicencePlan`).
   */
  licence: string | null
  priceMinor: number | null
  flags: BookFlags
  /** The Status cell when the import does not know it (e.g. "Others"); reported, nothing changes. */
  unknownStatus: string | null
  people: BookPerson[]
  billing: BookBilling
  shipToAddress: string | null
  errors: string[]
  warnings: string[]
}

export type ParsedBook = {
  /** Sheet row of the header, 1-based. */
  headerRow: number
  /** Optional columns the file does not have; their values read as blank. */
  missingColumns: string[]
  rows: ParsedBookRow[]
}

type Cell = string | number | boolean | null | undefined

/**
 * A sheet as two parallel grids: each cell's value, and the text the
 * spreadsheet displays for it. Identifier columns are read from the text, so
 * a registration number shown as `2.02E+11` is read as damaged, which it is.
 */
export type BookCells = {
  values: unknown[][]
  /** Null where only values are known (plain arrays in tests). */
  text: Array<Array<string | null>> | null
}

/**
 * Read an .xlsx or .csv file into rows of cells, within fixed limits, so a
 * hostile file cannot hold the server:
 *
 * - only the first sheet is parsed (`sheets: 0`);
 * - at most `MAX_BOOK_ROWS` data rows are parsed (`sheetRows`), and a sheet
 *   that declares more is refused rather than silently cut short;
 * - columns past `MAX_BOOK_COLUMNS` are not read, whatever range the sheet
 *   declares;
 * - a read that takes longer than `MAX_PARSE_MS` is refused. The parser is
 *   synchronous, so this bounds what is accepted, not how long one read can
 *   block; the size, row and column limits are what keep that short.
 *
 * `raw: true` keeps CSV cells as typed text, so `15/01/2027` is never
 * reinterpreted as an American date.
 */
export function readBookWorkbook(bytes: Buffer): BookCells {
  if (bytes.length > MAX_BOOK_BYTES) {
    throw new BookFileError(`The file is over ${MAX_BOOK_BYTES / 1024 / 1024} MB, which is far larger than a renewal book.`)
  }
  const rowLimit = MAX_BOOK_ROWS + HEADER_SCAN_ROWS + 1
  const started = Date.now()
  let workbook: XLSX.WorkBook
  try {
    workbook = XLSX.read(bytes, { type: "buffer", raw: true, cellDates: false, sheets: 0, sheetRows: rowLimit })
  } catch {
    throw new BookFileError("The file could not be read as a spreadsheet.")
  }
  const name = workbook.SheetNames[0]
  const sheet = name ? workbook.Sheets[name] : undefined
  if (!sheet || !sheet["!ref"]) {
    throw new BookFileError("The first sheet of the file is empty. Put the renewal book on the first sheet.")
  }
  const declared = XLSX.utils.decode_range(sheet["!fullref"] ?? sheet["!ref"])
  if (declared.e.r + 1 > rowLimit) {
    throw new BookFileError(
      `The first sheet runs to row ${declared.e.r + 1}; the import reads at most ${MAX_BOOK_ROWS} outlets. Delete the empty rows below the book, or split it.`
    )
  }
  const range = XLSX.utils.decode_range(sheet["!ref"])
  if (range.e.c >= MAX_BOOK_COLUMNS) {
    range.e.c = MAX_BOOK_COLUMNS - 1
    sheet["!ref"] = XLSX.utils.encode_range(range)
  }
  const values = XLSX.utils.sheet_to_json<unknown[]>(sheet, { header: 1, raw: true, defval: null, blankrows: true })
  const text = XLSX.utils.sheet_to_json<Array<string | null>>(sheet, { header: 1, raw: false, defval: null, blankrows: true })
  if (Date.now() - started > MAX_PARSE_MS) {
    throw new BookFileError("The file took too long to read. Save the renewal book again as a plain .xlsx or .csv and retry.")
  }
  return { values, text }
}

/** Lowercase letters and digits only: how headers are compared. */
function squash(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9]/g, "")
}

/** A cell as trimmed text. Numbers are written out in full, never in exponent form when integral. */
export function cellText(value: unknown): string {
  if (value === null || value === undefined) {
    return ""
  }
  if (typeof value === "number") {
    if (!Number.isFinite(value)) return ""
    return Number.isInteger(value) && Math.abs(value) < 1e21 ? value.toFixed(0) : String(value)
  }
  if (typeof value === "boolean") {
    return value ? "TRUE" : "FALSE"
  }
  return String(value)
    .replace(/\u00a0/g, " ")
    .replace(/\r\n?/g, "\n")
    .trim()
}

function blankToNull(value: string): string | null {
  const trimmed = value.trim()
  return trimmed === "" ? null : trimmed
}

/** Find the header row (the first holding both FID and OID) and map each column. */
function locateHeader(rows: readonly unknown[][]): { index: number; columns: Map<BookColumn, number> } {
  const scanLimit = Math.min(rows.length, 20)
  for (let index = 0; index < scanLimit; index += 1) {
    const cells = (rows[index] ?? []).map((cell) => squash(cellText(cell)))
    if (!cells.includes("fid") || !cells.includes("oid")) {
      continue
    }
    const columns = new Map<BookColumn, number>()
    for (const [column, aliases] of Object.entries(HEADER_ALIASES) as Array<[BookColumn, readonly string[]]>) {
      const position = cells.findIndex((cell) => aliases.includes(cell))
      if (position >= 0) {
        columns.set(column, position)
      }
    }
    return { index, columns }
  }
  throw new BookFileError("No header row was found. The book needs a row with FID and OID column headings.")
}

const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"]

function isoDate(year: number, month: number, day: number): string | null {
  if (year < 1900 || year > 2200 || month < 1 || month > 12 || day < 1) {
    return null
  }
  const date = new Date(Date.UTC(year, month - 1, day))
  if (date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day) {
    return null
  }
  return `${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`
}

/**
 * The Expiry Date cell as `YYYY-MM-DD`.
 *
 * The book writes `dd/mm/yyyy`, sometimes with a single-digit day or month.
 * An .xlsx date cell arrives as an Excel serial number. `YYYY-MM-DD` is
 * accepted too. Anything else is null: never guess between day and month.
 */
export function parseBookDate(value: unknown): string | null {
  if (typeof value === "number" && Number.isFinite(value)) {
    // Excel's day zero is 1899-12-30 once its 1900 leap-year bug is allowed for.
    if (value < 1 || value > 200000) return null
    const date = new Date(Date.UTC(1899, 11, 30) + Math.floor(value) * 86_400_000)
    return isoDate(date.getUTCFullYear(), date.getUTCMonth() + 1, date.getUTCDate())
  }
  const text = cellText(value)
  const dmy = /^(\d{1,2})[/.-](\d{1,2})[/.-](\d{4})$/.exec(text)
  if (dmy) {
    return isoDate(Number(dmy[3]), Number(dmy[2]), Number(dmy[1]))
  }
  const ymd = /^(\d{4})-(\d{2})-(\d{2})$/.exec(text)
  if (ymd) {
    return isoDate(Number(ymd[1]), Number(ymd[2]), Number(ymd[3]))
  }
  return null
}

/** `28 FEB 2026 - 28 FEB 2027` → its two dates, or null when it does not read that way. */
export function parseRenewalRange(value: unknown): { start: string; end: string } | null {
  const text = cellText(value)
  const match = /^(\d{1,2})\s+([a-z]{3,9})\.?\s+(\d{4})\s*[-–—]\s*(\d{1,2})\s+([a-z]{3,9})\.?\s+(\d{4})$/i.exec(text)
  if (!match) {
    return null
  }
  const month = (name: string) => MONTHS.indexOf(name.slice(0, 3).toLowerCase()) + 1
  const start = isoDate(Number(match[3]), month(match[2]), Number(match[1]))
  const end = isoDate(Number(match[6]), month(match[5]), Number(match[4]))
  return start && end ? { start, end } : null
}

/**
 * The Price cell in minor units.
 *
 * Accepted: a number cell, or text such as `1234`, `1234.5`, `1234.50` or
 * `1,234.50` (an optional `RM` in front). A comma is a thousands separator
 * only, in groups of three; the decimal mark is a dot. Anything else, e.g.
 * `12,00` or `1.234,50`, is an error rather than a guess, because a
 * decimal comma read as a thousands one multiplies the price by a hundred.
 * Blank is `{ minor: null }` (no price); zero or less is an error.
 */
export function parseBookPrice(value: unknown): { minor: number | null } | { error: string } {
  if (typeof value === "number") {
    const minor = Math.round(value * 100)
    if (!Number.isFinite(value) || minor <= 0 || Math.abs(value * 100 - minor) > 1e-6) {
      return { error: `Price "${value}" is not a usable amount.` }
    }
    return { minor }
  }
  const text = cellText(value)
  if (!text) {
    return { minor: null }
  }
  const amount = text.replace(/^rm\s*/i, "")
  if (!/^(\d{1,3}(,\d{3})+|\d+)(\.\d{1,2})?$/.test(amount)) {
    return { error: `Price "${text}" is not an amount like 1,200.00: use a dot for cents and commas only between thousands.` }
  }
  const minor = parseAmountToMinor(amount.replace(/,/g, ""))
  if (minor === null || minor <= 0) {
    return { error: `Price "${text}" is not a usable amount.` }
  }
  return { minor }
}

/** ANNUALLY → annually; BI-ANNUALLY, HALF YEARLY or 6 MONTHS → bi_annually; anything else null. */
export function parsePaymentPlan(value: unknown): BillingTerm | null {
  const key = cellText(value).toUpperCase().replace(/[^A-Z0-9]/g, "")
  if (key === "ANNUALLY") return "annually"
  if (key === "BIANNUALLY" || key === "HALFYEARLY" || key === "6MONTHS") return "bi_annually"
  return null
}

/**
 * The Licence Plan cell as written, trimmed with its spaces collapsed, or
 * null when blank. Any value is kept: which plan it means is decided against
 * the catalog's licences when planning, so a new licence needs only a plan.
 */
export function parseLicencePlan(value: unknown): string | null {
  const text = cellText(value).replace(/\s+/g, " ")
  return text ? text.slice(0, 120) : null
}

const ACTIVE_STATUSES = new Set(["ACTIVE", "ALMOST EXPIRY", "ACCOUNT RENEWED"])
const OFF_STATUSES = new Set(["CLOSED", "SWITCHED SYSTEM", "DISCONTINUED", "MIA", "TERMINATED"])

/**
 * Branch and Status as billing flags. The import only takes outlets out of
 * billing; it never switches one on, lifts a hold or moves one back to Slurp.
 *
 * - Branch with RESELLER: the reseller bills the merchant, so SIMS must not.
 * - Branch PLUS WITHDRAWN, and Status Closed / Switched System /
 *   Discontinued / MIA / Terminated: switch the outlet off for renewals.
 *   EXPIRED and INACTIVE are not in this list: they are reported only.
 * - Status Freeze (Freeze Acc/Temp Closed): a billing hold with the book's
 *   reason, so the outlet stays in view.
 * - Status ACTIVE, ALMOST EXPIRY, Account Renewed or blank: no change. The
 *   planner reports an outlet SIMS has off or on hold.
 * - Any other status (e.g. "Others"): no change, with a warning.
 */
export function parseBookFlags(
  branchValue: unknown,
  statusValue: unknown
): { flags: BookFlags; warning: string | null; unknownStatus?: string } {
  const branch = cellText(branchValue).replace(/\s+/g, " ")
  const branchKey = branch.toUpperCase()
  const statusText = cellText(statusValue).replace(/\s+/g, " ")
  const status = statusText.toUpperCase()

  const flags: BookFlags = {
    reseller: branchKey.includes("RESELLER") ? branch : null,
    activity: { kind: "none" },
    hold: { kind: "none" },
    saysActive: false,
  }

  if (branchKey === "PLUS WITHDRAWN") {
    return { flags: { ...flags, activity: { kind: "off", reason: "Branch PLUS WITHDRAWN" } }, warning: null }
  }
  if (!status || ACTIVE_STATUSES.has(status)) {
    return { flags: { ...flags, saysActive: true }, warning: null }
  }
  if (OFF_STATUSES.has(status)) {
    return { flags: { ...flags, activity: { kind: "off", reason: `Status ${statusText}` } }, warning: null }
  }
  if (status.startsWith("FREEZE")) {
    return { flags: { ...flags, hold: { kind: "set", reason: `${BOOK_HOLD_PREFIX}${statusText}` } }, warning: null }
  }
  return {
    flags,
    warning: `Status "${statusText}" is not one the import knows, so the outlet was left as SIMS has it.`,
    unknownStatus: statusText,
  }
}

/** A Malaysian mobile in E.164: +60 1x followed by seven or eight more digits. */
export function isMalaysianMobile(e164: string): boolean {
  return /^\+601\d{8,9}$/.test(e164)
}

/**
 * Every number in a Contact Number cell, split on `/`, `,`, `&`, `;` and line
 * breaks. Mobiles are kept in E.164; landlines and unreadable pieces are
 * returned separately so the row can say which were dropped.
 */
export function splitPhoneCell(value: unknown): { mobiles: string[]; dropped: string[] } {
  const text = cellText(value)
  const mobiles: string[] = []
  const dropped: string[] = []
  if (!text) {
    return { mobiles, dropped }
  }
  for (const piece of text.split(/[/,&;\n|]+/)) {
    const trimmed = piece.trim()
    if (!trimmed || !/\d/.test(trimmed)) {
      continue
    }
    const e164 = toE164(trimmed)
    if (e164 && isMalaysianMobile(e164)) {
      if (!mobiles.includes(e164)) mobiles.push(e164)
    } else {
      dropped.push(trimmed)
    }
  }
  return { mobiles, dropped }
}

/** The three ways a stored phone may be written, for exact duplicate lookups. */
export function phoneVariants(e164: string): string[] {
  const digits = e164.replace(/^\+/, "")
  const variants = [e164, digits]
  if (digits.startsWith("60")) {
    variants.push(`0${digits.slice(2)}`)
  }
  return variants
}

function isInternalEmail(email: string): boolean {
  const domain = email.split("@")[1] ?? ""
  return INTERNAL_EMAIL_DOMAINS.includes(domain)
}

/** A name cell with several names on separate lines reads as "Ali / Siti". */
function personName(value: unknown): string | null {
  const lines = cellText(value)
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean)
  return lines.length > 0 ? lines.join(" / ").slice(0, 255) : null
}

/** Strip invisible characters, wrapping brackets and doubled spaces from an identifier. */
export function cleanIdentifier(value: unknown): string | null {
  let text = cellText(value)
    .replace(/[\u00ad\u200b-\u200d\ufeff]/g, "")
    .replace(/\s+/g, " ")
    .trim()
  const wrapped = /^[([]\s*(.*?)\s*[)\]]$/.exec(text)
  if (wrapped) {
    text = wrapped[1]
  }
  return text || null
}

/** True for spreadsheet exponent notation such as `2.01E+11`: the digits are already lost. */
export function isScientificNotation(value: string): boolean {
  return /^\d+(\.\d+)?e[+-]?\d+$/i.test(value)
}

/** Digits a new-format SSM number or a MyKad number has. */
const REGISTRATION_DIGITS = 12

export type IdentifierOptions = {
  /** Digits a whole value has; a stored number with fewer has lost leading zeros. */
  expectedDigits?: number
  /**
   * Registration / ID No only: a cell stored as a whole number with exactly
   * twelve digits starting 19 or 20 (an SSM year) is that number's digits,
   * whatever the spreadsheet displays. A spreadsheet holds such a number
   * exactly; only its display (`2.02001E+11`) is shortened.
   */
  acceptSsmNumber?: boolean
}

/** A whole number of twelve digits starting with an SSM year (19xx or 20xx), as its digits. */
export function ssmNumberDigits(value: unknown): string | null {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value <= 0) {
    return null
  }
  const digits = value.toFixed(0)
  return /^(19|20)\d{10}$/.test(digits) ? digits : null
}

/**
 * An identifier column (registration, old registration, TIN, SST) read as the
 * spreadsheet displays it, or null with a warning when the spreadsheet has
 * damaged it. A value shown in exponent form (`2.01E+11`) has lost digits.
 * A registration number stored as a number with fewer than twelve digits has
 * lost its leading zeros (a MyKad number born in the 2000s starts with 0).
 * A damaged value is never written: a wrong SSM on an invoice is worse than
 * none. The one exception is `acceptSsmNumber` (see `IdentifierOptions`):
 * the cell's stored number, not its display, is read, and it is exact.
 */
export function readIdentifier(
  label: string,
  value: unknown,
  displayed: string | null,
  options: IdentifierOptions = {}
): { value: string | null; warning: string | null } {
  if (options.acceptSsmNumber) {
    const digits = ssmNumberDigits(value)
    if (digits) {
      return { value: digits, warning: null }
    }
  }
  const stored = typeof value === "number"
  const text = cleanIdentifier(stored ? (displayed ?? cellText(value)) : value)
  if (!text) {
    return { value: null, warning: null }
  }
  if (isScientificNotation(text)) {
    return {
      value: null,
      warning: `${label} shows as "${text}" in the spreadsheet, so its digits are lost; it was not used. Format the column as text and type it again.`,
    }
  }
  if (stored && options.expectedDigits && /^\d+$/.test(text) && text.length < options.expectedDigits) {
    return {
      value: null,
      warning: `${label} "${text}" was stored as a number with ${text.length} digits, not ${options.expectedDigits}, so its leading zeros are lost; it was not used.`,
    }
  }
  return { value: text, warning: null }
}

/**
 * A Contact Number cell as text. A mobile stored as a number has lost its
 * leading 0 (`123456789`); that cell is not used, with a warning, rather than
 * repaired by guessing.
 */
function phoneCellText(slot: 1 | 2 | 3, value: unknown, displayed: string | null, warnings: string[]): string {
  if (typeof value !== "number") {
    return cellText(value)
  }
  const text = (displayed ?? cellText(value)).trim()
  if (isScientificNotation(text) || /^1\d{8,9}$/.test(text)) {
    warnings.push(`Contact Number ${slot} "${text}" was stored as a number and lost its leading 0, so it was not kept. Format the column as text.`)
    return ""
  }
  return text
}

/**
 * The type of a new-format registration number: `BRN` for a 12-digit SSM
 * number (year, entity code 01–06, sequence). Anything else is left untyped,
 * and Bill To labels it "SSM" as it does today.
 */
export function registrationType(registrationNo: string | null): string | null {
  return registrationNo && /^(19|20)\d{2}0[1-6]\d{6}$/.test(registrationNo) ? "BRN" : null
}

const STATES: Array<[RegExp, string]> = [
  [/\bjohor\b/i, "Johor"],
  [/\bkedah\b/i, "Kedah"],
  [/\bkelantan\b/i, "Kelantan"],
  [/\b(melaka|malacca)\b/i, "Melaka"],
  [/\bnegeri sembilan\b/i, "Negeri Sembilan"],
  [/\bpahang\b/i, "Pahang"],
  [/\bperak\b/i, "Perak"],
  [/\bperlis\b/i, "Perlis"],
  [/\b(pulau pinang|penang)\b/i, "Pulau Pinang"],
  [/\bsabah\b/i, "Sabah"],
  [/\bsarawak\b/i, "Sarawak"],
  [/\bselangor\b/i, "Selangor"],
  [/\bterengganu\b/i, "Terengganu"],
  [/\b(kuala lumpur|w\.?p\.? kuala lumpur)\b/i, "Kuala Lumpur"],
  [/\blabuan\b/i, "Labuan"],
  [/\bputrajaya\b/i, "Putrajaya"],
]

/** A free-text address with trimmed lines and no blank ones. */
export function cleanAddress(value: unknown): string | null {
  const lines = cellText(value)
    .split("\n")
    .map((line) => line.replace(/\s+/g, " ").trim())
    .filter(Boolean)
  return lines.length > 0 ? lines.join("\n") : null
}

/** The postcode and state an address spells out, when it does. */
export function addressParts(address: string | null): { postcode: string | null; state: string | null } {
  if (!address) {
    return { postcode: null, state: null }
  }
  const postcodes = address.match(/\b\d{5}\b/g)
  const state = STATES.find(([pattern]) => pattern.test(address))?.[1] ?? null
  return { postcode: postcodes ? postcodes[postcodes.length - 1] : null, state }
}

/** Form labels pasted into an address cell, which would print on the invoice. */
function hasPastedFormText(address: string): boolean {
  return /\b(email|e-mail|phone number|phone|outlet name|name)\s*:/i.test(address)
}

function readPerson(
  slot: 1 | 2 | 3,
  nameValue: unknown,
  emailValue: unknown,
  phoneValue: unknown,
  phoneDisplayed: string | null,
  warnings: string[]
): BookPerson | null {
  const name = personName(nameValue)
  const emailText = cellText(emailValue).toLowerCase()
  const phones = splitPhoneCell(phoneCellText(slot, phoneValue, phoneDisplayed, warnings))

  for (const number of phones.dropped) {
    warnings.push(`Contact Number ${slot} "${number}" is not a Malaysian mobile, so it was not kept.`)
  }

  if (!name && !emailText && phones.mobiles.length === 0) {
    return null
  }
  if (!emailText) {
    warnings.push(
      slot === 1
        ? "Email 1 is blank, so there is no renewal PIC from this row."
        : `Merchant PIC ${slot} has no email, so they were not added as a CC.`
    )
    return null
  }
  if (!isUsableEmail(emailText)) {
    warnings.push(`Email ${slot} "${emailText}" is not a usable address, so it was not added.`)
    return null
  }
  if (isInternalEmail(emailText)) {
    warnings.push(`Email ${slot} is a Slurp address, so it was not added as a merchant contact.`)
    return null
  }
  if (!name) {
    warnings.push(`Merchant PIC ${slot} is blank, so the email address is used as the contact's name.`)
  }
  return { slot, name, email: emailText, mobiles: phones.mobiles }
}

/**
 * Parse the book's rows of cells into typed rows.
 *
 * Throws `BookFileError` when the file has no header with FID and OID, lacks
 * a required column, or has no data rows. Blank rows are skipped. Per-row
 * problems never throw; they become the row's errors and warnings.
 */
export function parseBook(input: readonly unknown[][] | BookCells): ParsedBook {
  const cells: readonly unknown[][] = Array.isArray(input) ? input : (input as BookCells).values
  const textGrid = Array.isArray(input) ? null : (input as BookCells).text
  const header = locateHeader(cells)
  const missingRequired = REQUIRED_COLUMNS.filter((column) => !header.columns.has(column))
  if (missingRequired.length > 0) {
    throw new BookFileError(
      `The header row has no ${missingRequired.map((column) => COLUMN_LABELS[column]).join(", ")} column.`
    )
  }
  const missingColumns = (Object.keys(HEADER_ALIASES) as BookColumn[])
    .filter((column) => !header.columns.has(column))
    .map((column) => COLUMN_LABELS[column])

  const rows: ParsedBookRow[] = []
  for (let index = header.index + 1; index < cells.length; index += 1) {
    const raw = cells[index] ?? []
    if (raw.every((cell) => cellText(cell) === "")) {
      continue
    }
    if (rows.length >= MAX_BOOK_ROWS) {
      throw new BookFileError(`The book has more than ${MAX_BOOK_ROWS} rows; split it before importing.`)
    }
    const get = (column: BookColumn): Cell => {
      const position = header.columns.get(column)
      return position === undefined ? null : (raw[position] as Cell)
    }
    const shown = (column: BookColumn): string | null => {
      const position = header.columns.get(column)
      return position === undefined ? null : (textGrid?.[index]?.[position] ?? null)
    }
    rows.push(parseRow(index + 1, get, shown))
  }

  if (rows.length === 0) {
    throw new BookFileError("The book has a header row but no outlets under it.")
  }
  return { headerRow: header.index + 1, missingColumns, rows }
}

function parseRow(
  rowNumber: number,
  get: (column: BookColumn) => Cell,
  shown: (column: BookColumn) => string | null
): ParsedBookRow {
  const errors: string[] = []
  const warnings: string[] = []

  const fid = cellText(get("fid"))
  const oid = cellText(get("oid"))
  if (!fid) errors.push("FID is blank.")
  if (!oid) errors.push("OID is blank, so the row cannot be matched to an outlet.")

  const expiryRaw = cellText(get("expiryDate"))
  const expiryDate = parseBookDate(get("expiryDate"))
  if (!expiryDate) {
    warnings.push(
      expiryRaw ? `Expiry Date "${expiryRaw}" is not a dd/mm/yyyy date.` : "Expiry Date is blank."
    )
  }

  const renewalText = cellText(get("renewalDate"))
  if (renewalText) {
    const range = parseRenewalRange(get("renewalDate"))
    if (!range) {
      warnings.push(`Renewal Date "${renewalText}" does not read as "DD MON YYYY - DD MON YYYY".`)
    } else if (expiryDate && range.end !== expiryDate) {
      warnings.push(`Renewal Date ends ${range.end}, but Expiry Date is ${expiryDate}.`)
    }
  }

  const term = parsePaymentPlan(get("paymentPlan"))
  if (!term) {
    const text = cellText(get("paymentPlan"))
    errors.push(
      text
        ? `Payment Plan "${text}" is not ANNUALLY, BI-ANNUALLY, HALF YEARLY or 6 MONTHS.`
        : "Payment Plan is blank."
    )
  }

  const licence = parseLicencePlan(get("licencePlan"))

  const price = parseBookPrice(get("price"))
  if ("error" in price) errors.push(price.error)

  const { flags, warning: flagWarning, unknownStatus } = parseBookFlags(get("branch"), get("status"))
  if (flagWarning) warnings.push(flagWarning)

  const people: BookPerson[] = []
  const triples: Array<[1 | 2 | 3, BookColumn, BookColumn, BookColumn]> = [
    [1, "pic1", "email1", "contact1"],
    [2, "pic2", "email2", "contact2"],
    [3, "pic3", "email3", "contact3"],
  ]
  for (const [slot, nameColumn, emailColumn, phoneColumn] of triples) {
    const person = readPerson(slot, get(nameColumn), get(emailColumn), get(phoneColumn), shown(phoneColumn), warnings)
    if (person) people.push(person)
  }

  const identifier = (column: BookColumn, options: IdentifierOptions = {}): string | null => {
    const read = readIdentifier(COLUMN_LABELS[column], get(column), shown(column), options)
    if (read.warning) warnings.push(read.warning)
    return read.value
  }
  const registrationNo = identifier("registrationNo", { expectedDigits: REGISTRATION_DIGITS, acceptSsmNumber: true })
  const oldRegistrationNo = identifier("oldRegistrationNo")
  const tin = identifier("tin")?.replace(/\s+/g, "").toUpperCase() ?? null
  const sstNo = identifier("sstNo")
  const street = cleanAddress(get("billingAddress"))
  if (street && hasPastedFormText(street)) {
    warnings.push("Billing Address contains pasted form labels (Email:, Name: …), which would print on the invoice.")
  }
  const parts = addressParts(street)

  return {
    rowNumber,
    fid,
    oid,
    companyName: blankToNull(cellText(get("companyName")).replace(/\s+/g, " ")),
    franchiseName: blankToNull(cellText(get("franchiseName"))),
    outletName: blankToNull(cellText(get("outletName"))),
    expiryDate,
    term,
    licence,
    priceMinor: "minor" in price ? price.minor : null,
    flags,
    unknownStatus: unknownStatus ?? null,
    people,
    billing: {
      legalName: blankToNull(cellText(get("companyName")).replace(/\s+/g, " ")),
      registrationNo,
      regNoType: registrationType(registrationNo),
      oldRegistrationNo,
      tin,
      sstNo,
      street,
      postcode: parts.postcode,
      state: parts.state,
    },
    shipToAddress: cleanAddress(get("shippingAddress")),
    errors,
    warnings,
  }
}
