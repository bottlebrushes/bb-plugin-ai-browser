// ai-browser.GOAL.9: the runner prints each step as it ends, in the form the
// daemon reads back when it has to kill the runner at the goal's budget.
// Needs the runner's Python environment; skipped when absent.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { progressSteps } from "../goal.js";

const DAEMON_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const PYTHON = [
  process.env.AI_BROWSER_TEST_PYTHON,
  path.join(DAEMON_DIR, "agent-venv/bin/python"),
  path.join(os.homedir(), ".patchright-browser/agent-venv/bin/python"),
].find((p) => p && fs.existsSync(p));

// Two finished steps of a real browser-use AgentOutput, then a step still
// running when the daemon's SIGKILL arrives (nothing more is printed).
const PROGRAM = `
import asyncio, sys
from types import SimpleNamespace
sys.path.insert(0, sys.argv[1])
import agent
from browser_use import ActionResult, Tools
from browser_use.agent.views import AgentOutput

Output = AgentOutput.type_with_custom_actions(Tools().registry.create_action_model())
def item(actions, results):
    return SimpleNamespace(model_output=Output.model_validate({"memory": "m", "action": actions}), result=results)

history = []
fake = SimpleNamespace(history=SimpleNamespace(history=history))
runner = agent.Runner.__new__(agent.Runner)
async def main():
    history.append(item([{"click": {"index": 4}}], [ActionResult()]))
    await runner.after_step(fake)
    history.append(item([{"input": {"index": 7, "text": "<secret>card_number</secret>", "clear": True}}],
                        [ActionResult(error="field gone")]))
    await runner.after_step(fake)
asyncio.run(main())
`;

test("ai-browser.GOAL.9 each finished step reaches the daemon before the runner ends", { skip: !PYTHON }, () => {
  const run = spawnSync(PYTHON, ["-c", PROGRAM, DAEMON_DIR], {
    encoding: "utf8", timeout: 60000, env: { ...process.env, ANONYMIZED_TELEMETRY: "false" },
  });
  assert.equal(run.status, 0, run.stderr);
  assert.deepEqual(progressSteps(run.stdout), [
    { step: 1, action: "click", detail: '{"index": 4}' },
    { step: 2, action: "input", detail: '{"index": 7, "text": "<secret>card_number</secret>", "clear": true}', action_error: "field gone" },
  ]);
});
