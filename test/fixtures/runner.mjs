// Stands in for the browser-use runner (agent.py): one model call through the browser process, then its result.
// A call that fails ends the goal `stuck`, as the real one's repeated failures do.
let input = "";
for await (const chunk of process.stdin) input += chunk;
const job = JSON.parse(input);
const { baseUrl, token, tabId, threadId, goalId } = job.daemon;
const res = await fetch(`${baseUrl}/goalModel`, {
  method: "POST",
  headers: { "content-type": "application/json", "x-ai-browser-token": token },
  body: JSON.stringify({ tabId, threadId, goalId, request: { system: "s", content: [{ type: "text", text: job.spec.goal }], schema: { type: "object" } } }),
});
const reply = await res.json();
console.log(JSON.stringify(res.ok
  ? { status: "done", steps: [], final_report: reply.output.text }
  : { status: "stuck", error: reply.error, steps: [] }));
