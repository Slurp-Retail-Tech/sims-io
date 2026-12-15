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

test("a stored street that carries its own town and postcode still matches a book without them", () => {
  const stored = { street: "No 1, Jalan Contoh 2, 43000 Kajang", city: "Kajang", postcode: "43000", state: "Selangor" }
  assert.equal(sameBillingAddress(stored, "NO 1 JALAN CONTOH 2"), true)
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
