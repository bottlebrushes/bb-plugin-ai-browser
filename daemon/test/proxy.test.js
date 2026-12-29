import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";

const daemonUrl = `http://127.0.0.1:${process.env.PATCHRIGHT_PORT || "39482"}`;
const tokenPath = `${process.env.HOME}/.patchright-browser/token`;

async function daemonRequest(path, body) {
  const token = fs.readFileSync(tokenPath, "utf8").trim();
  const response = await fetch(`${daemonUrl}${path}`, {
    method: body ? "POST" : "GET",
    headers: { "content-type": "application/json", "x-ai-browser-token": token },
    body: body ? JSON.stringify(body) : undefined,
  });
  const payload = await response.json();
  if (!response.ok || !payload.ok) throw new Error(payload.error || `daemon HTTP ${response.status}`);
  return payload;
}

test("createTab routes traffic through the requested SOCKS5 proxy", async (t) => {
  if (process.env.AI_BROWSER_PROXY_TEST !== "1") {
    t.skip("set AI_BROWSER_PROXY_TEST=1 to run against Chrome and wireproxy");
    return;
  }

  const tabId = `proxy-test-${Date.now()}`;
  const secondTabId = `${tabId}-second`;
  const proxy = process.env.AI_BROWSER_TEST_PROXY || "socks5://127.0.0.1:1110";
  try {
    const created = await daemonRequest("/createTab", {
      tabId,
      url: "https://am.i.mullvad.net/json",
      proxy,
    });
    assert.equal(created.tabId, tabId);

    let page;
    for (let attempt = 0; attempt < 20; attempt++) {
      await new Promise((resolve) => setTimeout(resolve, 500));
      try {
        page = (await daemonRequest("/read", { tabId })).result;
        if (page?.content?.includes("mullvad_exit_ip")) break;
      } catch {
        // The first read can race the new target's initial navigation.
      }
    }
    assert.match(page?.content || "", /\"country\":\"(?:USA|United States)\"/);
    assert.match(page?.content || "", /\"ip\":\"\d+\.\d+\.\d+\.\d+\"/);

    const second = await daemonRequest("/createTab", {
      tabId: secondTabId,
      url: "https://am.i.mullvad.net/json",
      proxy,
    });
    assert.equal(second.tabId, secondTabId);
    let secondPage;
    for (let attempt = 0; attempt < 20; attempt++) {
      await new Promise((resolve) => setTimeout(resolve, 500));
      secondPage = (await daemonRequest("/read", { tabId: secondTabId })).result;
      if (secondPage?.content?.includes("mullvad_exit_ip")) break;
    }
    assert.match(secondPage?.content || "", /\"ip\":\"\d+\.\d+\.\d+\.\d+\"/);
  } finally {
    await daemonRequest("/close", { tabId }).catch(() => {});
    await daemonRequest("/close", { tabId: secondTabId }).catch(() => {});
  }
});
