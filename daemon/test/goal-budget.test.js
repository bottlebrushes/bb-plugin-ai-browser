import assert from 'node:assert/strict';
import { test } from 'node:test';
import { progressSteps, runnerKillAfterMs } from '../goal.js';

test('ai-browser.GOAL.8 the runner kill deadline is the goal budget plus captcha time only', () => {
  assert.equal(runnerKillAfterMs(240), 240_000);
  assert.equal(runnerKillAfterMs(240, 12_500), 252_500);
});

test('ai-browser.GOAL.9 a runner killed at the budget still reports the steps it printed', () => {
  const stdout = [
    '{"progress": {"step": 1, "action": "click", "detail": "{\\"index\\": 4}"}}',
    'not json',
    '{"progress": {"step": 2, "action": "input", "detail": "{\\"index\\": 7, \\"text\\": \\"<secret>card_number</secret>\\"}"}}',
    '{"progress": {"step": 3, "act',
  ].join('\n');
  assert.deepEqual(progressSteps(stdout).map((s) => [s.step, s.action]), [[1, 'click'], [2, 'input']]);
  assert.deepEqual(progressSteps(''), []);
});
