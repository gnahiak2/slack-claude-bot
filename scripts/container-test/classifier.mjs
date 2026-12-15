// Container test for the auto-participation classifier sandbox.
//
// Runs the real classifier through the real Agent SDK and claude-as-agent
// wrapper, but with a stub Claude binary mounted over the bundled one. The stub
// records the uid, groups and capabilities it was started with, so this proves
// the classifier process runs as the message author's uid with no capabilities
// rather than as the root bot.
import { lstatSync, readFileSync, readdirSync } from "node:fs";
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
  const match = new RegExp(`^${key}=(.*)$`, "m").exec(observed);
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

// Root must not write beneath an agent-controlled directory. Everything the
// wrapper/helper created belongs to the author's uid, and no root-owned entry
// appears in the workspace or private state.
const rootOwned = [];
const walk = (dir) => {
  const info = lstatSync(dir);
  if (info.uid === 0) rootOwned.push(dir);
  if (info.isDirectory()) {
    for (const entry of readdirSync(dir)) walk(path.join(dir, entry));
  }
};
walk(path.join(WS, "UCLASSIFIER"));
walk(path.join(STATE, String(uid)));
check("no root-owned entries under the author's directories", rootOwned.length === 0, rootOwned.join(", "));

const failed = results.filter((ok) => !ok).length;
console.log(`${results.length - failed}/${results.length} checks passed`);
process.exit(failed === 0 ? 0 : 1);
