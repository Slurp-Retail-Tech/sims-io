import assert from "node:assert/strict"
import test from "node:test"

import { buildDocumentMetaSnapshot, parseDocumentMetaSnapshot } from "./document-meta.ts"

test("a snapshot keeps the four heading facts, trimmed, and blanks them out", () => {
  assert.deepEqual(
    buildDocumentMetaSnapshot({
      franchiseName: "  Teh Tarik House ",
      paymentTerm: " NET30 ",
      salesAgent: "Aisyah Contoh",
      bankTransferRemarks: "  Sample Bank 0000 0000 0000\nPut your outlet name in the reference.  ",
    }),
    {
      franchiseName: "Teh Tarik House",
      paymentTerm: "NET30",
      salesAgent: "Aisyah Contoh",
      bankTransferRemarks: "Sample Bank 0000 0000 0000\nPut your outlet name in the reference.",
    }
  )

  assert.deepEqual(
    buildDocumentMetaSnapshot({
      franchiseName: "   ",
      paymentTerm: null,
      salesAgent: "",
      bankTransferRemarks: null,
    }),
    { franchiseName: null, paymentTerm: null, salesAgent: null, bankTransferRemarks: null }
  )
})

test("a stored snapshot is read back, whether mysql2 hands back a string or an object", () => {
  const snapshot = {
    franchiseName: "Teh Tarik House",
    paymentTerm: "NET30",
    salesAgent: "Aisyah Contoh",
    bankTransferRemarks: "Sample Bank 0000 0000 0000",
  }
  assert.deepEqual(parseDocumentMetaSnapshot(JSON.stringify(snapshot)), snapshot)
  assert.deepEqual(parseDocumentMetaSnapshot(snapshot), snapshot)
})

test("no snapshot reads as null, so the caller renders the live values", () => {
  assert.equal(parseDocumentMetaSnapshot(null), null)
  assert.equal(parseDocumentMetaSnapshot(undefined), null)
  assert.equal(parseDocumentMetaSnapshot(""), null)
  assert.equal(parseDocumentMetaSnapshot("not json"), null)
  assert.equal(parseDocumentMetaSnapshot([1, 2]), null)
})

test("a snapshot with every field empty is still honoured, not treated as missing", () => {
  // The document was issued with no payment term; a term configured afterwards
  // must not appear on it.
  assert.deepEqual(parseDocumentMetaSnapshot(JSON.stringify({ franchiseName: null })), {
    franchiseName: null,
    paymentTerm: null,
    salesAgent: null,
    bankTransferRemarks: null,
  })
})

test("a hand-edited snapshot with the wrong types reads as empty, never throws", () => {
  assert.deepEqual(
    parseDocumentMetaSnapshot({ franchiseName: 42, paymentTerm: { text: "NET30" }, salesAgent: "", bankTransferRemarks: " " }),
    { franchiseName: null, paymentTerm: null, salesAgent: null, bankTransferRemarks: null }
  )
})
