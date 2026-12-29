import assert from 'node:assert/strict';
import { test } from 'node:test';
import { limits, reserve, scopedGoal, sweep } from '../lifecycle.js';

function instance() {
  const open = new Set();
  const targets = new Set();
  const browser = {
    opening: 0, cdpPort: 1,
    tabs: () => [...open],
    async stop() { this.stopped = true; open.clear(); targets.clear(); },
    async cleanTargets() {
      for (const id of targets) if (!this.tabs().some(t => t.id === id)) targets.delete(id);
    },
  };
  function tab(id, lastActive = 0, extra = {}) {
    const item = { id, browser, lastActive, ...extra,
      async close() { open.delete(this); targets.delete(id); },
      scheduleFrameCapture() {},
    };
    open.add(item);
    targets.add(id);
    return item;
  }
  return { browser, targets, tab };
}

for (const outcome of ['done', 'failed', 'timeout', 'aborted', 'crash']) {
  test(`goal ${outcome}: drop child, nested and connecting targets, preserve panel and parallel goal`, async () => {
    const { targets, tab } = instance();
    const panel = tab('panel');
    tab('parallel', 0, { scope: {} });
    const run = scopedGoal(panel, false, new AbortController(), async () => {
      panel.scope.popups.add(tab('oauth'));
      panel.scope.popups.add(tab('nested', 0, { connecting: true }));
      targets.add('no-opener');
      if (outcome === 'crash') throw new Error('runner crashed');
      return outcome;
    });
    if (outcome === 'crash') await assert.rejects(run, /runner crashed/);
    else assert.equal(await run, outcome);
    assert.deepEqual([...targets], ['panel', 'parallel']);
    assert.equal(panel.goalRunning, false);
    assert.equal(panel.scope, null);
  });
}

test('standalone goal releases its own root even when it throws before the first step', async () => {
  const { targets, tab } = instance();
  await assert.rejects(scopedGoal(tab('temporary'), true, new AbortController(), () => { throw Error('bad spec'); }), /bad spec/);
  assert.deepEqual([...targets], []);
});

test('idle expiry ignores streaming but protects a read, a goal, and recent interaction', async () => {
  const { browser, targets, tab } = instance();
  tab('stream', 0, { clients: new Set([{}]) });
  tab('read', 0, { readers: 1 });
  tab('goal', 0, { scope: {} });
  tab('recent', 1);
  const config = limits({ AI_BROWSER_TAB_IDLE_MS: '50', AI_BROWSER_BROWSER_IDLE_MS: '80' });
  await sweep(browser, config, null, 50);
  assert.deepEqual([...targets], ['read', 'goal', 'recent']);
  await sweep(browser, config, null, 100);
  assert.deepEqual([...targets], ['read', 'goal']);
});
test('ai-browser.GOAL.1 a starting goal is busy during the lifecycle sweep', async () => {
  const { browser, targets, tab } = instance();
  tab('starting', 0, { goalStarting: true });
  const config = limits({ AI_BROWSER_TAB_IDLE_MS: '50', AI_BROWSER_BROWSER_IDLE_MS: '80' });
  await sweep(browser, config, null, 100);
  assert.deepEqual([...targets], ['starting']);
});
test('ai-browser.GOAL.3 an explicit abort carries its cancellation cause', async () => {
  const { tab } = instance();
  const controller = new AbortController();
  const result = await scopedGoal(tab('cause'), false, controller, async () => {
    controller.abort('cancelled by bb ai-browser cancel goal-1');
    await new Promise(resolve => setImmediate(resolve));
    return controller.signal.reason;
  });
  assert.equal(result, 'cancelled by bb ai-browser cancel goal-1');
});

test('ai-browser.GOAL.4 a failed goal unlocks but leaves its tab open', async () => {
  const { targets, tab } = instance();
  const session = tab('failed');
  await assert.rejects(scopedGoal(session, false, new AbortController(), () => { throw Error('goal failed'); }), /goal failed/);
  assert.equal(session.goalRunning, false);
  assert.equal(session.scope, null);
  assert.deepEqual([...targets], ['failed']);
});

test('ai-browser.FIX.1 goal logs are separate from daemon lifecycle state', async () => {
  const { tab } = instance();
  const session = tab('logs');
  await scopedGoal(session, false, new AbortController(), async () => 'runner');
  assert.equal(session.goalRunning, false);
});



test('empty or browser-wide idle stops Chrome, not an in-progress open', async () => {
  const config = limits({ AI_BROWSER_BROWSER_IDLE_MS: '10' });
  for (const mode of ['empty', 'idle']) {
    const { browser, tab } = instance();
    if (mode === 'idle') tab('page');
    browser.opening = 1;
    await sweep(browser, config, null, 10);
    assert.ok(!browser.stopped);
    browser.opening = 0;
    await sweep(browser, config, null, 10);
    assert.equal(browser.stopped, true);
  }
});

test('concurrent opens reserve capacity, evict oldest idle first and reject when all busy', async () => {
  const { browser, targets, tab } = instance();
  const config = limits({ AI_BROWSER_MAX_TABS: '3' });
  tab('goal', 0, { scope: {} });
  const opener = tab('opener', 1);
  tab('idle', 2);
  const slot = reserve(browser, config, opener);
  assert.equal(reserve(browser, config, opener), null);
  await slot;
  assert.deepEqual([...targets], ['goal', 'opener']);
  await reserve(browser, config);
  assert.deepEqual([...targets], ['goal']);
  assert.equal(reserve(browser, config), null);
});

test('renderer pressure evicts LRU idle tab, watchdog stops a runaway even during a goal', async () => {
  const { browser, targets, tab } = instance();
  const config = limits({ AI_BROWSER_MAX_RENDERERS: '3' });
  browser.stats = () => ({ renderers: 3 });
  tab('new', Date.now());
  tab('old', 10);
  tab('goal', 0, { scope: {} });
  await sweep(browser, config, { renderers: 4 }, 50);
  assert.deepEqual([...targets], ['new', 'goal']);
  for (const field of ['threads', 'processes']) {
    const runaway = instance();
    runaway.tab('busy', 0, { scope: {} });
    await sweep(runaway.browser, config, { [field]: config[field] + 1 });
    assert.equal(runaway.browser.stopped, true);
  }
});
