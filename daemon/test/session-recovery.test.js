import assert from "node:assert/strict";
import { after, test } from "node:test";

process.env.PATCHRIGHT_PORT = String(39600 + Math.floor(Math.random() * 300));
const { createPageTarget, findPageTarget, server } = await import("../server.js");

after(() => server.close());

test("replaces a target acknowledged before it appears in /json/list", async () => {
  const closed = [];
  let creates = 0;
  let staleQueries = 0;
  const browser = {
    createdTargetIds: new Set(),
    async cdp(method, params) {
      if (method === "Target.createTarget") {
        creates++;
        return { targetId: creates === 1 ? "stale-target" : "replacement-target" };
      }
      if (method === "Target.getTargets") {
        if (creates === 1) {
          staleQueries++;
          return { targetInfos: [] };
        }
        return { targetInfos: [{ targetId: "replacement-target", type: "page", url: "about:blank" }] };
      }
      if (method === "Target.closeTarget") {
        closed.push(params.targetId);
        return {};
      }
      throw new Error(`unexpected CDP method ${method}`);
    },
  };

  const targetId = await createPageTarget(browser, { url: "about:blank", newWindow: true }, 2, 50);
  assert.equal(targetId, "replacement-target");
  assert.ok(staleQueries > 0);
  assert.deepEqual(closed, ["stale-target"]);
  assert.equal(await findPageTarget(browser, "stale-target"), null);
});
