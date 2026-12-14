/**
 * Which channels to switch on when a contact is made renewal PIC or CC.
 *
 * A contact created on the Contacts page or by Respond.io has no
 * `contact_channels` rows, so it was unreachable until somebody set them by
 * hand. Designating it now enables each channel its details can carry:
 *
 *  - **Email** when `contacts.email` is a usable address.
 *  - **WhatsApp** when the primary phone is recognisably a mobile number.
 *    WhatsApp on a landline cannot be delivered, so a number that is a
 *    landline, or whose country's numbering this does not know, is left for a
 *    person to decide.
 *
 * Only a channel with no row at all is added. A channel the contact (or a
 * person) has already switched off stays off: a deliberate "no" is never
 * overridden by a default.
 *
 * Pure and runtime-free so the rules are unit-tested under `node --test`.
 */

import { DEFAULT_COUNTRY_CODE, isUsableEmail, toE164 } from "./pic-resolution.ts"
import type { Channel } from "./pic-resolution.ts"

/**
 * Whether an E.164 number is a mobile, for the countries SIMS serves.
 *
 *  - Malaysia (+60): mobiles are 01x locally, so +601…; landlines are 03 to
 *    09 (+603 … +609, Sabah and Sarawak 082 to 089 included).
 *  - Singapore (+65): mobiles start 8 or 9; landlines start 6.
 *
 * Any other country returns false: not known to be a mobile.
 */
export function isMobileNumber(e164: string | null | undefined): boolean {
  if (!e164 || !e164.startsWith("+")) {
    return false
  }
  const digits = e164.slice(1)
  if (digits.startsWith("60")) {
    return /^601\d{8,9}$/.test(digits)
  }
  if (digits.startsWith("65")) {
    return /^65[89]\d{7}$/.test(digits)
  }
  return false
}

/** The channels to add for a newly designated contact, possibly none. */
export function defaultChannelsToEnable(
  contact: { email: string | null; primaryPhone: string | null },
  existingChannels: readonly Channel[],
  countryCode: string = DEFAULT_COUNTRY_CODE
): Channel[] {
  const present = new Set(existingChannels)
  const enable: Channel[] = []
  if (!present.has("email") && isUsableEmail(contact.email)) {
    enable.push("email")
  }
  if (!present.has("whatsapp") && isMobileNumber(toE164(contact.primaryPhone, countryCode))) {
    enable.push("whatsapp")
  }
  return enable
}
