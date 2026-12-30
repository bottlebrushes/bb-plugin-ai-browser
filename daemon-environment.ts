// ai-browser.BOX.7: the box's browser and runner connect to sites directly;
// nothing of the sandbox guardian's proxy or placeholders reaches them, and no
// model credential does either (SERVER.3).
export function daemonEnvironment(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(env)) {
    if (/^(https?|all|no)_proxy$/iu.test(key) || /guardian/iu.test(key) || /^(ANTHROPIC|CLAUDE|OPENAI)_/u.test(key)) continue;
    if (typeof value === "string" && /guardian-[a-z0-9-]+/u.test(value)) continue;
    out[key] = value;
  }
  return out;
}
