// The deployed image itself: its executable under the platform's capability set,
// against a fake Slack API. Run with the image's own node, as root:
//
//   node /test/smoke.mjs
import { spawn, spawnSync } from "node:child_process";
import { createHmac, randomBytes } from "node:crypto";
import { mkdirSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";

const BOT = "/app/slack-claude-bot";
const SIGNING_SECRET = randomBytes(16).toString("hex");
const SECRETS = "/tmp/secrets";
const results = [];
function check(name, ok, detail = "") {
  results.push(ok);
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${ok || !detail ? "" : `  (${detail})`}`);
}

const calls = [];
const api = createServer((request, response) => {
  request.resume();
  request.on("end", () => {
    const method = request.url.replace(/^\/(api\/)?/, "");
    calls.push(method);
    response.setHeader("content-type", "application/json");
    response.end(JSON.stringify({ ok: true, user_id: "UBOT", user: "claude", team_id: "T1", ts: "1.2" }));
  });
});
await new Promise((resolve) => api.listen(0, "127.0.0.1", resolve));

mkdirSync(SECRETS, { mode: 0o700 });
const secret = (name, value) => {
  writeFileSync(`${SECRETS}/${name}`, value, { mode: 0o600 });
  return `${SECRETS}/${name}`;
};
// A workspace from an earlier release: startup hands it to its user's uid with
// the file helper, which is the executable started again through setpriv.
mkdirSync("/app/workspaces/USMOKE", { recursive: true });

let output = "";
const bot = spawn(BOT, [], {
  cwd: "/app",
  env: {
    PATH: process.env.PATH,
    SLACK_BOT_TOKEN_FILE: secret("bot", "xoxb-fake-smoke-token"),
    SLACK_SIGNING_SECRET_FILE: secret("signing", SIGNING_SECRET),
    ENCRYPTION_KEYS_FILE: secret("keys", `k1:${randomBytes(32).toString("hex")}`),
    SLACK_API_URL: `http://127.0.0.1:${api.address().port}/`,
  },
});
bot.stdout.on("data", (chunk) => (output += chunk));
bot.stderr.on("data", (chunk) => (output += chunk));
const exited = new Promise((resolve) => bot.on("close", (code, signal) => resolve(code ?? signal)));
const waitFor = async (predicate) => {
  for (let i = 0; i < 300 && !predicate(); i += 1) await new Promise((r) => setTimeout(r, 50));
  return predicate();
};

const ready = await waitFor(() => output.includes("ready (model=") || bot.exitCode !== null);
check("the bot starts", ready && bot.exitCode === null, output);
check("the agent sandbox is active", output.includes("agent sandbox active"), output);
check("the existing workspace was migrated", !output.includes("could not migrate"), output);
const owner = statSync("/app/workspaces/USMOKE").uid;
check("the workspace belongs to an agent uid", owner >= 20000 && owner <= 59999, String(owner));

const base = "http://127.0.0.1:3000";
const health = await fetch(`${base}/claude/healthz`).then((r) => r.json(), (e) => ({ error: String(e) }));
check("health answers", health.ok === true, JSON.stringify(health));

async function event(secretValue) {
  const body = JSON.stringify({
    type: "event_callback",
    team_id: "T1",
    event: { type: "message", channel: "D1", channel_type: "im", user: "U1", text: "!help", ts: "1700000000.000100" },
  });
  const timestamp = String(Math.floor(Date.now() / 1000));
  const signature = createHmac("sha256", secretValue).update(`v0:${timestamp}:${body}`).digest("hex");
  const response = await fetch(`${base}/claude/slack/events`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-slack-request-timestamp": timestamp,
      "x-slack-signature": `v0=${signature}`,
    },
    body,
  });
  return response.status;
}
const posted = () => calls.some((method) => method.startsWith("chat.post"));
check("a badly signed event is refused", (await event("0".repeat(32))) === 401 && !posted());
check("a signed event is accepted", (await event(SIGNING_SECRET)) === 200);
check("the event was answered", await waitFor(posted), calls.join(","));

// The other helpers, as the bot starts them.
const asAgent = (uid, args, input) =>
  spawnSync(
    "setpriv",
    [`--reuid=${uid}`, `--regid=${uid}`, "--clear-groups", "--no-new-privs", "--", BOT, ...args],
    { cwd: "/", env: { PATH: "/usr/bin:/bin" }, encoding: "utf8", input },
  );
const ws = "/app/workspaces/USMOKE";
const put = asAgent(owner, ["__agent-fs", "put", ws, "1700000000.000100", "a.txt"], "hello");
check("the file helper writes as the user", put.status === 0, put.stderr);
const skills = asAgent(owner, ["__list-skills", `${ws}/skills`]);
check("the skills helper runs as the user", skills.status === 0, skills.stderr);
const foreign = asAgent(owner + 1, ["__read-file", `${ws}/uploads`, ws, "100"]);
check("another user's uid reads nothing", foreign.status === 3 && foreign.stdout === "", foreign.stderr);
for (const helper of ["__agent-fs", "__read-file", "__list-skills"]) {
  const root = spawnSync(BOT, [helper, "/etc", "/", "9999"], { encoding: "utf8" });
  check(`${helper} refuses to run as root`, root.status !== 0 && root.stdout === "", root.stderr);
}
const write = asAgent(owner, []);
check("an agent cannot start the bot", write.status !== 0, `exit ${write.status}`);
const mode = statSync(BOT);
check("the executable is root-owned 0755", mode.uid === 0 && (mode.mode & 0o7777) === 0o755);

bot.kill("SIGTERM");
check("SIGTERM exits cleanly", (await exited) === 0, output);
api.close();

const failed = results.filter((ok) => !ok).length;
console.log(`${results.length - failed}/${results.length} checks passed`);
process.exit(failed === 0 ? 0 : 1);
