import "./keepAlive.js";
import test from "node:test";
import assert from "node:assert/strict";

import { ActivityTracker, activityBlocks } from "../src/activity.ts";
import { homeView, maskCredential, type HomeState } from "../src/home.ts";
import { buildModelPolicy } from "../src/models.ts";

/**
 * Structural checks for the Block Kit payloads we send. Slack enforces these at
 * runtime, and a rejected payload is a dropped view or a message Slack silently
 * truncates, so they are pinned here instead of being discovered in production.
 *
 * Limits (docs.slack.dev/reference/block-kit):
 *   - a message view: at most 50 blocks; a Home view: at most 100 blocks
 *   - section text: 3000 characters
 *   - context block: at most 10 elements, each up to 3000 characters
 *   - header text: 150 characters
 *   - button text: 75 characters; actions blocks: at most 25 elements
 */

interface BlockLike {
  type?: string;
  text?: { text?: string };
  elements?: Array<Record<string, unknown>>;
  block_id?: string;
}

function assertCommonLimits(blocks: unknown[], maxBlocks: number): void {
  const typed = blocks as BlockLike[];
  assert.ok(typed.length <= maxBlocks, `${typed.length} blocks (max ${maxBlocks})`);

  for (const block of typed) {
    if (block.type === "header") {
      assert.ok((block.text?.text ?? "").length <= 150, "header text is too long");
    }
    if (block.type === "section") {
      assert.ok((block.text?.text ?? "").length <= 3000, "section text is too long");
    }
    if (block.type === "context") {
      const elements = block.elements ?? [];
      assert.ok(elements.length <= 10, `${elements.length} context elements (max 10)`);
      for (const element of elements) {
        const text = (element.text as string | undefined) ?? "";
        assert.ok(text.length <= 3000, "context text is too long");
      }
    }
    if (block.type === "actions") {
      const elements = block.elements ?? [];
      assert.ok(elements.length <= 25, `${elements.length} action elements (max 25)`);
      for (const element of elements) {
        const label = (element.text as { text?: string } | undefined)?.text ?? "";
        assert.ok(label.length <= 75, `button text ${JSON.stringify(label)} is too long`);
        if (element.type === "static_select") {
          const options = (element.options ?? []) as unknown[];
          assert.ok(options.length > 0 && options.length <= 100, "select option count");
          const initial = element.initial_option as { value?: string } | undefined;
          if (initial) {
            const values = options.map((option) => (option as { value?: string }).value);
            assert.ok(values.includes(initial.value), "initial_option is not in options");
          }
        }
      }
    }
  }
}

function homeState(credential: HomeState["credential"]): HomeState {
  const policy = buildModelPolicy({});
  return {
    userId: "U1",
    credential,
    model: { current: policy.defaultModel, usingDefault: true, policy },
    sessions: 2,
    allowed: new Set(["oauth", "api"]),
  };
}

test("blocks: the Home view is within Slack's structural limits", () => {
  const states: HomeState["credential"][] = [
    { state: "not_connected" },
    {
      state: "connected",
      kind: "oauth_token",
      masked: maskCredential("sk-ant-oat01-aaaaaaaaaaaaaaaaaaaaaaaa"),
      savedAt: "2026-12-13T10:04:00.000Z",
    },
    {
      state: "connected",
      kind: "api_key",
      masked: maskCredential("sk-ant-api03-bbbbbbbbbbbbbbbbbbbbbbbb"),
    },
    { state: "unavailable" },
    {
      state: "disallowed",
      kind: "oauth_token",
      masked: maskCredential("sk-ant-oat01-cccccccccccccccccccccccc"),
    },
  ];

  for (const credential of states) {
    assertCommonLimits(homeView(homeState(credential)), 100);
  }
});

test("blocks: a running and a finished activity message are within limits", () => {
  const tracker = new ActivityTracker({ workspaceDir: "/w/U1" });
  tracker.apply({
    type: "text_delta",
    text: "Look at the failing test and fix it.",
  });
  tracker.apply({
    type: "tool_start",
    id: "t1",
    name: "Bash",
    input: { command: "npm test" },
  });
  tracker.apply({ type: "tool_end", id: "t1", ok: false });

  assertCommonLimits(
    activityBlocks({ tracker, outcome: "running", stopValue: "run-1" }),
    50,
  );

  tracker.finishAll("failed");
  const done = activityBlocks({ tracker, outcome: "failed" });
  assertCommonLimits(done, 50);
  assert.equal(done.length, 1, "a finished plan has no action buttons");
});
