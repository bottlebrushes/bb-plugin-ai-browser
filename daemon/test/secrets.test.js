import assert from "node:assert/strict";
import test from "node:test";
import { SecretSlot } from "../secrets.js";
import { makeRedactor, normalizeSpec, VAULT_PLACEHOLDER } from "../goal.js";

// Made-up test values: a well-known test card number and code.
const CARD = { card_number: "4242424242424242", card_code: "737", cardholder_name: "Jane Doe" };

test("ai-browser.VAULT.1 arming returns names and expiry, never a value", () => {
  const slot = new SecretSlot();
  const armed = slot.arm(CARD, 600);
  assert.equal(armed.state, "armed");
  assert.deepEqual(armed.names, ["card_number", "card_code", "cardholder_name"]);
  assert.ok(Date.parse(armed.expiresAt) > Date.now() + 590_000);
  const status = slot.status();
  assert.deepEqual(status.secrets.map((s) => s.name), ["card_number", "card_code", "cardholder_name"]);
  for (const text of [JSON.stringify(armed), JSON.stringify(status)]) {
    for (const value of Object.values(CARD)) assert.ok(!text.includes(value), `${value} leaked`);
  }
  assert.deepEqual(slot.values(), CARD);
  slot.disarm("closed");
});

test("ai-browser.VAULT.1 a bad name or value is refused without echoing the value", () => {
  const slot = new SecretSlot();
  assert.throws(() => slot.arm({ "Card Number": CARD.card_number }), (err) => err.statusCode === 400 && !err.message.includes(CARD.card_number));
  assert.throws(() => slot.arm({ card_number: "" }), /card_number must be a string/);
  assert.throws(() => slot.arm({}), /empty/);
  assert.equal(slot.status(), null);
});

test("ai-browser.VAULT.3 values are forgotten at expiry and on close; re-arming replaces only that name", () => {
  const slot = new SecretSlot();
  const now = Date.now();
  slot.arm(CARD, 30);
  slot.arm({ card_code: "123" }, 300);
  assert.equal(slot.values(now).card_code, "123");
  assert.equal(slot.values(now).card_number, CARD.card_number);
  // After 30 s only the re-armed name is left.
  assert.deepEqual(slot.values(now + 31_000), { card_code: "123" });
  assert.deepEqual(slot.values(now + 301_000), {});
  assert.equal(slot.status(now + 301_000).state, "expired");

  slot.arm(CARD, 600);
  slot.disarm("closed");
  assert.deepEqual(slot.values(), {});
  assert.equal(slot.status().state, "closed");
});

test("ai-browser.VAULT.2 held secrets join the spec's and replace its @vault placeholders", () => {
  const spec = normalizeSpec(
    { goal: "Pay", secrets: { card_number: VAULT_PLACEHOLDER, password: "own" } },
    { card_number: CARD.card_number, card_code: CARD.card_code },
  );
  assert.deepEqual(spec.secrets, { card_number: CARD.card_number, password: "own", card_code: CARD.card_code });
});

test("ai-browser.VAULT.2 a @vault name the tab doesn't hold fails the goal instead of being typed", () => {
  assert.throws(
    () => normalizeSpec({ goal: "Pay", secrets: { card_number: VAULT_PLACEHOLDER, card_code: VAULT_PLACEHOLDER } }, { card_code: CARD.card_code }),
    (err) => err.statusCode === 400 && /card_number/.test(err.message) && !err.message.includes(CARD.card_code),
  );
});

test("ai-browser.VAULT.4 a card number is redacted also reformatted or in part, as a model describes a half-typed field", () => {
  const redact = makeRedactor(CARD);
  const text = redact("Card number shows \"4242 4242 424\" (Incomplete); earlier 4242-4242-4242-4242 and 424242424242");
  assert.doesNotMatch(text, /4242/);
  assert.match(text, /\[secret:card_number\]/);
  // Digits that are not part of a held number stay readable.
  assert.equal(redact("ZIP 10012, order 98765432"), "ZIP 10012, order 98765432");
});
