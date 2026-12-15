import assert from "node:assert/strict"
import test from "node:test"

import * as XLSX from "xlsx"

import {
  BOOK_HOLD_PREFIX,
  BookFileError,
  MAX_BOOK_BYTES,
  MAX_BOOK_ROWS,
  addressParts,
  cellText,
  cleanIdentifier,
  isMalaysianMobile,
  isScientificNotation,
  parseBook,
  parseBookDate,
  parseBookFlags,
  parseBookPrice,
  parseLicencePlan,
  parsePaymentPlan,
  parseRenewalRange,
  phoneVariants,
  readBookWorkbook,
  readIdentifier,
  registrationType,
  ssmNumberDigits,
  splitPhoneCell,
} from "./book-import-parse.ts"

// Every company, person, number and address below is invented.
const HEADER = [
  "FID", "OID", "Company Name", "Franchise Name", "Outlet Name", "Expiry Date", "Branch", "Payment Plan",
  "Licence Plan", "Status", "Price", "Renewal Date", "Email 1", "Email 2", "Email 3", "Contact Number 1",
  "Contact Number 2", "Contact Number 3", "Merchant PIC 1", "Merchant PIC 2", "Merchant PIC 3",
  "Registration / ID No", "Old Registration No", "TIN", "SST Registration No", "Billing Address", "Shipping Address",
]

function bookRow(values: Partial<Record<string, string | number>>): Array<string | number | null> {
  return HEADER.map((heading) => values[heading] ?? null)
}

const BASE = {
  FID: "9001",
  OID: "1",
  "Company Name": "CONTOH KOPI SDN BHD",
  "Franchise Name": "Kopi Contoh",
  "Outlet Name": "Kopi Contoh Taman Uji",
  "Expiry Date": "30/06/2027",
  Branch: "SLURP",
  "Payment Plan": "ANNUALLY",
  "Licence Plan": "Essential",
  Status: "ACTIVE",
  Price: "1,200.00",
  "Email 1": "owner@contoh.test",
  "Contact Number 1": "012-345 6789",
  "Merchant PIC 1": "Aina Contoh",
}

test("cellText writes integers in full and trims text", () => {
  assert.equal(cellText(202001000101), "202001000101")
  assert.equal(cellText(1200), "1200")
  assert.equal(cellText("  a b  "), "a b")
  assert.equal(cellText("a\u00a0b"), "a b")
  assert.equal(cellText(null), "")
})

test("parseBookDate reads d/m/yyyy, Excel serials and ISO, and refuses impossible dates", () => {
  assert.equal(parseBookDate("30/06/2027"), "2027-06-30")
  assert.equal(parseBookDate("5/1/2027"), "2027-01-05")
  assert.equal(parseBookDate("2027-06-30"), "2027-06-30")
  assert.equal(parseBookDate(46568), "2027-06-30")
  assert.equal(parseBookDate("31/02/2027"), null)
  assert.equal(parseBookDate("06/30/2027"), null)
  assert.equal(parseBookDate(""), null)
  assert.equal(parseBookDate("next year"), null)
})

test("parseRenewalRange reads the book's DD MON YYYY - DD MON YYYY text", () => {
  assert.deepEqual(parseRenewalRange("28 FEB 2026 - 28 FEB 2027"), { start: "2026-02-28", end: "2027-02-28" })
  assert.deepEqual(parseRenewalRange("1 January 2026 – 1 July 2026"), { start: "2026-01-01", end: "2026-07-01" })
  assert.equal(parseRenewalRange("Feb 2026 to Feb 2027"), null)
})

test("parseBookPrice accepts 1234, 1234.5, 1234.50 and 1,234.50 only", () => {
  assert.deepEqual(parseBookPrice("1234"), { minor: 123400 })
  assert.deepEqual(parseBookPrice("1234.5"), { minor: 123450 })
  assert.deepEqual(parseBookPrice("1234.50"), { minor: 123450 })
  assert.deepEqual(parseBookPrice("1,234.50"), { minor: 123450 })
  assert.deepEqual(parseBookPrice("1,200.00"), { minor: 120000 })
  assert.deepEqual(parseBookPrice("1,234,567.00"), { minor: 123456700 })
  assert.deepEqual(parseBookPrice("RM 600"), { minor: 60000 })
  assert.deepEqual(parseBookPrice(1200), { minor: 120000 })
  assert.deepEqual(parseBookPrice(1200.5), { minor: 120050 })
  assert.deepEqual(parseBookPrice(""), { minor: null })

  // A decimal comma or a dot between thousands is refused, never guessed.
  for (const junk of ["12,00", "1.234,50", "1,23", "1234,5", "12,0000", "1.234.50", "1,234.567", "1 234.50", "-100", "TBC", "0.00"]) {
    const result = parseBookPrice(junk)
    assert.ok("error" in result, junk)
  }
  const result = parseBookPrice("12,00")
  assert.match("error" in result ? result.error : "", /use a dot for cents and commas only between thousands/)
  assert.ok("error" in parseBookPrice(1200.555))
  assert.ok("error" in parseBookPrice(0))
})

test("parsePaymentPlan maps the book's terms and nothing else", () => {
  assert.equal(parsePaymentPlan("ANNUALLY"), "annually")
  assert.equal(parsePaymentPlan(" annually "), "annually")
  assert.equal(parsePaymentPlan("BI-ANNUALLY"), "bi_annually")
  assert.equal(parsePaymentPlan("Half Yearly"), "bi_annually")
  assert.equal(parsePaymentPlan("6 MONTHS"), "bi_annually")
  assert.equal(parsePaymentPlan("MONTHLY"), null)
  assert.equal(parsePaymentPlan("YEARLY"), null)
  assert.equal(parsePaymentPlan(""), null)
})

test("parseLicencePlan keeps any licence as written, spaces collapsed", () => {
  for (const licence of ["ESSENTIAL", "MEAL", "PREMIUM", "FEAST", "PLUS", "SNACK", "2ND CENTRAL"]) {
    assert.equal(parseLicencePlan(licence), licence)
  }
  assert.equal(parseLicencePlan("  2ND   CENTRAL "), "2ND CENTRAL")
  assert.equal(parseLicencePlan("Snack"), "Snack")
  assert.equal(parseLicencePlan(""), null)
  assert.equal(parseLicencePlan(null), null)
})

test("parseBookFlags: off, hold or nothing; never on", () => {
  assert.deepEqual(parseBookFlags("SLURP", "ACTIVE").flags, {
    reseller: null,
    activity: { kind: "none" },
    hold: { kind: "none" },
    saysActive: true,
  })
  for (const status of ["", "ALMOST EXPIRY", "Account Renewed"]) {
    const { flags, warning } = parseBookFlags("SLURP", status)
    assert.deepEqual([flags.activity, flags.hold, flags.saysActive, warning], [{ kind: "none" }, { kind: "none" }, true, null], status)
  }

  assert.equal(parseBookFlags("CONTOH RESELLER", "ACTIVE").flags.reseller, "CONTOH RESELLER")
  assert.equal(parseBookFlags("SLURP", "ACTIVE").flags.reseller, null)

  for (const status of ["Closed", "Switched System", "Discontinued", "MIA", "TERMINATED", "Terminated"]) {
    const { flags } = parseBookFlags("SLURP", status)
    assert.deepEqual(flags.activity, { kind: "off", reason: `Status ${status}` }, status)
    assert.deepEqual(flags.hold, { kind: "none" })
    assert.equal(flags.saysActive, false)
  }
  assert.deepEqual(parseBookFlags("PLUS WITHDRAWN", "ACTIVE").flags.activity, { kind: "off", reason: "Branch PLUS WITHDRAWN" })

  const freeze = parseBookFlags("SLURP", "Freeze Acc/Temp Closed").flags
  assert.deepEqual(freeze.hold, { kind: "set", reason: `${BOOK_HOLD_PREFIX}Freeze Acc/Temp Closed` })
  assert.deepEqual(freeze.activity, { kind: "none" })
  assert.equal(freeze.saysActive, false)

  const unknown = parseBookFlags("SLURP", "Others")
  assert.deepEqual(unknown.flags, { reseller: null, activity: { kind: "none" }, hold: { kind: "none" }, saysActive: false })
  assert.match(unknown.warning ?? "", /"Others" is not one the import knows/)
  assert.equal(unknown.unknownStatus, "Others")

  // TERMINATED switches off like Closed; EXPIRED and INACTIVE stay report-only.
  assert.deepEqual(parseBookFlags("SLURP", "TERMINATED").flags.activity, { kind: "off", reason: "Status TERMINATED" })
  for (const status of ["EXPIRED", "INACTIVE"]) {
    const reported = parseBookFlags("SLURP", status)
    assert.deepEqual(reported.flags.activity, { kind: "none" }, status)
    assert.deepEqual(reported.flags.hold, { kind: "none" }, status)
    assert.equal(reported.unknownStatus, status)
  }
  assert.equal(parseBookFlags("SLURP", "ACTIVE").unknownStatus, undefined)
})

test("splitPhoneCell splits on every separator and keeps Malaysian mobiles only", () => {
  assert.deepEqual(splitPhoneCell("012-345 6789 / 019-876 5432"), {
    mobiles: ["+60123456789", "+60198765432"],
    dropped: [],
  })
  assert.deepEqual(splitPhoneCell("0123456789, 03-1234 5678 & 011-2345 6789\n0123456789"), {
    mobiles: ["+60123456789", "+601123456789"],
    dropped: ["03-1234 5678"],
  })
  // A number cell that lost its leading zero is still the same mobile.
  assert.deepEqual(splitPhoneCell(123456789).mobiles, ["+60123456789"])
  assert.deepEqual(splitPhoneCell("12").dropped, ["12"])
  assert.deepEqual(splitPhoneCell(""), { mobiles: [], dropped: [] })
})

test("isMalaysianMobile and phoneVariants", () => {
  assert.equal(isMalaysianMobile("+60123456789"), true)
  assert.equal(isMalaysianMobile("+601123456789"), true)
  assert.equal(isMalaysianMobile("+60312345678"), false)
  assert.deepEqual(phoneVariants("+60123456789"), ["+60123456789", "60123456789", "0123456789"])
})

test("identifiers: invisible characters, brackets, exponent notation and SSM type", () => {
  assert.equal(cleanIdentifier("(1234567-X)"), "1234567-X")
  assert.equal(cleanIdentifier("1234\u00ad567-X\u200b"), "1234567-X")
  assert.equal(cleanIdentifier("  "), null)
  assert.equal(isScientificNotation("2.01E+11"), true)
  assert.equal(isScientificNotation("202001000101"), false)
  assert.equal(registrationType("202001000101"), "BRN")
  assert.equal(registrationType("202003000101"), "BRN")
  assert.equal(registrationType("1234567-X"), null)
  assert.equal(registrationType(null), null)
})

test("readIdentifier takes the displayed text and refuses mangled numbers", () => {
  assert.deepEqual(readIdentifier("Registration", "202001000101", null, { expectedDigits: 12 }), { value: "202001000101", warning: null })
  // A number cell formatted to show every digit.
  assert.deepEqual(readIdentifier("Registration", 202001000101, "202001000101", { expectedDigits: 12 }), {
    value: "202001000101",
    warning: null,
  })
  // General format shows it in exponent form: digits lost.
  const exponent = readIdentifier("Registration", 202001000101, "2.02001E+11", { expectedDigits: 12 })
  assert.equal(exponent.value, null)
  assert.match(exponent.warning ?? "", /shows as "2.02001E\+11"/)
  // A MyKad number born in the 2000s lost its leading 0 as a number.
  const lost = readIdentifier("Registration", 50101101234, "50101101234", { expectedDigits: 12 })
  assert.equal(lost.value, null)
  assert.match(lost.warning ?? "", /11 digits, not 12, so its leading zeros are lost/)
  // The same digits typed as text are kept as typed.
  assert.equal(readIdentifier("Registration", "050101101234", null, { expectedDigits: 12 }).value, "050101101234")
  assert.equal(readIdentifier("TIN", "2.01E+11", null).value, null)
  assert.deepEqual(readIdentifier("TIN", "", null), { value: null, warning: null })
})

test("readIdentifier reads a 12-digit SSM number stored as a number, whatever it displays", () => {
  const ssm = { expectedDigits: 12, acceptSsmNumber: true }
  // Stored exactly; only the General format's display is shortened.
  assert.deepEqual(readIdentifier("Registration / ID No", 202001012345, "2.02001E+11", ssm), { value: "202001012345", warning: null })
  assert.deepEqual(readIdentifier("Registration / ID No", 199701004321, "1.99701E+11", ssm), { value: "199701004321", warning: null })
  assert.equal(ssmNumberDigits(202001012345), "202001012345")
  // Not an SSM year, not 12 digits, not whole, or text: today's rules.
  assert.equal(ssmNumberDigits(900101145555), null)
  assert.equal(ssmNumberDigits(20200101234), null)
  assert.equal(ssmNumberDigits(2020010123456), null)
  assert.equal(ssmNumberDigits(202001012345.5), null)
  assert.equal(ssmNumberDigits("202001012345"), null)
  const mykad = readIdentifier("Registration / ID No", 900101145555, "9.00101E+11", ssm)
  assert.equal(mykad.value, null)
  assert.match(mykad.warning ?? "", /shows as "9\.00101E\+11"/)
  const typed = readIdentifier("Registration / ID No", "2.02001E+11", null, ssm)
  assert.equal(typed.value, null, "exponent text has truly lost its digits")
  assert.match(typed.warning ?? "", /digits are lost/)
  // Other identifier columns never take the shortcut.
  assert.equal(readIdentifier("TIN", 202001012345, "2.02001E+11").value, null)
})

test("addressParts finds the postcode and state an address spells out", () => {
  assert.deepEqual(addressParts("NO 1, JALAN CONTOH 2\n43000 KAJANG\nSELANGOR"), { postcode: "43000", state: "Selangor" })
  assert.deepEqual(addressParts("LOT 9, 75000 Malacca"), { postcode: "75000", state: "Melaka" })
  assert.deepEqual(addressParts("Somewhere"), { postcode: null, state: null })
})

test("parseBook finds the header below title rows and reads a full row", () => {
  const book = parseBook([
    ["Renewal book 2027"],
    [],
    HEADER,
    bookRow({
      ...BASE,
      "Registration / ID No": "202001000101",
      "Old Registration No": "(1234567-X)",
      TIN: "c 12345678901",
      "Billing Address": "NO 1, JALAN CONTOH 2\n43000 KAJANG\nSELANGOR",
      "Shipping Address": "LOT 5, PASAR UJI",
      "Email 2": "Finance@Contoh.test ",
      "Merchant PIC 2": "Finance",
      "Contact Number 2": "019-876 5432",
    }),
  ])

  assert.equal(book.headerRow, 3)
  assert.deepEqual(book.missingColumns, [])
  assert.equal(book.rows.length, 1)
  const [row] = book.rows
  assert.equal(row.rowNumber, 4)
  assert.equal(row.fid, "9001")
  assert.equal(row.expiryDate, "2027-06-30")
  assert.equal(row.term, "annually")
  assert.equal(row.licence, "Essential")
  assert.equal(row.priceMinor, 120000)
  assert.deepEqual(row.errors, [])
  assert.deepEqual(row.warnings, [])
  assert.deepEqual(row.people, [
    { slot: 1, name: "Aina Contoh", email: "owner@contoh.test", mobiles: ["+60123456789"] },
    { slot: 2, name: "Finance", email: "finance@contoh.test", mobiles: ["+60198765432"] },
  ])
  assert.deepEqual(row.billing, {
    legalName: "CONTOH KOPI SDN BHD",
    registrationNo: "202001000101",
    regNoType: "BRN",
    oldRegistrationNo: "1234567-X",
    tin: "C12345678901",
    sstNo: null,
    street: "NO 1, JALAN CONTOH 2\n43000 KAJANG\nSELANGOR",
    postcode: "43000",
    state: "Selangor",
  })
  assert.equal(row.shipToAddress, "LOT 5, PASAR UJI")
})

test("parseBook matches headers case-insensitively and ignores spacing", () => {
  const header = HEADER.map((heading) => `  ${heading.toUpperCase().replace(/ /g, "  ")} `)
  header[header.indexOf("  LICENCE  PLAN ")] = "License Plan"
  const book = parseBook([header, bookRow(BASE)])
  assert.equal(book.rows[0].licence, "Essential")
  assert.equal(book.rows[0].priceMinor, 120000)
})

test("parseBook marks row errors and warnings without throwing", () => {
  const book = parseBook([
    HEADER,
    bookRow({ ...BASE, OID: "" }),
    bookRow({ ...BASE, OID: "2", "Payment Plan": "MONTHLY" }),
    bookRow({ ...BASE, OID: "3", Price: "free" }),
    bookRow({ ...BASE, OID: "4", "Renewal Date": "30 JUN 2026 - 30 JUN 2027", "Expiry Date": "30/06/2026" }),
    bookRow({ ...BASE, OID: "5", "Registration / ID No": "2.01E+11", "Email 1": "a@b.test, c@d.test" }),
    bookRow({ ...BASE, OID: "6", "Merchant PIC 1": "Ali\nSiti", "Contact Number 1": "03-1234 5678" }),
    bookRow({ ...BASE, OID: "7", "Email 1": "renewals@getslurp.com" }),
    bookRow({ ...BASE, OID: "8", "Merchant PIC 1": "", "Expiry Date": "" }),
    ["", "", ""],
  ])

  assert.equal(book.rows.length, 8, "the blank row is skipped")
  const [noOid, monthly, free, renewed, mangled, twoNames, internal, noName] = book.rows
  assert.match(noOid.errors[0], /OID is blank/)
  assert.match(monthly.errors[0], /MONTHLY/)
  assert.match(free.errors[0], /free/)
  assert.deepEqual(renewed.errors, [])
  assert.match(renewed.warnings.join(" "), /Renewal Date ends 2027-06-30, but Expiry Date is 2026-06-30/)
  assert.equal(mangled.billing.registrationNo, null)
  assert.match(mangled.warnings.join(" "), /2\.01E\+11/)
  assert.match(mangled.warnings.join(" "), /Email 1 .* not a usable address/)
  assert.equal(mangled.people.length, 0)
  assert.equal(twoNames.people[0].name, "Ali / Siti")
  assert.deepEqual(twoNames.people[0].mobiles, [])
  assert.match(twoNames.warnings.join(" "), /not a Malaysian mobile/)
  assert.equal(internal.people.length, 0)
  assert.match(internal.warnings.join(" "), /Slurp address/)
  assert.equal(noName.people[0].name, null)
  assert.match(noName.warnings.join(" "), /email address is used as the contact's name/)
  assert.match(noName.warnings.join(" "), /Expiry Date is blank/)
})

test("parseBook refuses a file without the columns it needs", () => {
  assert.throws(() => parseBook([["Name", "Email"], ["a", "b"]]), BookFileError)
  assert.throws(
    () => parseBook([["FID", "OID", "Expiry Date"], ["1", "1", "30/06/2027"]]),
    (error: unknown) => error instanceof BookFileError && /Payment Plan/.test(error.message)
  )
  assert.throws(() => parseBook([HEADER]), /no outlets/)
})

test("readBookWorkbook reads CSV cells as typed text", () => {
  const csv = Buffer.from(`${HEADER.join(",")}\n9001,1,X,,Y,05/01/2027,SLURP,ANNUALLY,,ACTIVE,"1,200.00"\n`)
  const cells = readBookWorkbook(csv)
  const book = parseBook(cells)
  assert.equal(book.rows[0].expiryDate, "2027-01-05", "05/01 stays 5 January, never May 1st")
  assert.equal(book.rows[0].priceMinor, 120000)
})

function xlsx(...sheets: Array<[string, XLSX.WorkSheet]>): Buffer {
  const workbook = XLSX.utils.book_new()
  for (const [name, sheet] of sheets) XLSX.utils.book_append_sheet(workbook, sheet, name)
  return XLSX.write(workbook, { type: "buffer", bookType: "xlsx" }) as Buffer
}

const column = (heading: string) => XLSX.utils.encode_col(HEADER.indexOf(heading))

test("readBookWorkbook reads identifiers and phones as the spreadsheet shows them", () => {
  const sheet = XLSX.utils.aoa_to_sheet([
    HEADER,
    bookRow({ ...BASE, OID: "1", "Registration / ID No": 202001000101 }),
    bookRow({ ...BASE, OID: "2", "Registration / ID No": 202001000101 }),
    bookRow({ ...BASE, OID: "3", "Registration / ID No": 50101101234, "Contact Number 1": 123456789 }),
    bookRow({ ...BASE, OID: "4", "Registration / ID No": 900101145555 }),
  ])
  // Row 3 has the column formatted to show every digit; row 2 is left General.
  sheet[`${column("Registration / ID No")}3`].z = "0"
  sheet[`${column("Registration / ID No")}4`].z = "0"
  const book = parseBook(readBookWorkbook(xlsx(["Main List", sheet])))
  const [general, formatted, lost, notSsm] = book.rows

  // General format shows 2.02001E+11, but the cell holds all twelve digits of an SSM number.
  assert.equal(general.billing.registrationNo, "202001000101")
  assert.equal(general.billing.regNoType, "BRN")
  assert.doesNotMatch(general.warnings.join(" "), /Registration/)
  // Twelve digits that are not an SSM year keep today's warning.
  assert.equal(notSsm.billing.registrationNo, null)
  assert.match(notSsm.warnings.join(" "), /Registration \/ ID No shows as "9\.00101E\+11"/)
  assert.equal(formatted.billing.registrationNo, "202001000101")
  assert.equal(formatted.billing.regNoType, "BRN")
  assert.equal(lost.billing.registrationNo, null)
  assert.match(lost.warnings.join(" "), /leading zeros are lost/)
  assert.deepEqual(lost.people[0].mobiles, [], "a mobile stored as a number lost its 0 and is not kept")
  assert.match(lost.warnings.join(" "), /Contact Number 1 "123456789" was stored as a number and lost its leading 0/)
})

test("readBookWorkbook reads the first sheet only", () => {
  const bytes = xlsx(["Read me", XLSX.utils.aoa_to_sheet([["Notes"]])], ["Main List", XLSX.utils.aoa_to_sheet([HEADER, bookRow(BASE)])])
  const cells = readBookWorkbook(bytes)
  assert.deepEqual(cells.values, [["Notes"]])
  assert.throws(() => parseBook(cells), BookFileError)

  const first = parseBook(readBookWorkbook(xlsx(["Main List", XLSX.utils.aoa_to_sheet([HEADER, bookRow(BASE)])])))
  assert.equal(first.rows[0].fid, "9001")
})

test("readBookWorkbook refuses files over 5 MB and sheets beyond the row cap, and clamps columns", () => {
  assert.throws(() => readBookWorkbook(Buffer.alloc(MAX_BOOK_BYTES + 1)), (error: unknown) => error instanceof BookFileError && /over 5 MB/.test(error.message))

  const long = XLSX.utils.aoa_to_sheet([HEADER, bookRow(BASE)])
  XLSX.utils.sheet_add_aoa(long, [["stray"]], { origin: `A${MAX_BOOK_ROWS + 100}` })
  assert.throws(
    () => readBookWorkbook(xlsx(["Main List", long])),
    (error: unknown) => error instanceof BookFileError && /runs to row 5100; the import reads at most 5000 outlets/.test(error.message)
  )

  const wide = XLSX.utils.aoa_to_sheet([HEADER, bookRow(BASE)])
  XLSX.utils.sheet_add_aoa(wide, [["far"]], { origin: "KZ2" })
  const cells = readBookWorkbook(xlsx(["Main List", wide]))
  assert.ok(cells.values.every((cellRow) => cellRow.length <= 200), "columns past 200 are not read")
  assert.equal(parseBook(cells).rows[0].fid, "9001")
})
