import { test } from "node:test";
import assert from "node:assert/strict";
import { CAPTCHA_FRAMES, framePointState, frameRole, imageCaptchaNeedsSolve, invisibleRecaptchaAnchor, settledImageGrid, widgetClip } from "../captcha.js";

test("classifies AWS threat-mitigation frames as AWS WAF captchas", () => {
  const url = "https://cdn.us-east-2.threat-mitigation.aws.amazon.com/challenge";
  assert.equal(CAPTCHA_FRAMES.test(url), true);
  assert.equal(frameRole(url), "awswaf");
});

test("classifies invisible hCaptcha checkbox frames and provider subdomains", () => {
  const url = "https://newassets.hcaptcha.com/captcha/v1/static/hcaptcha.html#frame=checkbox-invisible";
  assert.equal(CAPTCHA_FRAMES.test("https://7f3a.w.hcaptcha.com/logo.png"), true);
  assert.equal(frameRole(url), "hcheckbox");
});
 
test("classifies hCaptcha challenge frames after the checkbox opens a puzzle", () => {
  const url = "https://newassets.hcaptcha.com/captcha/v1/static/hcaptcha.html#frame=challenge";
  assert.equal(CAPTCHA_FRAMES.test(url), true);
  assert.equal(frameRole(url), "hchallenge");
});

test("classifies Stripe-hosted hCaptcha checkbox and challenge documents", () => {
  const checkbox = "https://js.stripe.com/v3/stripe-hcaptcha.html#frame=checkbox-invisible";
  const challenge = "https://js.stripe.com/v3/stripe-hcaptcha.html#frame=challenge";
  assert.equal(CAPTCHA_FRAMES.test(checkbox), true);
  assert.equal(frameRole(checkbox), "hcheckbox");
  assert.equal(frameRole(challenge), "hchallenge");
});

test("classifies Stripe's legacy HCaptcha document as a challenge after navigation", () => {
  const url = "https://stripethirdparty-srv/assets/v1/HCaptcha.html?frame=challenge";
  assert.equal(frameRole(url), "hchallenge");
});
test("visible Turnstile remains actionable when its wrapper is the top hit", async () => {
  const driver = {
    frameOffset: async () => ({ x: 150, y: 384, w: 294, h: 65 }),
    viewport: () => ({ vw: 592, vh: 788 }),
    run: async () => ({ widget: false, consent: null }),
  };
  const state = await framePointState(driver, {
    role: "turnstile",
    unit: { frameId: "turnstile-frame" },
  });
  assert.equal(state.actionable, true);
  assert.equal(state.widget, true);
});


test("keeps invisible reCAPTCHA anchors out of puzzle handling", () => {
  assert.equal(invisibleRecaptchaAnchor(
    "https://www.google.com/recaptcha/enterprise/anchor?k=site-key&size=invisible"
  ), true);
  assert.equal(invisibleRecaptchaAnchor(
    "https://www.google.com/recaptcha/enterprise/anchor?k=site-key&size=normal"
  ), false);
});

test("does not re-solve a filled image captcha across goal runs", () => {
  const done = new Set();
  const field = { ref: "e12", value: "A7KQ" };
  assert.equal(imageCaptchaNeedsSolve(field, false, done), false);
  assert.equal(imageCaptchaNeedsSolve(field, true, done), true);
  assert.equal(imageCaptchaNeedsSolve({ ref: "e12", value: "" }, false, done), true);
});

test("an unmeasured in-page widget is captured as the whole viewport, never off screen", () => {
  // A widget still animating in (or mid-swap to the next round) has no usable
  // box. Rejecting it made the solver report "widget is off screen" without
  // ever taking a screenshot.
  for (const box of [null, undefined, { x: 0, y: 0, w: 0, h: 0 }, { x: 12, y: 40, w: 3, h: 400 }]) {
    assert.deepEqual(widgetClip(box, 592, 788, 24), { x: 0, y: 0, w: 592, h: 788 });
  }
});

test("a fully visible widget box yields its own clip, a sliver yields the viewport", () => {
  // Fully on screen: clip slightly larger than the modal, margins included.
  assert.deepEqual(widgetClip({ x: 125, y: 155, w: 343, h: 479 }, 592, 788, 24), { x: 101, y: 131, w: 391, h: 527 });
  // Clipped to the real viewport, not the driver's cached (possibly stale) 600x900.
  assert.deepEqual(widgetClip({ x: 350, y: 560, w: 300, h: 200 }, 592, 788, 24), { x: 326, y: 536, w: 266, h: 248 });
  // Mostly off screen (mid-slide, or a grid page swapping in from the right):
  // never hand the solver a cut-off widget.
  assert.deepEqual(widgetClip({ x: 500, y: 400, w: 300, h: 200 }, 592, 788, 24), { x: 0, y: 0, w: 592, h: 788 });
  // Entirely off the viewport falls back to the whole viewport instead of aborting.
  assert.deepEqual(widgetClip({ x: 0, y: -2000, w: 343, h: 479 }, 592, 788, 24), { x: 0, y: 0, w: 592, h: 788 });
});

test("waits for a modal that is still animating in before using its box", async () => {
  const stages = [
    { shown: true, challenge: true, region: { x: 300, y: 200, w: 0, h: 0 } },
    { shown: true, challenge: true, region: { x: 160, y: 170, w: 280, h: 390 } },
    { shown: true, challenge: true, region: { x: 125, y: 155, w: 343, h: 479 } },
    { shown: true, challenge: true, region: { x: 125, y: 155, w: 343, h: 479 } },
  ];
  let calls = 0;
  const driver = { units: [{}], run: async () => stages[Math.min(calls++, stages.length - 1)] };
  const state = await settledImageGrid(driver, 200, 2000);
  assert.equal(calls, 4);
  assert.deepEqual(state.region, { x: 125, y: 155, w: 343, h: 479 });
});

test("gives up after the settle window but still returns the visible widget", async () => {
  let calls = 0;
  const driver = { units: [{}], run: async () => ({ shown: true, challenge: true, region: { x: 100 + (calls++ % 7), y: 155, w: 343, h: 479 } }) };
  const state = await settledImageGrid(driver, 200, 400);
  assert.equal(state.shown, true);
  assert.equal(state.region.w, 343);
});

test("a widget that never appears settles to null", async () => {
  const driver = { units: [{}], run: async () => ({ shown: false, challenge: false }) };
  assert.equal(await settledImageGrid(driver, 200, 300), null);
});
