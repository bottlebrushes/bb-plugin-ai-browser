// A panel tab belongs to a thread and can be borrowed by successive goals.
// A goal owns everything else it opens, including nested and still-connecting popups.
export function limits(env = process.env) {
  function value(name, fallback) {
    const n = Number(env[`AI_BROWSER_${name}`]);
    return Number.isSafeInteger(n) && n > 0 && n <= 2147483647 ? n : fallback;
  }
  return {
    tabIdle: value('TAB_IDLE_MS', 600000),
    browserIdle: value('BROWSER_IDLE_MS', 900000),
    sweep: value('SWEEP_MS', 15000),
    tabs: value('MAX_TABS', 12),
    renderers: value('MAX_RENDERERS', 32),
    processes: value('MAX_PROCESSES', 64),
    threads: value('MAX_THREADS', 800),
  };
}

export async function scopedGoal(session, temporary, abort, run) {
  const scope = { abort, popups: new Set(), ending: false };
  session.scope = scope;
  session.goalRunning = true;
  session.lastActive = Date.now();
  try {
    return await run();
  } finally {
    scope.ending = true;
    try {
      await Promise.all([...scope.popups].map(popup => popup.close()));
      await session.browser.cleanTargets();
    } finally {
      session.scope = null;
      session.goalRunning = false;
      session.lastActive = Date.now();
      if (temporary) await session.close();
      else session.scheduleFrameCapture();
    }
  }
}

// ai-browser.GOAL.1: a tab with a starting or running goal is busy so lifecycle
// sweeps never evict it between reservation and scopedGoal.
function busy(tab) {
  return tab.scope || tab.goalStarting || tab.goalRunning || tab.readers || tab.connecting || tab.recoveryPromise;
}

function oldestIdle(tabs, except) {
  let oldest;
  for (const tab of tabs) {
    if (tab !== except && !busy(tab) && (!oldest || tab.lastActive < oldest.lastActive)) oldest = tab;
  }
  return oldest;
}

// Reservations count before the first await: parallel opens cannot all take the last slot.
export function reserve(browser, config, opener) {
  const tabs = browser.tabs();
  const full = tabs.length + browser.opening >= config.tabs;
  const victim = full && oldestIdle(tabs, opener);
  if (full && !victim) return null;
  browser.opening++;
  return victim ? victim.close('evicted: tab limit reached') : Promise.resolve();
}

export async function sweep(browser, config, stats, now = Date.now()) {
  if (stats && (stats.processes > config.processes || stats.threads > config.threads)) {
    console.error(`[watchdog] port=${browser.cdpPort} processes=${stats.processes} threads=${stats.threads}; stopping Chrome`);
    await browser.stop();
    return;
  }
  while (stats && stats.renderers > config.renderers) {
    const victim = oldestIdle(browser.tabs());
    console.error(`[watchdog] port=${browser.cdpPort} renderers=${stats.renderers}; ${victim ? 'evicting oldest idle tab' : 'stopping Chrome'}`);
    if (!victim) return browser.stop();
    await victim.close('evicted: renderer limit reached');
    // Chrome can exceed --renderer-process-limit for site isolation. Give
    // the evicted renderer time to exit, then enforce the limit even if busy.
    await new Promise(resolve => setTimeout(resolve, 500));
    stats = browser.stats();
    now = Date.now();
  }
  const remaining = browser.tabs();
  if (!browser.opening && remaining.every(tab => !busy(tab) && now - tab.lastActive >= config.browserIdle)) {
    await browser.stop();
    return;
  }
  await Promise.all(remaining.filter(tab => !busy(tab) && now - tab.lastActive >= config.tabIdle)
    .map(tab => tab.close(`idle for ${Math.round(config.tabIdle / 60000)} minutes`)));
  await browser.cleanTargets();
}
