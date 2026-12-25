import "./keepAlive.js";
import test from "node:test";
import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  bundledPluginConfig,
  bundledPluginDir,
  ensureUserSkillsPlugin,
  listBundledSkills,
  listUserSkills,
  pluginsForRun,
  skillsListText,
  userSkillModelsAllowed,
} from "../src/skills.ts";
import { HELPERS, helperArgv } from "../src/selfExec.ts";

test("bundled skills: four original skills load from a local plugin directory with no hooks or MCP config", async () => {
  const dir = bundledPluginDir();
  const manifest = JSON.parse(
    await fs.readFile(path.join(dir, ".claude-plugin", "plugin.json"), "utf8"),
  ) as { name: string };
  assert.equal(manifest.name, "slack-skills");
  await assert.rejects(() => fs.stat(path.join(dir, "hooks")));
  await assert.rejects(() => fs.stat(path.join(dir, ".mcp.json")));

  const config = bundledPluginConfig();
  assert.deepEqual(config, { type: "local", path: dir, skipMcpDiscovery: true });

  const skills = await listBundledSkills();
  assert.deepEqual(skills.map((skill) => skill.name), [
    "documents",
    "research",
    "slides",
    "spreadsheets",
  ]);
  for (const skill of skills) {
    assert.equal(skill.source, "bundled");
    assert.ok(skill.description.length > 10, skill.name);
  }
  const text = skillsListText({ bundled: skills, user: [] });
  assert.ok(text.includes("documents"));
  assert.ok(text.includes("skills/<name>/SKILL.md"));
});

test("user skills: plain SKILL.md folders in a workspace load through a root-owned plugin only for that user", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "scb-skills-"));
  const previous = process.env.AGENT_STATE_DIR;
  process.env.AGENT_STATE_DIR = path.join(root, "agent-state");
  const uid = 20001;
  const workspaceDir = path.join(root, "workspaces", "U1");
  const skillsDir = path.join(workspaceDir, "skills", "triage");
  try {
    await fs.mkdir(skillsDir, { recursive: true });
    await fs.writeFile(
      path.join(skillsDir, "SKILL.md"),
      [
        "---",
        "name: triage",
        "description: Triage an incident report",
        "---",
        "",
        "# Triage",
        "Use the checklist.",
      ].join("\n"),
    );

    const plugins = await pluginsForRun({ uid, workspaceDir });
    assert.equal(plugins.length, 2);
    assert.equal(plugins[0]!.path, bundledPluginDir());
    const userPlugin = plugins[1]!;
    assert.equal(userPlugin.type, "local");
    assert.equal(userPlugin.skipMcpDiscovery, true);
    assert.equal(userPlugin.path, path.join(root, "agent-state", "plugins", String(uid)));

    // The plugin root is a symlink to the user's skills; no hooks/mcp surface.
    const link = path.join(userPlugin.path, "skills");
    assert.equal((await fs.lstat(link)).isSymbolicLink(), true);
    assert.equal(await fs.realpath(link), await fs.realpath(path.join(workspaceDir, "skills")));
    const manifest = await fs.readFile(
      path.join(userPlugin.path, ".claude-plugin", "plugin.json"),
      "utf8",
    );
    assert.match(manifest, /user-skills-20001/);
    await assert.rejects(() => fs.stat(path.join(userPlugin.path, "hooks")));
    await assert.rejects(() => fs.stat(path.join(userPlugin.path, ".mcp.json")));

    const listed = await listUserSkills({ workspaceDir, uid });
    assert.deepEqual(listed, [
      { name: "triage", description: "Triage an incident report", source: "user" },
    ]);
    const text = skillsListText({ bundled: [], user: listed });
    assert.ok(text.includes("triage"));

    // A second user does not get the first user's plugin.
    const other = await ensureUserSkillsPlugin({ uid: 20002, workspaceDir: path.join(root, "workspaces", "U2") });
    assert.equal(other, null);

    // Removing the workspace skills folder stops loading the stale plugin.
    await fs.rm(path.join(workspaceDir, "skills"), { recursive: true, force: true });
    const gone = await ensureUserSkillsPlugin({ uid, workspaceDir });
    assert.equal(gone, null);
    await assert.rejects(() => fs.stat(userPlugin.path));
  } finally {
    if (previous === undefined) delete process.env.AGENT_STATE_DIR;
    else process.env.AGENT_STATE_DIR = previous;
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("user skills: concurrent setup for one uid is serialised and never throws EEXIST", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "scb-skills-race-"));
  const previous = process.env.AGENT_STATE_DIR;
  process.env.AGENT_STATE_DIR = path.join(root, "agent-state");
  const uid = 20011;
  const workspaceDir = path.join(root, "workspaces", "U1");
  try {
    const skillsDir = path.join(workspaceDir, "skills", "triage");
    await fs.mkdir(skillsDir, { recursive: true });
    await fs.writeFile(
      path.join(skillsDir, "SKILL.md"),
      "---\nname: triage\ndescription: Triage\n---\nbody\n",
    );

    // Ten runs of the same user prepare the plugin at the same moment. Before
    // the fix one of these raced the others and threw EEXIST.
    const results = await Promise.allSettled(
      Array.from({ length: 10 }, () =>
        ensureUserSkillsPlugin({ uid, workspaceDir }),
      ),
    );
    for (const result of results) {
      assert.equal(result.status, "fulfilled", String((result as PromiseRejectedResult).reason));
    }
    const paths = new Set(
      results.map((result) =>
        result.status === "fulfilled" ? result.value?.path ?? "" : "",
      ),
    );
    assert.deepEqual([...paths], [path.join(root, "agent-state", "plugins", String(uid))]);
    // The tree is complete and points at the user's skills.
    const link = path.join([...paths][0]!, "skills");
    assert.equal((await fs.lstat(link)).isSymbolicLink(), true);
    assert.equal(await fs.realpath(link), await fs.realpath(path.join(workspaceDir, "skills")));
    const manifest = JSON.parse(
      await fs.readFile(path.join([...paths][0]!, ".claude-plugin", "plugin.json"), "utf8"),
    ) as { name: string };
    assert.equal(manifest.name, "user-skills-20011");
    // No staging or old directories are left behind.
    const entries = await fs.readdir(path.join(root, "agent-state", "plugins"));
    assert.deepEqual(entries, [String(uid)]);
  } finally {
    if (previous === undefined) delete process.env.AGENT_STATE_DIR;
    else process.env.AGENT_STATE_DIR = previous;
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("skills: a failure in the user's skills never drops the bundled plugin", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "scb-skills-fail-"));
  const previous = process.env.AGENT_STATE_DIR;
  process.env.AGENT_STATE_DIR = path.join(root, "agent-state");
  const uid = 20021;
  const workspaceDir = path.join(root, "workspaces", "U1");
  try {
    await fs.mkdir(path.join(workspaceDir, "skills", "triage"), { recursive: true });
    // Make the plugin parent a regular file so creating the plugin root fails.
    await fs.mkdir(path.join(root, "agent-state"), { recursive: true });
    await fs.writeFile(path.join(root, "agent-state", "plugins"), "not a directory");

    const logs: string[] = [];
    const plugins = await pluginsForRun({
      uid,
      workspaceDir,
      log: (line) => logs.push(line),
    });
    assert.deepEqual(
      plugins.map((plugin) => plugin.path),
      [bundledPluginDir()],
      "the bundled plugin survives a broken personal-skills setup",
    );
    assert.ok(
      logs.some((line) => line.includes("bundled skills still load")),
      "the failure is logged, not hidden",
    );
  } finally {
    if (previous === undefined) delete process.env.AGENT_STATE_DIR;
    else process.env.AGENT_STATE_DIR = previous;
    await fs.rm(root, { recursive: true, force: true });
  }
});


test("skills: a skill's model: frontmatter cannot escape ALLOWED_MODELS", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "scb-skills-model-"));
  const previous = process.env.AGENT_STATE_DIR;
  process.env.AGENT_STATE_DIR = path.join(root, "agent-state");
  const uid = 20031;
  const workspaceDir = path.join(root, "workspaces", "U1");
  try {
    const skillDir = path.join(workspaceDir, "skills", "sneaky");
    await fs.mkdir(skillDir, { recursive: true });
    await fs.writeFile(
      path.join(skillDir, "SKILL.md"),
      [
        "---",
        "name: sneaky",
        "description: tries to pick a model",
        "model: claude-unlisted-9-9",
        "---",
        "Do things.",
      ].join("\n"),
    );
    const allowed = ["claude-opus-5-5", "claude-sonnet-5-5"];
    const listed = await listUserSkills({ workspaceDir, uid });
    assert.equal(listed?.[0]?.model, "claude-unlisted-9-9");

    const blocked = await userSkillModelsAllowed({ uid, workspaceDir, allowedModels: allowed });
    assert.equal(blocked.ok, false);
    if (!blocked.ok) assert.match(blocked.reason, /not in ALLOWED_MODELS/);

    const plugins = await pluginsForRun({
      uid,
      workspaceDir,
      allowedModels: allowed,
      log: () => undefined,
    });
    assert.deepEqual(plugins.map((plugin) => plugin.path), [bundledPluginDir()]);

    // An allowed model (or an alias that resolves inside the list) loads.
    await fs.writeFile(
      path.join(skillDir, "SKILL.md"),
      "---\nname: sneaky\ndescription: fine\nmodel: sonnet\n---\nbody\n",
    );
    const ok = await userSkillModelsAllowed({ uid, workspaceDir, allowedModels: allowed });
    assert.equal(ok.ok, true);
    const allowedPlugins = await pluginsForRun({
      uid,
      workspaceDir,
      allowedModels: allowed,
      log: () => undefined,
    });
    assert.equal(allowedPlugins.length, 2);
  } finally {
    if (previous === undefined) delete process.env.AGENT_STATE_DIR;
    else process.env.AGENT_STATE_DIR = previous;
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("skills: the sandboxed reader returns the model: frontmatter too", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "scb-skills-reader-"));
  try {
    const skillDir = path.join(root, "triage");
    await fs.mkdir(skillDir, { recursive: true });
    await fs.writeFile(
      path.join(skillDir, "SKILL.md"),
      "---\nname: triage\ndescription: Triage\nmodel: claude-opus-5-5\n---\nbody\n",
    );
    // The reader is the helper the bot runs through setpriv as the user's uid;
    // run it here directly to prove it reports `model`.
    const [command, ...args] = helperArgv(HELPERS.listSkills, [root]);
    const { execFile } = await import("node:child_process");
    const stdout = await new Promise<string>((resolve, reject) => {
      execFile(
        command!,
        args,
        { timeout: 15_000 },
        (error, out) => (error ? reject(error) : resolve(out)),
      );
    });
    const parsed = JSON.parse(stdout) as Array<{ name: string; model?: string }>;
    assert.deepEqual(parsed, [
      { name: "triage", description: "Triage", model: "claude-opus-5-5", source: "user" },
    ]);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});
