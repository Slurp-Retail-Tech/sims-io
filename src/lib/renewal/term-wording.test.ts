import assert from "node:assert/strict"
import test from "node:test"

import { agreedTermOnlyMessage, howToPayText } from "./term-wording.ts"

test("the proforma offers a choice of term only when the invoice can take both", () => {
  assert.equal(
    howToPayText(["annually", "bi_annually"], "annually"),
    "Open the secure renewal link below to review the outlets, choose a 1-year or 6-month term and pay online. The licence extends automatically once payment is confirmed."
  )
  // Rehearsal 2, N1: an agreed yearly price, so no six-month choice is implied.
  const yearly = howToPayText(["annually"], "annually")
  assert.equal(
    yearly,
    "Open the secure renewal link below to review the outlets and pay online for the 1-year term. The licence extends automatically once payment is confirmed."
  )
  assert.doesNotMatch(yearly, /6-month|choose/)
  assert.match(howToPayText(["bi_annually"], "bi_annually"), /pay online for the 6-month term\./)
  // No list reads as the invoice's own term; order and duplicates do not matter.
  assert.match(howToPayText([], "bi_annually"), /for the 6-month term\./)
  assert.match(howToPayText(["bi_annually", "annually", "annually"], "annually"), /choose a 1-year or 6-month term/)
})

test("the agreed-term refusal names the term the agreed price covers, plainly", () => {
  assert.equal(agreedTermOnlyMessage("bi_annually", "outlet"), "This outlet's agreed price is for 1 year only.")
  assert.equal(agreedTermOnlyMessage("annually", "outlet"), "This outlet's agreed price is for 6 months only.")
  assert.equal(
    agreedTermOnlyMessage("bi_annually", "renewal"),
    "An outlet on this renewal has an agreed price that is for 1 year only, so 6 months is not available."
  )
  assert.equal(agreedTermOnlyMessage("bi_annually", { outletId: "4" }), "Outlet 4's agreed price is for 1 year only.")
})
