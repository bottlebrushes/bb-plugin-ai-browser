// Claude sometimes writes its whole tool call as text into the first string
// argument (`thinking`). These replies go through browser-use's real ainvoke and
// AgentOutput schema; only the call to the daemon is replaced.
// Needs the runner's Python environment; skipped when absent.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const DAEMON_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const PYTHON = [
  process.env.AI_BROWSER_TEST_PYTHON,
  path.join(DAEMON_DIR, "agent-venv/bin/python"),
  path.join(os.homedir(), ".patchright-browser/agent-venv/bin/python"),
].find((p) => p && fs.existsSync(p));

const PROGRAM = `
import asyncio, json, sys, time
sys.path.insert(0, sys.argv[1])
import agent
from browser_use import Tools
from browser_use.agent.views import AgentOutput
from browser_use.llm.messages import UserMessage

Output = AgentOutput.type_with_custom_actions(Tools().registry.create_action_model())

async def reply(tool_input):
    llm = agent.GoalModel(model="claude-sonnet-5")
    llm.post = lambda endpoint, body, timeout: {"ok": True, "output": tool_input, "usage": {"input_tokens": 1, "output_tokens": 1}}
    try:
        out = (await llm.ainvoke([UserMessage(content="x")], Output)).completion
    except Exception as e:
        return {"error": str(e)}
    return out.model_dump(exclude_none=True, mode="json")

async def required():
    asked = {}
    llm = agent.GoalModel(model="claude-sonnet-5")
    def post(endpoint, body, timeout):
        asked.update(body["request"])
        return {"output": {"memory": "m", "action": [{"wait": {"seconds": 1}}]}}
    llm.post = post
    await llm.ainvoke([UserMessage(content="x")], Output)
    return asked["schema"]["required"]

def budget_timeout():
    runner = agent.Runner.__new__(agent.Runner)
    runner.spec = {"maxSeconds": 10}
    runner.captcha_seconds = 0
    runner.timed_out = False
    runner.started = time.monotonic() - 4
    return runner._budget_timeout(200)

async def main():
    if len(sys.argv) > 2:
        if sys.argv[2] == "budget":
            return json.dump(budget_timeout(), agent.RESULT_OUT)
        return json.dump(await required(), agent.RESULT_OUT)
    json.dump([await reply(i) for i in json.load(sys.stdin)], agent.RESULT_OUT)
asyncio.run(main())
`;

function replies(inputs) {
  const run = spawnSync(PYTHON, ["-c", PROGRAM, DAEMON_DIR], {
    input: JSON.stringify(inputs), encoding: "utf8", timeout: 60000,
    env: { ...process.env, ANONYMIZED_TELEMETRY: "false" },
  });
  assert.equal(run.status, 0, run.stderr);
  return { out: JSON.parse(run.stdout), log: run.stderr };
}
const actions = (reply) => reply.action?.map((a) => Object.keys(a)[0]) ?? reply.error;

test("ai-browser.GOAL.7 a complete action list survives missing or broken closing tags", { skip: !PYTHON }, () => {
  const search = '[{"search": {"query": "通知 2019", "engine": "duckduckgo"}}]';
  const cases = {
    "no closing tag": `This page is blank.</thinking>\n<parameter name="memory">Sohu tab open</parameter>\n<parameter name="action">${search}`,
    "wrong closing tag": `I found it.\n<parameter name="next_goal">Search again.</next_goal>\n<parameter name="action">${search}</action">\n</invoke>\n`,
    "only the invoke is closed": `Not here.\n<parameter name="action">${search}\n</invoke>`,
    "action first, last text field unclosed": `On the page.\n<parameter name="action">${search}\n<parameter name="next_goal">Open the link with number.</invoke>\n`,
    "plan fields as text": `Next.\n<parameter name="plan_update">["Search", "Report"]\n<parameter name="current_plan_item">second\n<parameter name="action">${search}`,
    "no tag on the list": `I have found two links, so I search once more.\n${search}`,
  };
  const { out } = replies(Object.values(cases).map((thinking) => ({ thinking })));
  Object.keys(cases).forEach((name, i) => {
    assert.deepEqual(actions(out[i]), ["search"], `${name}: ${out[i].error}`);
    assert.equal(out[i].action[0].search.query, "通知 2019", name);
  });
  assert.equal(out[0].thinking, "This page is blank.");
  assert.equal(out[0].memory, "Sohu tab open");
  assert.equal(out[1].next_goal, "Search again.");
  assert.equal(out[3].next_goal, "Open the link with number.");
  assert.deepEqual(out[4].plan_update, ["Search", "Report"]);
});

test("ai-browser.GOAL.7 a reply without a complete, known action is refused and logged whole", { skip: !PYTHON }, () => {
  const refused = [
    "The search tab shows blank content.",
    'I will click.\n<parameter name="action">[{"click": {"index": 2',
    'Next.\n<parameter name="action">[{"launch_missiles": {"index": 2}}]',
    'I tried [{"click": {"index": 2}}] before and it did nothing.',
  ];
  const { out, log } = replies(refused.map((thinking) => ({ thinking })));
  out.forEach((reply, i) => assert.match(reply.error ?? JSON.stringify(reply), /Field required/, refused[i]));
  for (const text of refused) assert.ok(log.includes(JSON.stringify(text)), `not logged: ${text}`);
});

test("ai-browser.GOAL.7 a well-formed reply is untouched", { skip: !PYTHON }, () => {
  const good = { thinking: "ok", memory: "m", action: [{ click: { index: 2 } }, { wait: { seconds: 1 } }] };
  const { out } = replies([good]);
  assert.deepEqual(actions(out[0]), ["click", "wait"]);
  assert.equal(out[0].thinking, "ok");
});

test("ai-browser.MODEL.1 an answer is not refused for leaving out an optional field", { skip: !PYTHON }, () => {
  const run = spawnSync(PYTHON, ["-c", PROGRAM, DAEMON_DIR, "required"], { encoding: "utf8", timeout: 60000, env: { ...process.env, ANONYMIZED_TELEMETRY: "false" } });
  assert.equal(run.status, 0, run.stderr);
  const required = JSON.parse(run.stdout);
  assert.ok(required.includes("action"), run.stdout);
  assert.ok(!required.includes("plan_update"), run.stdout);
});
test("ai-browser.GOAL.8 model calls are capped by the remaining maxSeconds budget", { skip: !PYTHON }, () => {
  const run = spawnSync(PYTHON, ["-c", PROGRAM, DAEMON_DIR, "budget"], { encoding: "utf8", timeout: 60000, env: { ...process.env, ANONYMIZED_TELEMETRY: "false" } });
  assert.equal(run.status, 0, run.stderr);
  const timeout = JSON.parse(run.stdout);
  assert.ok(timeout > 5 && timeout <= 6, `remaining budget was ${timeout}s`);
});
