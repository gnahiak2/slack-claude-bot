import "./keepAlive.js";
import test from "node:test";
import assert from "node:assert/strict";

import {
  SlackAccessLookup,
  callWithRetry,
  collectPages,
  findInPages,
  isExternalAccount,
  retryAfterMs,
} from "../src/slackApi.ts";
import type { WebClient } from "@slack/web-api";

test("slackApi: a 429 is retried after Slack's retry_after", async () => {
  let calls = 0;
  const slept: number[] = [];

  const result = await callWithRetry(
    async () => {
      calls += 1;
      if (calls === 1) {
        throw Object.assign(new Error("rate limited"), {
          code: "slack_webapi_rate_limited_error",
          retryAfter: 1,
        });
      }
      return "ok";
    },
    {
      attempts: 3,
      sleep: async (ms) => {
        slept.push(ms);
      },
    },
  );

  assert.equal(result, "ok");
  assert.equal(calls, 2);
  assert.deepEqual(slept, [1000]);
});

test("slackApi: retry_after is capped so a tool call cannot sleep for minutes", async () => {
  assert.equal(retryAfterMs({ code: "slack_webapi_rate_limited_error", retryAfter: 600 }), 2000);
  assert.equal(retryAfterMs({ code: "slack_webapi_platform_error" }), null);
  assert.equal(retryAfterMs(new Error("boom")), null);
  assert.equal(retryAfterMs(null), null);
});

test("slackApi: a non-429 error is not retried, and attempts are bounded", async () => {
  let calls = 0;
  await assert.rejects(
    callWithRetry(async () => {
      calls += 1;
      throw new Error("channel_not_found");
    }),
    /channel_not_found/,
  );
  assert.equal(calls, 1);

  let limited = 0;
  await assert.rejects(
    callWithRetry(
      async () => {
        limited += 1;
        throw Object.assign(new Error("rate limited"), {
          code: "slack_webapi_rate_limited_error",
          retryAfter: 0,
        });
      },
      { attempts: 2, sleep: async () => undefined },
    ),
  );
  assert.equal(limited, 2);
});

test("slackApi: paging follows every cursor and reports whether it finished", async () => {
  const pages: Record<string, { items: string[]; nextCursor: string | null }> = {
    "": { items: ["a", "b"], nextCursor: "p2" },
    p2: { items: ["c"], nextCursor: "p3" },
    p3: { items: ["d"], nextCursor: null },
  };
  const fetched: Array<string | null> = [];

  const all = await collectPages(async (cursor) => {
    fetched.push(cursor);
    return pages[cursor ?? ""] ?? { items: [], nextCursor: null };
  }, 10);

  assert.deepEqual(fetched, [null, "p2", "p3"]);
  assert.deepEqual(all.items, ["a", "b", "c", "d"]);
  assert.equal(all.complete, true);

  const capped = await collectPages(async (cursor) => {
    return pages[cursor ?? ""] ?? { items: [], nextCursor: null };
  }, 2);
  assert.deepEqual(capped.items, ["a", "b", "c"]);
  assert.equal(capped.complete, false);
});

test("slackApi: membership search stops at a hit and treats a cut-off miss as unknown", async () => {
  const fetchPage = async (cursor: string | null) => {
    if (cursor === null) return { items: ["U1", "U2"], nextCursor: "p2" };
    if (cursor === "p2") return { items: ["U3"], nextCursor: null };
    return { items: [], nextCursor: null };
  };

  const hit = await findInPages(fetchPage, (member) => member === "U1", 10);
  assert.deepEqual(hit, { found: true, complete: true });

  const miss = await findInPages(
    async (cursor) => (cursor === null ? { items: ["U1"], nextCursor: "p2" } : { items: ["U2"], nextCursor: "p3" }),
    (member) => member === "U9",
    2,
  );
  assert.deepEqual(miss, { found: false, complete: false });

  const fullMiss = await findInPages(fetchPage, (member) => member === "U9", 3);
  assert.deepEqual(fullMiss, { found: false, complete: true });
});

// ---------------------------------------------------------------------------
// Guest / Slack Connect detection
// ---------------------------------------------------------------------------

function fakeLookupClient(options: {
  user?: Record<string, unknown>;
  teamId?: string;
  enterpriseId?: string;
}): WebClient {
  return {
    auth: {
      test: async () => ({
        ok: true,
        team_id: options.teamId ?? "T_BOT",
        enterprise_id: options.enterpriseId,
      }),
    },
    users: {
      info: async () => {
        if (!options.user) throw new Error("no user");
        return { ok: true, user: options.user };
      },
    },
  } as unknown as WebClient;
}

test("slackApi: Slack Connect strangers and other teams count as guests", async () => {
  assert.equal(
    isExternalAccount(
      { is_stranger: true, team_id: "T_BOT" },
      { teamId: "T_BOT", enterpriseId: null },
    ),
    true,
    "Slack Connect stranger is a guest even with a matching team id",
  );
  assert.equal(
    isExternalAccount(
      { team_id: "T_OTHER" },
      { teamId: "T_BOT", enterpriseId: null },
    ),
    true,
    "a different user team_id is a guest",
  );
  assert.equal(
    isExternalAccount(
      { team_id: "T_BOT" },
      { teamId: "T_BOT", enterpriseId: null },
    ),
    false,
  );
  assert.equal(
    isExternalAccount({ is_restricted: true }, { teamId: "T_BOT", enterpriseId: null }),
    true,
  );
  assert.equal(
    isExternalAccount({ is_ultra_restricted: true }, { teamId: "T_BOT", enterpriseId: null }),
    true,
  );
  assert.equal(
    isExternalAccount(
      { team_id: "T_OTHER", enterprise_user: { enterprise_id: "E1" } },
      { teamId: "T_BOT", enterpriseId: "E1" },
    ),
    false,
    "another workspace in the same Enterprise Grid org is not external",
  );
  assert.equal(
    isExternalAccount(
      { team_id: "T_OTHER", enterprise_user: { enterprise_id: "E2" } },
      { teamId: "T_BOT", enterpriseId: "E1" },
    ),
    true,
  );
  assert.equal(
    isExternalAccount({}, { teamId: null, enterpriseId: null }),
    true,
    "unknown identity fails closed to guest",
  );
});

test("slackApi: SlackAccessLookup.isGuest uses auth.test identity and caches", async () => {
  const client = fakeLookupClient({
    teamId: "T_BOT",
    user: { id: "U1", team_id: "T_OTHER" },
  });
  const lookup = new SlackAccessLookup(client);
  assert.equal(await lookup.isGuest("U1"), true);

  const stranger = new SlackAccessLookup(
    fakeLookupClient({ teamId: "T_BOT", user: { id: "U2", is_stranger: true } }),
  );
  assert.equal(await stranger.isGuest("U2"), true);

  const member = new SlackAccessLookup(
    fakeLookupClient({ teamId: "T_BOT", user: { id: "U3", team_id: "T_BOT" } }),
  );
  assert.equal(await member.isGuest("U3"), false);

  const grid = new SlackAccessLookup(
    fakeLookupClient({
      teamId: "T_BOT",
      enterpriseId: "E1",
      user: { id: "U4", team_id: "T_OTHER", enterprise_user: { enterprise_id: "E1" } },
    }),
  );
  assert.equal(await grid.isGuest("U4"), false);

  const failed = new SlackAccessLookup(fakeLookupClient({ teamId: "T_BOT" }));
  assert.equal(await failed.isGuest("U5"), null, "API errors stay null (denial)");
});

test("slackApi: membership uses users.conversations, so a channel with many members does not fail closed", async () => {
  const calls: string[] = [];
  const client = {
    conversations: {
      members: async () => {
        throw new Error("conversations.members must not be used for membership");
      },
    },
    users: {
      conversations: async (args: Record<string, unknown>) => {
        calls.push("users.conversations");
        assert.equal(args.user, "U1");
        return {
          ok: true,
          channels: [
            { id: "C_SMALL", name: "small" },
            { id: "C_HUGE", name: "huge" },
          ],
          response_metadata: {},
        };
      },
    },
  } as unknown as WebClient;
  const lookup = new SlackAccessLookup(client, { teamId: "T1", enterpriseId: "" });
  assert.equal(await lookup.isMember("C_HUGE", "U1"), true);
  assert.equal(await lookup.isMember("C_HUGE", "U1"), true, "cached per run");
  assert.deepEqual(calls, ["users.conversations"]);
  assert.equal(await lookup.isMember("C_OTHER", "U1"), false);
});

test("slackApi: a cut-off membership listing is unknown, not a denial", async () => {
  let page = 0;
  const client = {
    users: {
      conversations: async () => {
        page += 1;
        return {
          ok: true,
          channels: [{ id: `C${page}` }],
          response_metadata: { next_cursor: "more" },
        };
      },
    },
  } as unknown as WebClient;
  const lookup = new SlackAccessLookup(client, { teamId: "T1", enterpriseId: "" });
  assert.equal(await lookup.isMember("C_MISSING", "U1"), null);
});
