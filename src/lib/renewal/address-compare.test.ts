import assert from "node:assert/strict"
import test from "node:test"

import { addressWords, sameBillingAddress } from "./address-compare.ts"

// Every address below is invented.
const STORED = { street: "No. 1, Jalan Contoh 2", city: "Kajang", postcode: "43000", state: "Selangor" }

test("addressWords ignores case, spacing and punctuation", () => {
  assert.deepEqual(addressWords("No. 1,  JALAN Contoh-2\n"), ["no", "1", "jalan", "contoh", "2"])
  assert.deepEqual(addressWords(null), [])
})

test("formatting-only differences are the same address", () => {
  for (const book of [
    "No. 1, Jalan Contoh 2",
    "NO 1 JALAN CONTOH 2",
    "no.1,jalan contoh 2",
    "NO 1, JALAN CONTOH 2\n43000 KAJANG\nSELANGOR",
    "No 1, Jalan Contoh 2, 43000 Kajang, Selangor.",
    "No 1, Jalan Contoh 2, Kajang 43000 Selangor Darul Ehsan",
    "No 1, Jalan Contoh 2, 43000 Kajang, Selangor, Malaysia",
  ]) {
    assert.equal(sameBillingAddress(STORED, book), true, book)
  }
})

test("the stored street is never trimmed: a book without the stored street's own locality words differs", () => {
  const stored = { street: "No 1, Jalan Contoh 2, 43000 Kajang", city: "Kajang", postcode: "43000", state: "Selangor" }
  assert.equal(sameBillingAddress(stored, "NO 1 JALAN CONTOH 2"), false)
  // The book carrying the same words, with the state appended, is still the same.
  assert.equal(sameBillingAddress(stored, "No 1 Jalan Contoh 2, 43000 Kajang, Selangor"), true)
})

test("each locality part is taken off the book once, and only from the end", () => {
  const klang = { street: "1 Jalan Klang", city: "Klang", postcode: "41000", state: "Selangor" }
  assert.equal(sameBillingAddress(klang, "1 Jalan Selangor, Klang 41000 Selangor"), false)
  assert.equal(sameBillingAddress(klang, "1 Jalan Klang, 41000 Klang, Selangor"), true)
  assert.equal(sameBillingAddress(klang, "1 Jalan Klang Selangor 41000"), true)
  // Locality words inside the street are not touched; only the book's end is.
  assert.equal(sameBillingAddress(klang, "1 Selangor Jalan Klang"), false)
})

test("letters of any script are compared, not dropped", () => {
  const stored = { street: "Unit 3甲, Jalan Contoh", city: null, postcode: "50450", state: "Kuala Lumpur" }
  assert.equal(sameBillingAddress(stored, "UNIT 3甲 JALAN CONTOH, 50450 KUALA LUMPUR"), true)
  assert.equal(sameBillingAddress(stored, "Unit 3乙, Jalan Contoh, 50450 Kuala Lumpur"), false)
})

test("state spellings: Penang and Pulau Pinang, WP Kuala Lumpur and Kuala Lumpur", () => {
  assert.equal(
    sameBillingAddress({ street: "12 Lebuh Contoh", city: "George Town", postcode: "10200", state: "Pulau Pinang" }, "12 LEBUH CONTOH, 10200 GEORGE TOWN, PENANG"),
    true
  )
  assert.equal(
    sameBillingAddress({ street: "3 Jalan Ujian", city: null, postcode: "50450", state: "Kuala Lumpur" }, "3 Jalan Ujian 50450 W.P. Kuala Lumpur"),
    true
  )
})

test("real differences are still differences", () => {
  for (const book of [
    "No. 3, Jalan Contoh 2",
    "No. 1, Jalan Contoh 3, 43000 Kajang, Selangor",
    "No. 1, Jalan Contoh 2, 43200 Kajang, Selangor",
    "No. 1, Jalan Contoh 2, 43000 Cheras, Selangor",
    "No. 1, Jalan Contoh 2, 43000 Kajang, Johor",
    "Lot 5, Pasar Uji",
  ]) {
    assert.equal(sameBillingAddress(STORED, book), false, book)
  }
  // Without the town in its own field, a town the book adds is a difference.
  assert.equal(sameBillingAddress({ ...STORED, city: null }, "No. 1, Jalan Contoh 2, 43000 Kajang, Selangor"), false)
  assert.equal(sameBillingAddress({ ...STORED, city: null }, "No. 1, Jalan Contoh 2, 43000 Selangor"), true)
})
