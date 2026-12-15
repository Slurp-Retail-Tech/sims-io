/**
 * Whether two billing addresses differ in more than formatting.
 *
 * The renewal book writes a billing address as one cell, usually with the
 * town, postcode and state at the end. A billing profile from Bukku or typed
 * by staff holds the street in `billing_street` and the town, postcode and
 * state in their own columns. Compared as text they nearly always "differ",
 * which buried the real differences in the import report.
 *
 * Here they are compared as words: case, spacing and punctuation are
 * ignored, and the town, postcode, state (any of its usual spellings) and
 * "Malaysia" the profile holds in its own fields are dropped from the end of
 * either address. What is left must match exactly. A different street,
 * number, postcode or town is still a difference.
 *
 * Pure. No database, no next/server.
 */

export type StoredAddress = {
  street: string | null
  city?: string | null
  postcode: string | null
  state: string | null
}

/** Each state's usual spellings, as words. The first is the canonical name. */
const STATE_SPELLINGS: ReadonlyArray<readonly string[]> = [
  ["johor", "johor darul takzim", "johor darul tazim"],
  ["kedah", "kedah darul aman"],
  ["kelantan", "kelantan darul naim"],
  ["melaka", "malacca"],
  ["negeri sembilan", "n sembilan", "negri sembilan"],
  ["pahang", "pahang darul makmur"],
  ["perak", "perak darul ridzuan"],
  ["perlis"],
  ["pulau pinang", "penang", "p pinang"],
  ["sabah"],
  ["sarawak"],
  ["selangor", "selangor darul ehsan"],
  ["terengganu", "terengganu darul iman"],
  ["kuala lumpur", "wp kuala lumpur", "w p kuala lumpur", "wilayah persekutuan kuala lumpur", "wilayah persekutuan", "kl"],
  ["labuan", "wp labuan", "w p labuan"],
  ["putrajaya", "wp putrajaya", "w p putrajaya"],
]

/** Lowercase letters and digits, split into words; punctuation and spacing are not part of an address. */
export function addressWords(value: string | null | undefined): string[] {
  return (value ?? "")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean)
}

function spellingsOf(state: string | null): string[][] {
  const words = addressWords(state).join(" ")
  if (!words) return []
  const known = STATE_SPELLINGS.find((spellings) => spellings.includes(words))
  return (known ?? [words]).map((spelling) => spelling.split(" "))
}

function endsWith(words: readonly string[], tail: readonly string[]): boolean {
  if (tail.length === 0 || tail.length > words.length) return false
  const offset = words.length - tail.length
  return tail.every((word, index) => words[offset + index] === word)
}

/**
 * The words with every trailing town, postcode, state and "malaysia" the
 * stored address holds removed, in whatever order they come.
 */
function withoutLocalityTail(words: readonly string[], tails: ReadonlyArray<readonly string[]>): string[] {
  const result = [...words]
  let stripped = true
  while (stripped) {
    stripped = false
    // Longest first, so "wp kuala lumpur" goes as a whole rather than leaving "wp".
    for (const tail of tails) {
      if (result.length > tail.length && endsWith(result, tail)) {
        result.splice(result.length - tail.length, tail.length)
        stripped = true
        break
      }
    }
  }
  return result
}

/**
 * True when `bookAddress` says the same as the stored address, ignoring case,
 * spacing, punctuation, and the town, postcode and state the book appends to
 * the street while the profile holds them in their own fields.
 */
export function sameBillingAddress(stored: StoredAddress, bookAddress: string | null): boolean {
  const book = addressWords(bookAddress)
  const street = addressWords(stored.street)
  if (book.join(" ") === street.join(" ")) return true

  const tails: string[][] = [["malaysia"]]
  const postcode = addressWords(stored.postcode)
  if (postcode.length > 0) tails.push(postcode)
  const city = addressWords(stored.city)
  if (city.length > 0) tails.push(city)
  tails.push(...spellingsOf(stored.state))
  tails.sort((left, right) => right.length - left.length)

  const bookStreet = withoutLocalityTail(book, tails).join(" ")
  return bookStreet === street.join(" ") || bookStreet === withoutLocalityTail(street, tails).join(" ")
}
