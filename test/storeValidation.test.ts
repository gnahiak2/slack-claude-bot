import "./keepAlive.js";
/**
 * Store files must be refused when their JSON parses but the shape or version
 * is not one this build understands.
 *
 * Treating such a file as empty would overwrite every record on the next write,
 * exactly like a corrupt file. This covers every store, and proves that valid
 * files written by commit b6f3a80 (the last released schema) still load.
 */

import test from "node:test";
import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";

import { BudgetStore } from "../src/budget.ts";
import { ChannelConfigStore } from "../src/channelConfig.ts";
import { ConnectorPermissionStore } from "../src/connectorPermissions.ts";
import { ConnectorStore } from "../src/connectors.ts";
import { sealForUser } from "../src/crypto.ts";
import { DedupeStore } from "../src/dedupe.ts";
import { parseKeysFile } from "../src/keys.ts";
import { KnowledgeStore } from "../src/knowledge.ts";
import { MemoryStore } from "../src/memory.ts";
import { PrefsStore } from "../src/prefs.ts";
import { ScheduleStore } from "../src/schedules.ts";
import {
  InvalidStoreError,
  SessionStore,
  UserStore,
} from "../src/store.ts";
import { UidStore } from "../src/uids.ts";
import { UsageStore } from "../src/usage.ts";
import { hexKey } from "./helpers.ts";

const RING = parseKeysFile(`k1:${hexKey(1)}\n`);
/** The token sealed inside test/fixtures/b6f3a80/users.json. */
const TOKEN = "sk-ant-api03-fixture-token";

/** Real files written by commit b6f3a80 (the last released schema). */
const FIXTURES = path.join(import.meta.dirname, "fixtures", "b6f3a80");

async function tempDir(): Promise<string> {
  return fs.mkdtemp(path.join(os.tmpdir(), "scb-store-"));
}

/** Write a JSON file and return its path. */
async function writeJson(dir: string, name: string, value: unknown): Promise<string> {
  const file = path.join(dir, name);
  await fs.writeFile(file, JSON.stringify(value, null, 2), "utf8");
  return file;
}

interface StoreCase {
  name: string;
  /** A store instance for one file. */
  store: (file: string) => { init: () => Promise<void> };
  /** A valid file section's key, used for the wrong-shape case. */
  requiredKey: string;
  /** Data for a b6f3a80-era valid file (mutated for the invalid cases). */
  fixture: () => unknown;
  /** A real b6f3a80 file that must load unchanged. */
  fixtureFile?: string;
  /** Assert the fixture's record is visible after init. */
  assertLoaded?: (store: unknown) => void | Promise<void>;
}

const NOW = new Date("2026-12-13T12:00:00.000Z");

function storeCases(dir: string): StoreCase[] {
  const sealed = sealForUser(RING, "U1", TOKEN);
  return [
    {
      name: "users.json",
      fixtureFile: "users.json",
      store: (file) => new UserStore(file, RING),
      requiredKey: "users",
      fixture: () => ({
        version: 1,
        users: {
          U1: { sealed, updatedAt: "2026-12-13T10:00:00.000Z" },
        },
      }),
      assertLoaded: async (store) => {
        const read = await (store as UserStore).readCredential("U1");
        assert.equal(read.state, "ok");
        if (read.state === "ok") assert.equal(read.token, TOKEN);
      },
    },
    {
      name: "sessions.json",
      fixtureFile: "sessions.json",
      store: (file) => new SessionStore(file),
      requiredKey: "sessions",
      fixture: () => ({
        version: 1,
        sessions: {
          "C1:1.0:U1": {
            sessionId: "sess-old",
            ownerUserId: "U1",
            updatedAt: "2026-12-13T10:00:00.000Z",
          },
        },
      }),
      assertLoaded: (store) => {
        assert.equal((store as SessionStore).get("C1:1.0:U1")?.sessionId, "sess-old");
      },
    },
    {
      name: "uids.json",
      fixtureFile: "uids.json",
      store: (file) => new UidStore(file),
      requiredKey: "users",
      fixture: () => ({ version: 1, nextUid: 20001, users: { U1: 20000 } }),
      assertLoaded: async (store) => {
        assert.equal(await (store as UidStore).uidFor("U1"), 20000);
      },
    },
    {
      name: "dedupe.json",
      fixtureFile: "dedupe.json",
      store: (file) => new DedupeStore(file),
      requiredKey: "entries",
      fixture: () => ({
        version: 1,
        entries: { "C1:1.0": Date.now() },
      }),
      assertLoaded: async (store) => {
        assert.equal(await (store as DedupeStore).claim("C1:1.0"), false);
      },
    },
    {
      name: "prefs.json",
      fixtureFile: "prefs.json",
      store: (file) => new PrefsStore(file),
      requiredKey: "users",
      fixture: () => ({
        version: 1,
        users: { U1: { model: "claude-opus-5-5", footer: "full", updatedAt: "2026-12-13T10:00:00.000Z" } },
      }),
      assertLoaded: (store) => {
        assert.equal((store as PrefsStore).getModel("U1"), "claude-opus-5-5");
        assert.equal((store as PrefsStore).getFooter("U1"), "full");
      },
    },
    {
      name: "usage.json",
      fixtureFile: "usage.json",
      store: (file) => new UsageStore(file, () => NOW),
      requiredKey: "users",
      fixture: () => ({
        version: 1,
        users: {
          U1: {
            days: {
              "2026-12-13": {
                runs: 2,
                inputTokens: 100,
                outputTokens: 20,
                cacheReadTokens: 0,
                cacheWriteTokens: 0,
                costUsd: 0.02,
                notionalCostUsd: 0,
                generationMs: 100,
                timedOutputTokens: 20,
                errors: 0,
                stopped: 0,
              },
            },
            models: {},
            allTime: {
              runs: 2,
              inputTokens: 100,
              outputTokens: 20,
              cacheReadTokens: 0,
              cacheWriteTokens: 0,
              costUsd: 0.02,
              notionalCostUsd: 0,
              generationMs: 100,
              timedOutputTokens: 20,
              errors: 0,
              stopped: 0,
            },
          },
        },
      }),
      assertLoaded: (store) => {
        const totals = (store as UsageStore).totalsFor("U1", "today");
        assert.equal(totals.runs, 2);
        assert.equal(totals.costUsd, 0.02);
        // A store written before this counter existed reads as zero, not NaN.
        assert.equal(totals.estimatedRuns, 0);
      },
    },
    {
      name: "memory.json",
      store: (file) => new MemoryStore(file, RING),
      requiredKey: "entries",
      fixture: () => ({ version: 1, entries: {} }),
    },
    {
      name: "schedules.json",
      store: (file) => new ScheduleStore(file, RING, { now: () => NOW.getTime() }),
      requiredKey: "schedules",
      fixture: () => ({ version: 1, schedules: {} }),
    },
    {
      name: "budget.json",
      store: (file) => new BudgetStore(file, { now: () => NOW }),
      requiredKey: "users",
      fixture: () => ({ version: 1, users: {}, channels: {} }),
    },
    {
      name: "channels.json",
      store: (file) => new ChannelConfigStore(file, RING),
      requiredKey: "channels",
      fixture: () => ({ version: 1, channels: {} }),
    },
    {
      name: "connectors.json",
      store: (file) =>
        new ConnectorStore(file, RING, {
          lookup: async () => [{ address: "93.184.216.34", family: 4 }],
        }),
      requiredKey: "users",
      fixture: () => ({ version: 1, users: {} }),
    },
    {
      name: "connector-permissions.json",
      store: (file) => new ConnectorPermissionStore(file),
      requiredKey: "users",
      fixture: () => ({ version: 1, users: {} }),
    },
    {
      name: "knowledge.json",
      store: (file) =>
        new KnowledgeStore(file, path.join(dir, "knowledge-files")),
      requiredKey: "channels",
      fixture: () => ({ version: 1, channels: {} }),
    },
  ];
}

test("stores: valid files written before the schema additions still load (b6f3a80 fixtures)", async () => {
  const dir = await tempDir();
  try {
    for (const entry of storeCases(dir)) {
      const file = path.join(dir, entry.name);
      if (entry.fixtureFile) {
        await fs.copyFile(path.join(FIXTURES, entry.fixtureFile), file);
        if (entry.name === "dedupe.json") {
          // The dedupe store is a 15-minute TTL: keep the b6f3a80 shape but
          // make the claim recent so it is still "in flight".
          const parsed = JSON.parse(await fs.readFile(file, "utf8")) as {
            entries: Record<string, number>;
          };
          for (const key of Object.keys(parsed.entries)) parsed.entries[key] = Date.now();
          await fs.writeFile(file, JSON.stringify(parsed));
        }
      } else {
        await writeJson(dir, entry.name, entry.fixture());
      }
      const store = entry.store(file);
      await store.init();
      if (entry.assertLoaded) await entry.assertLoaded(store);
    }
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("stores: valid JSON with an unknown version refuses to start", async () => {
  const dir = await tempDir();
  try {
    for (const entry of storeCases(dir)) {
      const fixture = entry.fixture() as Record<string, unknown>;
      const file = await writeJson(dir, entry.name, { ...fixture, version: 2 });
      await assert.rejects(
        () => entry.store(file).init(),
        (err: unknown) => err instanceof InvalidStoreError && /version 2/.test(err.message),
        `${entry.name} must refuse version 2`,
      );
      // The file is untouched: it is not overwritten or deleted.
      assert.equal(JSON.parse(await fs.readFile(file, "utf8")).version, 2);
    }
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("stores: valid JSON with the wrong shape refuses to start", async () => {
  const dir = await tempDir();
  try {
    for (const entry of storeCases(dir)) {
      const fixture = entry.fixture() as Record<string, unknown>;
      // The required section is an array instead of an object.
      const file = await writeJson(dir, entry.name, {
        ...fixture,
        [entry.requiredKey]: [],
      });
      await assert.rejects(
        () => entry.store(file).init(),
        (err: unknown) =>
          err instanceof InvalidStoreError &&
          err.message.includes(`"${entry.requiredKey}"`),
        `${entry.name} must refuse a non-object "${entry.requiredKey}"`,
      );
    }

    // A JSON array or scalar is not a store file at all.
    const broken = await writeJson(dir, "array.json", [1, 2, 3]);
    await assert.rejects(
      () => new PrefsStore(broken).init(),
      (err: unknown) => err instanceof InvalidStoreError,
    );
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("stores: a missing file still starts empty (fresh deployment)", async () => {
  const dir = await tempDir();
  try {
    const prefs = new PrefsStore(path.join(dir, "prefs.json"));
    await prefs.init();
    assert.equal(prefs.getModel("U1"), null);
    const sessions = new SessionStore(path.join(dir, "sessions.json"));
    await sessions.init();
    assert.equal(sessions.get("C1:1.0:U1"), null);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("sessions.json: the new `threads` section loads, and an older build's file still does", async () => {
  const dir = await tempDir();
  try {
    const file = path.join(dir, "sessions.json");
    // A file written by this build: sessions plus the thread marks.
    await fs.writeFile(
      file,
      JSON.stringify({
        version: 1,
        sessions: {
          "C1:1.0:U1": {
            sessionId: "sess-1",
            ownerUserId: "U1",
            updatedAt: "2026-01-01T00:00:00.000Z",
          },
        },
        threads: {
          "C1:1.0": {
            updatedAt: "2026-01-01T00:00:00.000Z",
            searchDroppedAt: "2026-01-01T00:00:00.000Z",
            // An unknown extra field in a mark is ignored, not fatal.
            future: true,
          },
        },
      }),
      { mode: 0o600 },
    );
    const store = new SessionStore(file);
    await store.init();
    assert.equal(store.get("C1:1.0:U1")?.sessionId, "sess-1");
    assert.equal(store.hasThread("C1", "1.0"), true);
    assert.equal(
      store.threadMark("C1", "1.0")?.searchDroppedAt,
      "2026-01-01T00:00:00.000Z",
    );

    // A file written by an older build (no `threads` at all) loads unchanged:
    // that is what a rollback sees.
    await fs.writeFile(
      file,
      JSON.stringify({
        version: 1,
        sessions: {
          "C1:1.0:U1": {
            sessionId: "sess-1",
            ownerUserId: "U1",
            updatedAt: "2026-01-01T00:00:00.000Z",
          },
        },
      }),
      { mode: 0o600 },
    );
    const old = new SessionStore(file);
    await old.init();
    assert.equal(old.get("C1:1.0:U1")?.sessionId, "sess-1");
    assert.equal(old.threadMark("C1", "1.0"), null);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});
