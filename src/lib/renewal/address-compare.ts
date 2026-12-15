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

/**
 * Letters (any script) and digits, NFKC-folded and lowercased, split into
 * words; punctuation and spacing are not part of an address.
 */
export function addressWords(value: string | null | undefined): string[] {
  return (value ?? "")
    .normalize("NFKC")
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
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
 * The book's words, then the same with its trailing locality suffix taken
 * off one part at a time: each of the profile's town, postcode, state (any
 * spelling) and "malaysia" at most once, and only from the very end, in
 * whatever order they come. Every step is a candidate street.
 */
function bookStreetCandidates(words: readonly string[], parts: ReadonlyArray<ReadonlyArray<readonly string[]>>): string[] {
  const candidates = [words.join(" ")]
  const remaining = [...words]
  const unused = parts.map((spellings) => [...spellings].sort((left, right) => right.length - left.length))
  for (;;) {
    let taken = -1
    let length = 0
    for (const [index, spellings] of unused.entries()) {
      const match = spellings.find((spelling) => remaining.length > spelling.length && endsWith(remaining, spelling))
      if (match && match.length > length) {
        taken = index
        length = match.length
      }
    }
    if (taken < 0) return candidates
    remaining.splice(remaining.length - length, length)
    unused.splice(taken, 1)
    candidates.push(remaining.join(" "))
  }
}

/**
 * True when `bookAddress` says the same as the stored address, ignoring case,
 * spacing, punctuation, and the town, postcode and state the book appends to
 * the street while the profile holds them in their own fields.
 *
 * The stored street is never trimmed: only the book's end is, and each
 * locality part only once. "1 Jalan Klang" (town Klang, state Selangor) and
 * "1 Jalan Selangor, Klang 41000 Selangor" therefore differ: once the
 * book's Selangor, 41000 and Klang are taken off, "1 Jalan Selangor" is left.
 */
export function sameBillingAddress(stored: StoredAddress, bookAddress: string | null): boolean {
  const street = addressWords(stored.street).join(" ")
  const parts: string[][][] = [[["malaysia"]]]
  const postcode = addressWords(stored.postcode)
  if (postcode.length > 0) parts.push([postcode])
  const city = addressWords(stored.city)
  if (city.length > 0) parts.push([city])
  const state = spellingsOf(stored.state)
  if (state.length > 0) parts.push(state)
  return bookStreetCandidates(addressWords(bookAddress), parts).includes(street)
}
