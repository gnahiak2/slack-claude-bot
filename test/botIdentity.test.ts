import "./keepAlive.js";
/**
 * The bot's own identity and the rules around it: `auth.test` is retried, and a
 * connect link is only issued once the workspace is known (because the link
 * pins it with `team=` and the state is bound to it).
 */

import test from "node:test";
import assert from "node:assert/strict";

import {
  UNKNOWN_IDENTITY,
  canPinWorkspace,
  fetchBotIdentity,
  identityFromAuthTest,
} from "../src/botIdentity.ts";

/** A sleep that records instead of waiting. */
function sleeper(): { sleep: (ms: number) => Promise<void>; delays: number[] } {
  const delays: number[] = [];
  return {
    delays,
    sleep: async (ms: number) => {
      delays.push(ms);
    },
  };
}

test("identity: auth.test fields are normalized, and a missing team is not usable", () => {
  assert.deepEqual(
    identityFromAuthTest({
      user_id: "UBOT",
      user: "claude",
      team_id: "T1",
      enterprise_id: "E1",
    }),
    { userId: "UBOT", userName: "claude", teamId: "T1", enterpriseId: "E1" },
  );
  assert.deepEqual(identityFromAuthTest({ user_id: "UBOT", team_id: " T1 " }).teamId, "T1");
  assert.deepEqual(identityFromAuthTest({ user_id: "UBOT" }), {
    userId: "UBOT",
    userName: "",
    teamId: "",
    enterpriseId: "",
  });
  assert.deepEqual(identityFromAuthTest(null), { ...UNKNOWN_IDENTITY });

  assert.equal(
    canPinWorkspace({ userId: "UBOT", userName: "", teamId: "T1", enterpriseId: "" }),
    true,
  );
  assert.equal(canPinWorkspace({ userId: "UBOT", userName: "", teamId: "", enterpriseId: "E1" }), false);
});

test("identity: a transient auth.test failure is retried, then reported as unknown", async () => {
  const { sleep, delays } = sleeper();
  let calls = 0;
  const identity = await fetchBotIdentity({
    call: async () => {
      calls += 1;
      throw new Error("service unavailable");
    },
    sleep,
  });
  assert.equal(calls, 3);
  assert.deepEqual(identity, { ...UNKNOWN_IDENTITY });
  assert.deepEqual(delays, [500, 1000], "exponential backoff");
});

test("identity: an answer without a team id is retried too", async () => {
  const { sleep } = sleeper();
  let calls = 0;
  const identity = await fetchBotIdentity({
    call: async () => {
      calls += 1;
      return calls === 1 ? { user_id: "UBOT" } : { user_id: "UBOT", team_id: "T1" };
    },
    sleep,
  });
  assert.equal(calls, 2);
  assert.deepEqual(identity, { userId: "UBOT", userName: "", teamId: "T1", enterpriseId: "" });
});

test("identity: a first-time success costs one call and no waiting", async () => {
  const { sleep, delays } = sleeper();
  const identity = await fetchBotIdentity({
    call: async () => ({ user_id: "UBOT", team_id: "T1", enterprise_id: "E1" }),
    sleep,
  });
  assert.deepEqual(identity, {
    userId: "UBOT",
    userName: "",
    teamId: "T1",
    enterpriseId: "E1",
  });
  assert.deepEqual(delays, []);
});
