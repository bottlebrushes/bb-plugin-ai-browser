import { test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import http from 'node:http';
import os from 'node:os';
import fs from 'node:fs';
import path from 'node:path';

test('ai-browser.GOAL.1 owner events and reconciliation close only threads bb reports archived or deleted, never on a failed lookup (404 included)', async t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-browser-owners-'));
  const dir = path.join(home, '.patchright-browser');
  fs.mkdirSync(dir);
  fs.writeFileSync(path.join(dir, 'token'), 'isolated-owner-test');
  const closed = [];
  const warnings = [];
  const server = http.createServer(async (req, res) => {
    if (req.url === '/owners') return res.end(JSON.stringify({ ok: true, threadIds: ['live', 'archived', 'missing', 'offline'] }));
    if (req.url === '/closeThread') {
      let body = '';
      for await (const chunk of req) body += chunk;
      closed.push(JSON.parse(body).threadId);
    }
    res.end(JSON.stringify({ ok: true, lifecycleVersion: 1 }));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.close(); fs.rmSync(home, { recursive: true, force: true }); });
  process.env.HOME = home;
  process.env.PATCHRIGHT_PORT = String(server.address().port);
  const { default: plugin } = await import('../../server.ts');
  const events = new Map();
  const idle = () => {};
  let done;
  const reconciled = new Promise(resolve => { done = resolve; });
  const bb = {
    events: { on: (name, fn) => events.set(name, fn) },
    onDispose: fn => t.after(fn), log: { info: idle, warn: message => warnings.push(message) },
    agents: { registerTool: idle }, http: { route: idle }, rpc: { register: idle }, cli: { register: idle },
    settings: { define: () => ({ get: async () => ({ boxBrowser: 'off', boxBrowserThreads: '' }) }) },
    hosts: { experimental_client: () => ({}) }, storage: { kv: {} }, background: { service: idle },
    sdk: { threads: { async get({ threadId }) {
      if (threadId === 'missing') throw Object.assign(Error('missing'), { status: 404 });
      if (threadId === 'offline') { done(); throw Object.assign(Error('offline'), { status: 503 }); }
      return { id: threadId, archivedAt: threadId === 'archived' ? 1000 : null };
    } } },
  };
  t.mock.timers.enable({ apis: ['setInterval'] });
  await plugin(bb);
  assert.equal(events.has('thread.failed'), false, 'a failed turn keeps the thread and its goal');
  for (const name of ['thread.archived', 'thread.deleted']) {
    await events.get(name)({ thread: { id: name } });
  }
  t.mock.timers.tick(60000);
  await reconciled;
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(closed, ['thread.archived', 'thread.deleted', 'archived']);
  assert.equal(warnings.length, 2);
});
