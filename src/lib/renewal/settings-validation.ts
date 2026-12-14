/**
 * Validating a change to the renewal settings.
 *
 * Every field is optional: the page sends what changed. Each accepted value is
 * normalised into what the column stores, and every rejection names the field
 * so the form can point at it.
 *
 * Pure and runtime-free so the rules are unit-tested under `node --test`.
 */

import { validateScopeInput } from "./cycle-scope.ts"
import { isValidNumberPrefix } from "./numbering.ts"
import type { BillingTerm } from "./plan-resolution.ts"
import {
  parsePosClosedStatuses,
  POS_CLOSED_STATUS_MAX_COUNT,
  POS_CLOSED_STATUS_MAX_LENGTH,
} from "./subscription-sync.ts"

export type SettingsPatchInput = {
  reminderOffsets?: unknown
  readinessWindowDays?: unknown
  defaultBillingPlan?: unknown
  taxRatePercent?: unknown
  overrideVarianceThresholdPct?: unknown
  graceWindowDays?: unknown
  dispatchEnabled?: unknown
  sendWindowStart?: unknown
  sendWindowEnd?: unknown
  sessionExpiryMinutes?: unknown
  maxSessionRetries?: unknown
  receiptPollCeilingSeconds?: unknown
  respondioWhatsappChannelId?: unknown
  whatsappV3TemplatesEnabled?: unknown
  bukkuDescriptionFormat?: unknown
  bukkuAccountCode?: unknown
  bukkuTaxCode?: unknown
  bukkuClassificationCode?: unknown
  sellerName?: unknown
  sellerRegistrationNo?: unknown
  sellerAddress?: unknown
  sellerContact?: unknown
  paymentTerm?: unknown
  bankTransferRemarks?: unknown
  defaultSalesAgent?: unknown
  // Pilot controls (migration 046).
  cycleScopeExpiryFrom?: unknown
  cycleScopeFranchiseIds?: unknown
  proformaNumberPrefix?: unknown
  quotationNumberPrefix?: unknown
  taxInvoiceNumberPrefix?: unknown
  posClosedStatuses?: unknown
}

export type SettingsPatch = {
  reminderOffsets?: number[]
  readinessWindowDays?: number
  defaultBillingPlan?: BillingTerm
  taxRatePercent?: number
  overrideVarianceThresholdPct?: number
  graceWindowDays?: number
  dispatchEnabled?: boolean
  sendWindowStart?: string
  sendWindowEnd?: string
  sessionExpiryMinutes?: number
  maxSessionRetries?: number
  receiptPollCeilingSeconds?: number
  respondioWhatsappChannelId?: string | null
  whatsappV3TemplatesEnabled?: boolean
  bukkuDescriptionFormat?: string | null
  bukkuAccountCode?: string | null
  bukkuTaxCode?: string | null
  bukkuClassificationCode?: string | null
  sellerName?: string | null
  sellerRegistrationNo?: string | null
  /** Newline-separated; one printed line per line. */
  sellerAddress?: string | null
  /** Newline-separated; phone, email, website, one per line. */
  sellerContact?: string | null
  /** Printed in the meta block, e.g. NET30. Null prints no row. */
  paymentTerm?: string | null
  /** Bank transfer details for the remarks block. Newline-separated; null hides it. */
  bankTransferRemarks?: string | null
  /** The sales agent named on every document, unless the franchise names its own. */
  defaultSalesAgent?: string | null
  // Pilot controls (migration 046).
  cycleScopeExpiryFrom?: string | null
  cycleScopeFranchiseIds?: string[]
  proformaNumberPrefix?: string
  quotationNumberPrefix?: string
  taxInvoiceNumberPrefix?: string
  posClosedStatuses?: string[]
}

/** What the cross-field rules need from the settings as they stand. */
export type CurrentSettingsForValidation = {
  reminderOffsets: number[]
  readinessWindowDays: number
  proformaNumberPrefix: string
  quotationNumberPrefix: string
  taxInvoiceNumberPrefix: string
}

const PREFIX_FIELDS = ["proformaNumberPrefix", "quotationNumberPrefix", "taxInvoiceNumberPrefix"] as const

export type FieldError = { field: string; message: string }

export type SettingsValidation =
  | { ok: true; patch: SettingsPatch }
  | { ok: false; errors: FieldError[] }

const TIME_PATTERN = /^([01]\d|2[0-3]):([0-5]\d)(?::([0-5]\d))?$/

function integerIn(
  value: unknown,
  field: string,
  min: number,
  max: number,
  errors: FieldError[]
): number | undefined {
  const parsed = typeof value === "string" ? Number(value.trim()) : value
  if (typeof parsed !== "number" || !Number.isInteger(parsed)) {
    errors.push({ field, message: "Enter a whole number." })
    return undefined
  }
  if (parsed < min || parsed > max) {
    errors.push({ field, message: `Must be between ${min} and ${max}.` })
    return undefined
  }
  return parsed
}

function decimalIn(
  value: unknown,
  field: string,
  min: number,
  max: number,
  errors: FieldError[]
): number | undefined {
  const parsed = typeof value === "string" ? Number(value.trim()) : value
  if (typeof parsed !== "number" || !Number.isFinite(parsed)) {
    errors.push({ field, message: "Enter a number." })
    return undefined
  }
  if (parsed < min || parsed > max) {
    errors.push({ field, message: `Must be between ${min} and ${max}.` })
    return undefined
  }
  // Two decimal places, matching DECIMAL(5,2).
  return Math.round(parsed * 100) / 100
}

function timeIn(value: unknown, field: string, errors: FieldError[]): string | undefined {
  if (typeof value !== "string" || !TIME_PATTERN.test(value.trim())) {
    errors.push({ field, message: "Use HH:MM, 24-hour." })
    return undefined
  }
  const match = TIME_PATTERN.exec(value.trim())!
  return `${match[1]}:${match[2]}:${match[3] ?? "00"}`
}

function optionalText(
  value: unknown,
  field: string,
  maxLength: number,
  errors: FieldError[]
): string | null | undefined {
  if (value === null) {
    return null
  }
  if (typeof value !== "string") {
    errors.push({ field, message: "Enter text." })
    return undefined
  }
  const trimmed = value.trim()
  if (trimmed.length > maxLength) {
    errors.push({ field, message: `Keep it under ${maxLength} characters.` })
    return undefined
  }
  return trimmed || null
}

/**
 * Multi-line text: CRLF normalised, each line trimmed, blank lines dropped,
 * and capped both in total length and in line count, since every line is a
 * printed line on the document letterhead.
 */
function optionalLines(
  value: unknown,
  field: string,
  maxLength: number,
  maxLines: number,
  errors: FieldError[]
): string | null | undefined {
  const text = optionalText(value, field, maxLength, errors)
  if (text === undefined || text === null) {
    return text
  }
  const lines = text
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean)
  if (lines.length > maxLines) {
    errors.push({ field, message: `Keep it to ${maxLines} lines or fewer.` })
    return undefined
  }
  return lines.length ? lines.join("\n") : null
}

/**
 * `current` is the settings as saved, for the rules that compare one field
 * with another: the readiness window must reach the furthest reminder offset,
 * and the three number prefixes must differ. Each rule runs only when the
 * patch touches one of its fields, so an environment already outside a rule
 * can still save unrelated changes.
 */
export function validateSettingsPatch(
  input: SettingsPatchInput,
  current?: CurrentSettingsForValidation
): SettingsValidation {
  const errors: FieldError[] = []
  const patch: SettingsPatch = {}

  if (input.reminderOffsets !== undefined) {
    const raw = input.reminderOffsets
    if (!Array.isArray(raw) || raw.length === 0) {
      errors.push({ field: "reminderOffsets", message: "Keep at least one reminder offset." })
    } else {
      const offsets = raw.map((entry) =>
        typeof entry === "string" ? Number(entry.trim()) : entry
      )
      if (offsets.some((entry) => typeof entry !== "number" || !Number.isInteger(entry) || entry < 0 || entry > 365)) {
        errors.push({ field: "reminderOffsets", message: "Offsets are whole days, 0 to 365." })
      } else {
        // Descending, de-duplicated: the cycle runs them furthest-first.
        patch.reminderOffsets = [...new Set(offsets as number[])].sort((a, b) => b - a)
      }
    }
  }

  if (input.readinessWindowDays !== undefined) {
    const value = integerIn(input.readinessWindowDays, "readinessWindowDays", 0, 365, errors)
    if (value !== undefined) patch.readinessWindowDays = value
  }

  if (input.defaultBillingPlan !== undefined) {
    if (input.defaultBillingPlan === "annually" || input.defaultBillingPlan === "bi_annually") {
      patch.defaultBillingPlan = input.defaultBillingPlan
    } else {
      errors.push({ field: "defaultBillingPlan", message: "Choose 1 year or 6 months." })
    }
  }

  if (input.taxRatePercent !== undefined) {
    const value = decimalIn(input.taxRatePercent, "taxRatePercent", 0, 100, errors)
    if (value !== undefined) patch.taxRatePercent = value
  }

  if (input.overrideVarianceThresholdPct !== undefined) {
    const value = decimalIn(input.overrideVarianceThresholdPct, "overrideVarianceThresholdPct", 0, 100, errors)
    if (value !== undefined) patch.overrideVarianceThresholdPct = value
  }

  if (input.graceWindowDays !== undefined) {
    const value = integerIn(input.graceWindowDays, "graceWindowDays", 0, 365, errors)
    if (value !== undefined) patch.graceWindowDays = value
  }

  if (input.dispatchEnabled !== undefined) {
    if (typeof input.dispatchEnabled === "boolean") {
      patch.dispatchEnabled = input.dispatchEnabled
    } else {
      errors.push({ field: "dispatchEnabled", message: "On or off." })
    }
  }

  if (input.whatsappV3TemplatesEnabled !== undefined) {
    if (typeof input.whatsappV3TemplatesEnabled === "boolean") {
      patch.whatsappV3TemplatesEnabled = input.whatsappV3TemplatesEnabled
    } else {
      errors.push({ field: "whatsappV3TemplatesEnabled", message: "On or off." })
    }
  }

  if (input.sendWindowStart !== undefined) {
    const value = timeIn(input.sendWindowStart, "sendWindowStart", errors)
    if (value !== undefined) patch.sendWindowStart = value
  }
  if (input.sendWindowEnd !== undefined) {
    const value = timeIn(input.sendWindowEnd, "sendWindowEnd", errors)
    if (value !== undefined) patch.sendWindowEnd = value
  }
  if (
    patch.sendWindowStart !== undefined &&
    patch.sendWindowEnd !== undefined &&
    patch.sendWindowStart >= patch.sendWindowEnd
  ) {
    errors.push({ field: "sendWindowEnd", message: "The window must end after it starts." })
  }

  if (input.sessionExpiryMinutes !== undefined) {
    const value = integerIn(input.sessionExpiryMinutes, "sessionExpiryMinutes", 5, 10_080, errors)
    if (value !== undefined) patch.sessionExpiryMinutes = value
  }

  if (input.maxSessionRetries !== undefined) {
    const value = integerIn(input.maxSessionRetries, "maxSessionRetries", 0, 20, errors)
    if (value !== undefined) patch.maxSessionRetries = value
  }

  if (input.receiptPollCeilingSeconds !== undefined) {
    const value = integerIn(input.receiptPollCeilingSeconds, "receiptPollCeilingSeconds", 10, 600, errors)
    if (value !== undefined) patch.receiptPollCeilingSeconds = value
  }

  if (input.respondioWhatsappChannelId !== undefined) {
    const value = optionalText(input.respondioWhatsappChannelId, "respondioWhatsappChannelId", 64, errors)
    if (value !== undefined) patch.respondioWhatsappChannelId = value
  }

  if (input.bukkuDescriptionFormat !== undefined) {
    const value = optionalText(input.bukkuDescriptionFormat, "bukkuDescriptionFormat", 255, errors)
    if (value !== undefined) patch.bukkuDescriptionFormat = value
  }

  // Bukku codes, capped at their column widths.
  if (input.bukkuAccountCode !== undefined) {
    const value = optionalText(input.bukkuAccountCode, "bukkuAccountCode", 32, errors)
    if (value !== undefined) patch.bukkuAccountCode = value
  }
  if (input.bukkuTaxCode !== undefined) {
    const value = optionalText(input.bukkuTaxCode, "bukkuTaxCode", 32, errors)
    if (value !== undefined) patch.bukkuTaxCode = value
  }
  if (input.bukkuClassificationCode !== undefined) {
    const value = optionalText(input.bukkuClassificationCode, "bukkuClassificationCode", 16, errors)
    if (value !== undefined) patch.bukkuClassificationCode = value
  }

  // The letterhead. Single-line fields are capped by column width; the
  // multi-line ones by how much fits beside the document title.
  if (input.sellerName !== undefined) {
    const value = optionalText(input.sellerName, "sellerName", 255, errors)
    if (value !== undefined) patch.sellerName = value
  }
  if (input.sellerRegistrationNo !== undefined) {
    const value = optionalText(input.sellerRegistrationNo, "sellerRegistrationNo", 120, errors)
    if (value !== undefined) patch.sellerRegistrationNo = value
  }
  if (input.sellerAddress !== undefined) {
    const value = optionalLines(input.sellerAddress, "sellerAddress", 1000, 6, errors)
    if (value !== undefined) patch.sellerAddress = value
  }
  if (input.sellerContact !== undefined) {
    const value = optionalLines(input.sellerContact, "sellerContact", 500, 4, errors)
    if (value !== undefined) patch.sellerContact = value
  }

  // What the finance team's manual proforma adds: a payment term, a named
  // sales agent, and bank transfer details for merchants who do not pay
  // online. Every one of them is optional, and an empty value prints nothing.
  if (input.paymentTerm !== undefined) {
    const value = optionalText(input.paymentTerm, "paymentTerm", 40, errors)
    if (value !== undefined) patch.paymentTerm = value
  }
  if (input.defaultSalesAgent !== undefined) {
    const value = optionalText(input.defaultSalesAgent, "defaultSalesAgent", 120, errors)
    if (value !== undefined) patch.defaultSalesAgent = value
  }
  if (input.bankTransferRemarks !== undefined) {
    const value = optionalLines(input.bankTransferRemarks, "bankTransferRemarks", 1000, 8, errors)
    if (value !== undefined) patch.bankTransferRemarks = value
  }
  // Pilot controls (migration 046): the cycle scope, the number prefixes, and
  // the rules that compare fields with each other.
  const scope = validateScopeInput(
    { expiryFrom: input.cycleScopeExpiryFrom, franchiseIds: input.cycleScopeFranchiseIds },
    errors
  )
  if (scope.expiryFrom !== undefined) patch.cycleScopeExpiryFrom = scope.expiryFrom
  if (scope.franchiseIds !== undefined) patch.cycleScopeFranchiseIds = scope.franchiseIds

  for (const field of PREFIX_FIELDS) {
    const raw = input[field]
    if (raw === undefined) continue
    const value = typeof raw === "string" ? raw.trim().toUpperCase() : raw
    if (isValidNumberPrefix(value)) {
      patch[field] = value
    } else {
      errors.push({ field, message: "Use 2 to 6 letters, A to Z." })
    }
  }

  if (input.posClosedStatuses !== undefined) {
    const value = validatePosClosedStatuses(input.posClosedStatuses, errors)
    if (value !== undefined) patch.posClosedStatuses = value
  }

  if (errors.length === 0 && current) {
    errors.push(...crossFieldErrors(patch, current))
  }

  if (errors.length > 0) {
    return { ok: false, errors }
  }
  return { ok: true, patch }
}

/**
 * The POS statuses that switch an outlet off for renewals.
 *
 * Typed one per line or separated by commas (not spaces: a POS status may be
 * two words). Blank clears the list, which is the safe default: POS status then
 * never switches anything off. Compared later trimmed and case-insensitive, so
 * duplicates that differ only in case are dropped here.
 */
export function validatePosClosedStatuses(raw: unknown, errors: FieldError[]): string[] | undefined {
  const field = "posClosedStatuses"
  let items: unknown[]
  if (raw === null) {
    items = []
  } else if (typeof raw === "string") {
    items = raw.split(/[\n,;]+/)
  } else if (Array.isArray(raw)) {
    items = raw
  } else {
    errors.push({ field, message: "List the statuses, one per line." })
    return undefined
  }
  if (items.some((item) => typeof item !== "string" && typeof item !== "number")) {
    errors.push({ field, message: "List the statuses, one per line." })
    return undefined
  }
  const statuses = parsePosClosedStatuses(items)
  if (statuses.some((status) => status.length > POS_CLOSED_STATUS_MAX_LENGTH)) {
    errors.push({ field, message: `Keep each status under ${POS_CLOSED_STATUS_MAX_LENGTH} characters.` })
    return undefined
  }
  if (statuses.length > POS_CLOSED_STATUS_MAX_COUNT) {
    errors.push({ field, message: `List ${POS_CLOSED_STATUS_MAX_COUNT} statuses or fewer.` })
    return undefined
  }
  return statuses
}

/**
 * The rules that need more than one field, judged on the patch laid over the
 * saved settings.
 *
 * A readiness window shorter than the furthest offset means an outlet's first
 * warning arrives on the night its proforma is due, which is what the window
 * exists to prevent. Two document kinds on one prefix would share a counter
 * and be told apart only by the heading.
 */
export function crossFieldErrors(
  patch: SettingsPatch,
  current: CurrentSettingsForValidation
): FieldError[] {
  const errors: FieldError[] = []

  if (patch.reminderOffsets !== undefined || patch.readinessWindowDays !== undefined) {
    const offsets = patch.reminderOffsets ?? current.reminderOffsets
    const window = patch.readinessWindowDays ?? current.readinessWindowDays
    const furthest = offsets.reduce((max, offset) => Math.max(max, offset), 0)
    if (window < furthest) {
      errors.push({
        field: "readinessWindowDays",
        message: `Make the readiness window at least ${furthest} days, the furthest reminder offset.`,
      })
    }
  }

  if (PREFIX_FIELDS.some((field) => patch[field] !== undefined)) {
    const merged = PREFIX_FIELDS.map((field) => patch[field] ?? current[field])
    PREFIX_FIELDS.forEach((field, index) => {
      const shared = merged.filter((prefix) => prefix === merged[index]).length > 1
      if (patch[field] !== undefined && shared) {
        errors.push({ field, message: "Each document type needs its own prefix." })
      }
    })
  }

  return errors
}
