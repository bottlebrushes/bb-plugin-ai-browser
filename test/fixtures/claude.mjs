// Stands in for Claude Code: sends its prompt to the model API as the real one does (the plugin's self-check
// reads that), then answers. A goal whose text says HANG gets no answer while `hang` exists in its folder. Each
// goal's call adds a line to `asked`: its process id and text.
import fs from "node:fs";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

const dir = path.dirname(process.argv[1]);
const prompt = fs.readFileSync(0, "utf8");
const [{ text }] = JSON.parse(prompt).message.content;
await fetch(`${process.env.ANTHROPIC_BASE_URL}/v1/messages`, { method: "POST", body: prompt }).catch(() => {});
if (!text.startsWith("Page text:")) fs.appendFileSync(path.join(dir, "asked"), `${process.pid} ${text}\n`);
while (text.includes("HANG") && fs.existsSync(path.join(dir, "hang"))) await sleep(20);
console.log(JSON.stringify({ type: "result", structured_output: { text: `answered: ${text}` }, usage: {} }));
