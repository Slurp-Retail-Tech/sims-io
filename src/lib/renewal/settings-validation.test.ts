import assert from "node:assert/strict"
import test from "node:test"

import { validateSettingsPatch } from "./settings-validation.ts"

test("an empty patch is valid and changes nothing", () => {
  assert.deepEqual(validateSettingsPatch({}), { ok: true, patch: {} })
})

test("offsets are de-duplicated and sorted furthest-first", () => {
  const result = validateSettingsPatch({ reminderOffsets: ["5", 15, 1, 5] })
  assert.deepEqual(result, { ok: true, patch: { reminderOffsets: [15, 5, 1] } })
})

test("an empty offset list is refused, because it would mean never remind", () => {
  const result = validateSettingsPatch({ reminderOffsets: [] })
  assert.equal(result.ok, false)
  assert.equal(!result.ok && result.errors[0].field, "reminderOffsets")
})

test("offsets must be whole days inside a year", () => {
  assert.equal(validateSettingsPatch({ reminderOffsets: [1.5] }).ok, false)
  assert.equal(validateSettingsPatch({ reminderOffsets: [-1] }).ok, false)
  assert.equal(validateSettingsPatch({ reminderOffsets: [400] }).ok, false)
})

test("percentages round to two decimals and stay within 0 to 100", () => {
  const result = validateSettingsPatch({ taxRatePercent: "8.125", overrideVarianceThresholdPct: 15 })
  assert.deepEqual(result, {
    ok: true,
    patch: { taxRatePercent: 8.13, overrideVarianceThresholdPct: 15 },
  })
  assert.equal(validateSettingsPatch({ taxRatePercent: 101 }).ok, false)
})

test("the send window is HH:MM and must end after it starts", () => {
  assert.deepEqual(validateSettingsPatch({ sendWindowStart: "09:00", sendWindowEnd: "18:00" }), {
    ok: true,
    patch: { sendWindowStart: "09:00:00", sendWindowEnd: "18:00:00" },
  })
  const backwards = validateSettingsPatch({ sendWindowStart: "18:00", sendWindowEnd: "09:00" })
  assert.equal(backwards.ok, false)
  assert.equal(!backwards.ok && backwards.errors[0].field, "sendWindowEnd")
  assert.equal(validateSettingsPatch({ sendWindowStart: "9am" }).ok, false)
})

test("the kill switch is a boolean, nothing looser", () => {
  assert.deepEqual(validateSettingsPatch({ dispatchEnabled: false }), {
    ok: true,
    patch: { dispatchEnabled: false },
  })
  assert.equal(validateSettingsPatch({ dispatchEnabled: "yes" }).ok, false)
})

test("a session expiry shorter than five minutes is refused", () => {
  assert.equal(validateSettingsPatch({ sessionExpiryMinutes: 2 }).ok, false)
  assert.deepEqual(validateSettingsPatch({ sessionExpiryMinutes: "1440" }), {
    ok: true,
    patch: { sessionExpiryMinutes: 1440 },
  })
})

test("optional text fields blank out to null", () => {
  assert.deepEqual(validateSettingsPatch({ respondioWhatsappChannelId: "  " }), {
    ok: true,
    patch: { respondioWhatsappChannelId: null },
  })
  assert.deepEqual(validateSettingsPatch({ bukkuDescriptionFormat: "{plan} · {outlet}" }), {
    ok: true,
    patch: { bukkuDescriptionFormat: "{plan} · {outlet}" },
  })
})

test("every error names its field, so the form can point at it", () => {
  const result = validateSettingsPatch({ graceWindowDays: "soon", maxSessionRetries: 99 })
  assert.equal(result.ok, false)
  assert.deepEqual(
    !result.ok ? result.errors.map((error) => error.field) : [],
    ["graceWindowDays", "maxSessionRetries"]
  )
})

test("the payment term, sales agent and bank remarks trim, and blank prints nothing", () => {
  assert.deepEqual(
    validateSettingsPatch({
      paymentTerm: "  NET30 ",
      defaultSalesAgent: " Aisyah Contoh ",
    }),
    { ok: true, patch: { paymentTerm: "NET30", defaultSalesAgent: "Aisyah Contoh" } }
  )
  assert.deepEqual(validateSettingsPatch({ paymentTerm: "   " }), {
    ok: true,
    patch: { paymentTerm: null },
  })
  assert.deepEqual(validateSettingsPatch({ bankTransferRemarks: "  " }), {
    ok: true,
    patch: { bankTransferRemarks: null },
  })
})

test("bank remarks keep one printed line per line, at most eight", () => {
  const lines = Array.from({ length: 8 }, (_, index) => `Line ${index + 1}`)
  const result = validateSettingsPatch({ bankTransferRemarks: `\n${lines.join("\n")}\n\n` })
  assert.deepEqual(result, { ok: true, patch: { bankTransferRemarks: lines.join("\n") } })

  const tooMany = validateSettingsPatch({
    bankTransferRemarks: [...lines, "Line 9"].join("\n"),
  })
  assert.equal(tooMany.ok, false)
  assert.equal(!tooMany.ok && tooMany.errors[0].field, "bankTransferRemarks")
})

test("a payment term or sales agent past its column width is refused", () => {
  assert.equal(validateSettingsPatch({ paymentTerm: "X".repeat(41) }).ok, false)
  assert.equal(validateSettingsPatch({ defaultSalesAgent: "X".repeat(121) }).ok, false)
})
// ---------------------------------------------------------------------------
// Pilot controls (migration 046)
// ---------------------------------------------------------------------------

const SAVED = {
  reminderOffsets: [15, 5, 1],
  readinessWindowDays: 30,
  proformaNumberPrefix: "PI",
  quotationNumberPrefix: "QT",
  taxInvoiceNumberPrefix: "INV",
}

test("accepts the pilot cadence: offsets 30, 15, 5, 1 with a 45-day readiness window", () => {
  const result = validateSettingsPatch({ reminderOffsets: [1, 5, 15, 30], readinessWindowDays: "45" }, SAVED)
  assert.deepEqual(result, { ok: true, patch: { reminderOffsets: [30, 15, 5, 1], readinessWindowDays: 45 } })
})

test("refuses a readiness window shorter than the furthest offset, judged on the saved values too", () => {
  // Saved window 30; a 40-day offset would be invoiced before the first warning.
  const raisedOffsets = validateSettingsPatch({ reminderOffsets: [40, 15, 5, 1] }, SAVED)
  assert.equal(raisedOffsets.ok, false)
  assert.equal(!raisedOffsets.ok && raisedOffsets.errors[0].field, "readinessWindowDays")

  const shrunkWindow = validateSettingsPatch({ readinessWindowDays: 10 }, SAVED)
  assert.equal(shrunkWindow.ok, false)

  assert.equal(validateSettingsPatch({ readinessWindowDays: 15 }, SAVED).ok, true, "equal to the furthest offset is enough")
})

test("leaves an unrelated change alone when the saved settings already break the window rule", () => {
  const broken = { ...SAVED, readinessWindowDays: 5 }
  assert.equal(validateSettingsPatch({ graceWindowDays: 20 }, broken).ok, true)
})

test("accepts the pilot scope and normalises a typed franchise list", () => {
  const result = validateSettingsPatch({ cycleScopeExpiryFrom: "2027-02-01", cycleScopeFranchiseIds: "501, 777" }, SAVED)
  assert.deepEqual(result, {
    ok: true,
    patch: { cycleScopeExpiryFrom: "2027-02-01", cycleScopeFranchiseIds: ["501", "777"] },
  })
  assert.deepEqual(validateSettingsPatch({ cycleScopeExpiryFrom: "", cycleScopeFranchiseIds: "" }, SAVED), {
    ok: true,
    patch: { cycleScopeExpiryFrom: null, cycleScopeFranchiseIds: [] },
  })
})

test("upper-cases prefixes and refuses ones outside 2 to 6 letters", () => {
  assert.deepEqual(validateSettingsPatch({ proformaNumberPrefix: " spi " }, SAVED), {
    ok: true,
    patch: { proformaNumberPrefix: "SPI" },
  })
  for (const value of ["P", "SLURPPI", "P1", 7]) {
    const result = validateSettingsPatch({ proformaNumberPrefix: value }, SAVED)
    assert.equal(result.ok, false, String(value))
    assert.equal(!result.ok && result.errors[0].field, "proformaNumberPrefix")
  }
})

test("refuses a prefix another document type already uses", () => {
  const result = validateSettingsPatch({ quotationNumberPrefix: "PI" }, SAVED)
  assert.equal(result.ok, false)
  assert.equal(!result.ok && result.errors[0].field, "quotationNumberPrefix")
  assert.equal(
    validateSettingsPatch({ proformaNumberPrefix: "QT", quotationNumberPrefix: "PI" }, SAVED).ok,
    true,
    "swapping two prefixes in one save is fine"
  )
})

test("accepts the POS closed statuses typed with commas or new lines, and blank as none", () => {
  assert.deepEqual(validateSettingsPatch({ posClosedStatuses: " Permanently closed, terminated\nTERMINATED ," }), {
    ok: true,
    patch: { posClosedStatuses: ["Permanently closed", "terminated"] },
  })
  assert.deepEqual(validateSettingsPatch({ posClosedStatuses: "" }), { ok: true, patch: { posClosedStatuses: [] } })
  assert.deepEqual(validateSettingsPatch({ posClosedStatuses: null }), { ok: true, patch: { posClosedStatuses: [] } })
  assert.deepEqual(validateSettingsPatch({ posClosedStatuses: ["Closed", 0] }), {
    ok: true,
    patch: { posClosedStatuses: ["Closed", "0"] },
  })
})

test("refuses a POS closed-status list it cannot store", () => {
  for (const value of [{ a: 1 }, [true], ["x".repeat(61)], Array.from({ length: 21 }, (_, index) => `S${index}`)]) {
    const result = validateSettingsPatch({ posClosedStatuses: value })
    assert.equal(result.ok, false, JSON.stringify(value).slice(0, 40))
    assert.equal(!result.ok && result.errors[0].field, "posClosedStatuses")
  }
})

test("the _v3 template switch takes on or off and nothing else", () => {
  assert.deepEqual(validateSettingsPatch({ whatsappV3TemplatesEnabled: true }), {
    ok: true,
    patch: { whatsappV3TemplatesEnabled: true },
  })
  assert.deepEqual(validateSettingsPatch({ whatsappV3TemplatesEnabled: false }), {
    ok: true,
    patch: { whatsappV3TemplatesEnabled: false },
  })
  for (const value of ["true", 1, null]) {
    const result = validateSettingsPatch({ whatsappV3TemplatesEnabled: value })
    assert.equal(result.ok, false)
    assert.deepEqual(result.ok ? null : result.errors, [{ field: "whatsappV3TemplatesEnabled", message: "On or off." }])
  }
})
