import "./keepAlive.js";
import test from "node:test";
import assert from "node:assert/strict";

import {
  type AccessLookup,
  type TrustedRun,
  checkChannelAccess,
  filterListable,
  runIsDm,
} from "../src/slackAccess.ts";

function lookup(overrides: Partial<AccessLookup> = {}): AccessLookup {
  return {
    facts: async () => ({ kind: "public", botIsMember: true }),
    isMember: async () => true,
    isGuest: async () => false,
    ...overrides,
  };
}

const dmRun: TrustedRun = { userId: "U1", channel: "D1", channelType: "im" };
const channelRun: TrustedRun = { userId: "U1", channel: "C1", channelType: "channel" };

test("access: the run's own conversation is always allowed, with no lookups", async () => {
  const exploding: AccessLookup = {
    facts: async () => {
      throw new Error("should not be called");
    },
    isMember: async () => {
      throw new Error("should not be called");
    },
    isGuest: async () => {
      throw new Error("should not be called");
    },
  };

  assert.deepEqual(await checkChannelAccess(dmRun, { channel: "D1" }, exploding), {
    allowed: true,
    kind: "im",
  });
  assert.deepEqual(await checkChannelAccess(channelRun, { channel: "C1" }, exploding), {
    allowed: true,
    kind: "public",
  });
  // Posting into the current conversation needs no extra membership probe.
  assert.equal(
    (await checkChannelAccess(channelRun, { channel: "C1", requireMembership: true }, exploding))
      .allowed,
    true,
  );
});

test("access: a public channel the bot is not in is denied", async () => {
  const decision = await checkChannelAccess(
    dmRun,
    { channel: "C2" },
    lookup({ facts: async () => ({ kind: "public", botIsMember: false }) }),
  );
  assert.equal(decision.allowed, false);
  assert.match(decision.allowed === false ? decision.reason : "", /not in that conversation/);
});

test("access: a regular member may read a public channel without a member probe", async () => {
  let probes = 0;
  const decision = await checkChannelAccess(
    channelRun,
    { channel: "C2" },
    lookup({
      isMember: async () => {
        probes += 1;
        return true;
      },
      isGuest: async () => false,
    }),
  );

  assert.deepEqual(decision, { allowed: true, kind: "public" });
  assert.equal(probes, 0);
});

test("access: a guest must be a member of the public channel", async () => {
  const member = await checkChannelAccess(
    channelRun,
    { channel: "C2" },
    lookup({ isGuest: async () => true, isMember: async () => true }),
  );
  assert.deepEqual(member, { allowed: true, kind: "public" });

  const outsider = await checkChannelAccess(
    channelRun,
    { channel: "C2" },
    lookup({ isGuest: async () => true, isMember: async () => false }),
  );
  assert.equal(outsider.allowed, false);
  assert.match(outsider.allowed === false ? outsider.reason : "", /not a member/);
});

test("access: posting always requires membership, even in a public channel", async () => {
  const decision = await checkChannelAccess(
    channelRun,
    { channel: "C2", requireMembership: true },
    lookup({ isGuest: async () => false, isMember: async () => false }),
  );
  assert.equal(decision.allowed, false);
});

test("access: a 1:1 DM other than the current one is denied", async () => {
  const decision = await checkChannelAccess(
    dmRun,
    { channel: "D2" },
    lookup({ facts: async () => ({ kind: "im", botIsMember: true }) }),
  );
  assert.equal(decision.allowed, false);
  assert.match(decision.allowed === false ? decision.reason : "", /only read the DM/);
});

test("access: a private channel is only usable from itself or the requester's DM", async () => {
  const privateFacts = async () => ({ kind: "private" as const, botIsMember: true });

  const fromDm = await checkChannelAccess(
    dmRun,
    { channel: "G1" },
    lookup({ facts: privateFacts, isMember: async () => true }),
  );
  assert.deepEqual(fromDm, { allowed: true, kind: "private" });

  // This is the leak the rule exists for: private content pulled into a
  // public channel by a model that was talked into it.
  const fromChannel = await checkChannelAccess(
    channelRun,
    { channel: "G1" },
    lookup({ facts: privateFacts, isMember: async () => true }),
  );
  assert.equal(fromChannel.allowed, false);
  assert.match(
    fromChannel.allowed === false ? fromChannel.reason : "",
    /Private conversations can only be used/,
  );

  const nonMember = await checkChannelAccess(
    dmRun,
    { channel: "G1" },
    lookup({ facts: privateFacts, isMember: async () => false }),
  );
  assert.equal(nonMember.allowed, false);

  const unknownMember = await checkChannelAccess(
    dmRun,
    { channel: "G1" },
    lookup({ facts: privateFacts, isMember: async () => null }),
  );
  assert.equal(unknownMember.allowed, false);

  const botOutside = await checkChannelAccess(
    dmRun,
    { channel: "G1" },
    lookup({ facts: async () => ({ kind: "private", botIsMember: false }) }),
  );
  assert.equal(botOutside.allowed, false);
});

test("access: a group DM follows the private-channel rule", async () => {
  const groupDmFacts = async () => ({ kind: "mpim" as const, botIsMember: true });

  assert.deepEqual(
    await checkChannelAccess(
      dmRun,
      { channel: "G2" },
      lookup({ facts: groupDmFacts, isMember: async () => true }),
    ),
    { allowed: true, kind: "mpim" },
  );

  const fromChannel = await checkChannelAccess(
    channelRun,
    { channel: "G2" },
    lookup({ facts: groupDmFacts, isMember: async () => true }),
  );
  assert.equal(fromChannel.allowed, false);
});

test("access: API errors fail closed", async () => {
  const factsError = await checkChannelAccess(
    channelRun,
    { channel: "C2" },
    lookup({
      facts: async () => {
        throw new Error("slack is down");
      },
    }),
  );
  assert.equal(factsError.allowed, false);

  const guestError = await checkChannelAccess(
    channelRun,
    { channel: "C2" },
    lookup({
      isGuest: async () => {
        throw new Error("nope");
      },
    }),
  );
  assert.equal(guestError.allowed, false);

  const guestUnknown = await checkChannelAccess(
    channelRun,
    { channel: "C2" },
    lookup({ isGuest: async () => null }),
  );
  assert.equal(guestUnknown.allowed, false);

  const memberError = await checkChannelAccess(
    dmRun,
    { channel: "G1" },
    lookup({
      facts: async () => ({ kind: "private", botIsMember: true }),
      isMember: async () => {
        throw new Error("members call failed");
      },
    }),
  );
  assert.equal(memberError.allowed, false);
});

test("access: malformed conversation ids are refused", async () => {
  for (const channel of ["", "C 1", "#general", "<C1>", "C1/D2", "x".repeat(40)]) {
    const decision = await checkChannelAccess(dmRun, { channel }, lookup());
    assert.equal(decision.allowed, false, `expected ${JSON.stringify(channel)} to be refused`);
  }
});

test("access: runIsDm trusts channel_type and the D prefix", () => {
  assert.equal(runIsDm({ userId: "U1", channel: "C1", channelType: "im" }), true);
  assert.equal(runIsDm({ userId: "U1", channel: "D1", channelType: "channel" }), true);
  assert.equal(runIsDm({ userId: "U1", channel: "C1", channelType: "channel" }), false);
  assert.equal(runIsDm({ userId: "U1", channel: "G1", channelType: "group" }), false);
});

// ---------------------------------------------------------------------------
// list_channels
// ---------------------------------------------------------------------------

const listing = [
  { id: "C1", kind: "public" as const },
  { id: "C2", kind: "public" as const },
  { id: "G1", kind: "private" as const },
  { id: "G2", kind: "mpim" as const },
  { id: "D1", kind: "im" as const },
  { id: "D2", kind: "im" as const },
];

test("list: other people's DMs are never named, the current one is", async () => {
  const result = await filterListable(dmRun, listing, lookup());
  assert.deepEqual(
    result.items.map((item) => item.id),
    // G1/G2 are private and the requester is a member; D2 is somebody else's DM.
    ["C1", "C2", "G1", "G2", "D1"],
  );
});

test("list: private conversations are hidden when the run is not in a DM", async () => {
  const result = await filterListable(
    channelRun,
    listing,
    lookup({ isMember: async () => true }),
  );
  assert.deepEqual(
    result.items.map((item) => item.id),
    ["C1", "C2"],
  );
});

test("list: private conversations the requester is not in are hidden", async () => {
  const result = await filterListable(
    dmRun,
    listing,
    lookup({
      isMember: async (channel) => channel === "G1",
    }),
  );
  assert.deepEqual(
    result.items.map((item) => item.id),
    ["C1", "C2", "G1", "D1"],
  );
});

test("list: a guest sees only public channels they are in", async () => {
  const result = await filterListable(
    dmRun,
    listing,
    lookup({
      isGuest: async () => true,
      isMember: async (channel) => channel === "C2",
    }),
  );
  assert.deepEqual(
    result.items.map((item) => item.id),
    // The current DM is always there; private channels are not.
    ["C2", "D1"],
  );
});

test("list: an unknown account kind hides public channels (fail closed)", async () => {
  const result = await filterListable(
    dmRun,
    listing,
    lookup({ isGuest: async () => null }),
  );
  assert.deepEqual(
    result.items.map((item) => item.id),
    ["G1", "G2", "D1"],
  );
});

test("list: the probe budget is reported as an incomplete list", async () => {
  const many = [
    { id: "C1", kind: "private" as const },
    { id: "C2", kind: "private" as const },
    { id: "C3", kind: "private" as const },
  ];
  const result = await filterListable(dmRun, many, lookup(), { maxProbes: 1 });

  assert.deepEqual(
    result.items.map((item) => item.id),
    ["C1"],
  );
  assert.equal(result.complete, false);
});

test("list: malformed ids from the lister are dropped", async () => {
  const result = await filterListable(
    dmRun,
    [{ id: "#general", kind: "public" }],
    lookup(),
  );
  assert.deepEqual(result.items, []);
});
