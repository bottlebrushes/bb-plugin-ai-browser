import assert from "node:assert/strict";
import test from "node:test";
import { parseOtpAuth, totpCode, TotpSlot } from "../totp.js";

const vectors = [
  ["sha1", "12345678901234567890", "94287082"],
  ["sha256", "12345678901234567890123456789012", "46119246"],
  ["sha512", "1234567890123456789012345678901234567890123456789012345678901234", "90693936"],
];
for (const [algorithm, key, expected] of vectors) {
  test(`RFC 6238 ${algorithm} vector`, () => {
    const config = { key: Buffer.from(key), algorithm, digits: 8, period: 30 };
    assert.equal(totpCode(config, 59_000), expected);
  });
}

test("TOTP defaults and base32 seed are accepted", () => {
  const config = parseOtpAuth("JBSWY3DPEHPK3PXP");
  assert.equal(config.algorithm, "sha1");
  assert.equal(config.digits, 6);
  assert.equal(config.period, 30);
  assert.match(totpCode(config, Date.now()), /^\d{6}$/);
});

test("TOTP slot replaces and expires without returning seed", async () => {
  const slot = new TotpSlot({});
  const armed = await slot.arm("otpauth://totp/Test?secret=JBSWY3DPEHPK3PXP", 1);
  assert.equal(armed.state, "armed");
  assert.ok(!JSON.stringify(armed).includes("JBSWY3DPEHPK3PXP"));
  await slot.disarm("replaced");
  assert.equal(slot.status().state, "replaced");
  await assert.rejects(() => slot.code(), /No TOTP is armed/);
});
