import assert from 'node:assert/strict';
import { test } from 'node:test';
import { runnerKillAfterMs } from '../goal.js';

test('ai-browser.GOAL.8 the runner kill deadline is the goal budget plus captcha time only', () => {
  assert.equal(runnerKillAfterMs(240), 240_000);
  assert.equal(runnerKillAfterMs(240, 12_500), 252_500);
});
