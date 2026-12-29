import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Egress, proxyTimezone } from "../egress.js";

function egressWith(config) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "egress-test-"));
  if (config) fs.writeFileSync(path.join(dir, "egress.json"), JSON.stringify(config));
  const egress = new Egress(dir);
  egress.ensure = async () => egress.proxyUrl();
  return egress;
}

test("tabs without a proxy stay direct unless the egress is the enabled default", async () => {
  assert.equal(await egressWith(null).resolveProxy(undefined), null);
  assert.equal(await egressWith({ exitNode: "100.1.2.3" }).resolveProxy(undefined), null);
  assert.equal(await egressWith({ exitNode: "100.1.2.3", default: true, enabled: false }).resolveProxy(undefined), null);
  assert.equal(await egressWith({ exitNode: "100.1.2.3", default: true }).resolveProxy(undefined), "socks5://127.0.0.1:1055");
});

test("explicit proxy choices override the egress default", async () => {
  const egress = egressWith({ exitNode: "100.1.2.3", default: true, socksPort: 1066 });
  assert.equal(await egress.resolveProxy("direct"), null);
  assert.equal(await egress.resolveProxy("egress"), "socks5://127.0.0.1:1066");
  assert.equal(await egress.resolveProxy("socks5://127.0.0.1:1110"), "socks5://127.0.0.1:1110");
});

test("asking for the egress fails when it is not configured or disabled", async () => {
  await assert.rejects(new Egress(fs.mkdtempSync(path.join(os.tmpdir(), "egress-test-"))).resolveProxy("egress"), /not configured/);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "egress-test-"));
  fs.writeFileSync(path.join(dir, "egress.json"), JSON.stringify({ exitNode: "100.1.2.3", enabled: false }));
  await assert.rejects(new Egress(dir).resolveProxy("egress"), /disabled/);
});

test("proxy time zone comes from the exit, retried, socks5 resolved remotely", async () => {
  const seen = [];
  const replies = ["not json", JSON.stringify({ timezone: "" }), JSON.stringify({ ip: "203.0.113.7", timezone: "America/New_York" })];
  const tz = await proxyTimezone("socks5://127.0.0.1:1055", async (proxy) => {
    seen.push(proxy);
    return replies.shift();
  });
  assert.equal(tz, "America/New_York");
  assert.deepEqual(seen, Array(3).fill("socks5h://127.0.0.1:1055"));
});

test("proxy time zone is null (never a cached or host zone) when the exit can't be geolocated", async () => {
  assert.equal(await proxyTimezone("socks5://127.0.0.1:1055", async () => { throw new Error("timeout"); }), null);
  assert.equal(await proxyTimezone("not a url", async () => JSON.stringify({ timezone: "Europe/Helsinki" })), null);
  assert.equal(await proxyTimezone("ftp://127.0.0.1:21", async () => JSON.stringify({ timezone: "Europe/Helsinki" })), null);
});
