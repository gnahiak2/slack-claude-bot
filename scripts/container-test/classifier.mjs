// Container test for the auto-participation classifier sandbox.
//
// Runs the real classifier through the real Agent SDK and claude-as-agent
// wrapper, but with a stub Claude binary mounted over the bundled one. The stub
// records the uid, groups and capabilities it was started with, so this proves
// the classifier process runs as the message author's uid with no capabilities
// rather than as the root bot.
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";

const { prepareRuntimeDirs, ensureAgentDirs } = await import("/app/dist/privileges.js");
const { createAutoClassifier } = await import("/app/dist/participation.js");

const WS = "/app/workspaces";
const STATE = "/app/agent-state";
const DATA = "/app/data";
const OBSERVATION = "/tmp/classifier-observation.txt";
const uid = 20077;
const results = [];
function check(name, ok, detail = "") {
  results.push(Boolean(ok));
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
}

await prepareRuntimeDirs({ dataDir: DATA, workspacesDir: WS, log: () => undefined });
const agent = await ensureAgentDirs({
  slackUserId: "UCLASSIFIER",
  uid,
  workspaceDir: path.join(WS, "UCLASSIFIER"),
  log: () => undefined,
});

const classifier = createAutoClassifier({ timeoutMs: 4_000 });
const answer = await classifier({
  token: "sk-ant-api03-classifier-container-test-token",
  credentialKind: "api_key",
  model: "claude-haiku-5-5",
  text: "is this addressed to the assistant?",
  agent,
});
check("classifier fails closed when the stub exits without a result", answer === false);

const observed = readFileSync(OBSERVATION, "utf8");
const value = (key) => {
  const match = new RegExp(`^${key}[=:][ \\t]*(.*)$`, "m").exec(observed);
  return match?.[1]?.trim() ?? "";
};
check("classifier runs as the author's uid", value("uid") === String(uid), value("uid"));
check("classifier runs with the author's gid", value("gid") === String(uid), value("gid"));
check(
  "classifier has no supplementary groups",
  value("groups") === String(uid),
  value("groups"),
);
for (const key of ["CapInh", "CapPrm", "CapEff", "CapBnd", "CapAmb"]) {
  check(
    `classifier has no ${key}`,
    value(key).length > 0 && /^0+$/.test(value(key)),
    value(key),
  );
}
check("classifier has no_new_privs", value("NoNewPrivs") === "1", value("NoNewPrivs"));
check("classifier has no group list", value("Groups").replace(/\s+/g, "") === "", value("Groups"));

// Root must not write beneath an agent-controlled directory. Walk as the
// author's uid (the bot has no CAP_DAC_OVERRIDE) and require every entry to
// belong to that uid.
const walker = spawnSync(
  "setpriv",
  [
    `--reuid=${uid}`,
    `--regid=${uid}`,
    "--clear-groups",
    "--inh-caps=-all",
    "--bounding-set=-all",
    "--no-new-privs",
    "--",
    process.execPath,
    "/test/classifier-walk.mjs",
    path.join(WS, "UCLASSIFIER"),
    path.join(STATE, String(uid)),
  ],
  { encoding: "utf8" },
);
let walked = { entries: 0, rootOwned: ["walk failed"], error: walker.stderr };
try {
  walked = JSON.parse(walker.stdout.trim());
} catch {
  /* keep the failure marker */
}
check(
  "no root-owned entries under the author's directories",
  walker.status === 0 && walked.entries > 0 && walked.rootOwned.length === 0,
  JSON.stringify(walked),
);

const failed = results.filter((ok) => !ok).length;
console.log(`${results.length - failed}/${results.length} checks passed`);
process.exit(failed === 0 ? 0 : 1);
