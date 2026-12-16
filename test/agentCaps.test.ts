import "./keepAlive.js";
import test from "node:test";
import assert from "node:assert/strict";

import {
  CAP_SETPCAP_BIT,
  currentProcessHasSetpcap,
  setprivCapabilityArgs,
  statusHasCapability,
} from "../src/agentCaps.ts";
import { agentSetprivArgs } from "../src/privileges.ts";

const STATUS = (capEff: string): string =>
  [
    "Name:\tnode",
    `CapInh:\t0000000000000000`,
    `CapPrm:\t${capEff}`,
    `CapEff:\t${capEff}`,
    `CapBnd:\t000001ffffffffff`,
    "CapAmb:\t0000000000000000",
    "NoNewPrivs:\t0",
  ].join("\n");

test("caps: CAP_SETPCAP (bit 8) is read from CapEff", () => {
  assert.equal(CAP_SETPCAP_BIT, 8);
  assert.equal(statusHasCapability(STATUS("0000000000000100"), 8), true);
  assert.equal(statusHasCapability(STATUS("000001ffffffffff"), 8), true);
  assert.equal(statusHasCapability(STATUS("00000000000000ff"), 8), false);
  assert.equal(statusHasCapability(STATUS("0000000000000000"), 8), false);
  // Case and spacing do not matter; a newline cannot smuggle in a value.
  assert.equal(statusHasCapability("CapEff:\t0000000000000100\r\n", 8), true);
});

test("caps: an unreadable or unparseable status is fail closed", () => {
  assert.equal(statusHasCapability("", 8), null);
  assert.equal(statusHasCapability("Name:\tnode\n", 8), null);
  assert.equal(statusHasCapability("CapEff:\tnot-hex\n", 8), null);
  assert.equal(statusHasCapability("CapEff:\n", 8), null);
  // currentProcessHasSetpcap() keeps --bounding-set=-all on such input.
  assert.equal(typeof currentProcessHasSetpcap(), "boolean");
});

test("caps: the bounding-set flag is included only with CAP_SETPCAP", () => {
  assert.deepEqual(setprivCapabilityArgs(true), [
    "--inh-caps=-all",
    "--bounding-set=-all",
  ]);
  assert.deepEqual(setprivCapabilityArgs(false), ["--inh-caps=-all"]);
});

test("caps: agentSetprivArgs always keeps uid, gid, groups, inheritable and no-new-privs", () => {
  for (const canDrop of [true, false]) {
    const flags = agentSetprivArgs(20001, canDrop);
    assert.deepEqual(flags.slice(0, 3), [
      "--reuid=20001",
      "--regid=20001",
      "--clear-groups",
    ]);
    assert.ok(flags.includes("--inh-caps=-all"));
    assert.ok(flags.includes("--no-new-privs"));
    assert.equal(flags.at(-1), "--");
    assert.equal(flags.includes("--bounding-set=-all"), canDrop);
  }
});
