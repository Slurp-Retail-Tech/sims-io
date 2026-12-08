import assert from "node:assert/strict"
import test from "node:test"

import { defaultChannelsToEnable, isMobileNumber } from "./channel-defaults.ts"

test("recognises Malaysian mobiles, including 011 numbers, and refuses landlines", () => {
  assert.equal(isMobileNumber("+60123456789"), true)
  assert.equal(isMobileNumber("+601112345678"), true)
  assert.equal(isMobileNumber("+60387442331"), false, "Klang Valley landline")
  assert.equal(isMobileNumber("+6082123456"), false, "Sarawak landline")
  assert.equal(isMobileNumber("+6012345"), false, "too short")
})

test("recognises Singapore mobiles and refuses Singapore landlines", () => {
  assert.equal(isMobileNumber("+6591234567"), true)
  assert.equal(isMobileNumber("+6581234567"), true)
  assert.equal(isMobileNumber("+6561234567"), false)
})

test("treats an unknown country as not known to be a mobile", () => {
  assert.equal(isMobileNumber("+447911123456"), false)
  assert.equal(isMobileNumber(null), false)
})

test("enables email and WhatsApp for a new PIC with a usable email and a mobile", () => {
  assert.deepEqual(defaultChannelsToEnable({ email: "owner@kopi.my", primaryPhone: "012-345 6789" }, []), ["email", "whatsapp"])
})

test("never enables WhatsApp on a landline", () => {
  assert.deepEqual(defaultChannelsToEnable({ email: "owner@kopi.my", primaryPhone: "03-8744 2331" }, []), ["email"])
})

test("enables nothing a contact cannot be reached on", () => {
  assert.deepEqual(defaultChannelsToEnable({ email: "", primaryPhone: null }, []), [])
  assert.deepEqual(defaultChannelsToEnable({ email: "not an email", primaryPhone: "12" }, []), [])
})

test("never overrides a channel that already has a row, enabled or switched off", () => {
  assert.deepEqual(defaultChannelsToEnable({ email: "owner@kopi.my", primaryPhone: "0123456789" }, ["email"]), ["whatsapp"])
  assert.deepEqual(defaultChannelsToEnable({ email: "owner@kopi.my", primaryPhone: "0123456789" }, ["email", "whatsapp"]), [])
})
