// Shared setpriv flags for the container tests.
//
// `--bounding-set=-all` needs CAP_SETPCAP (bit 8 of CapEff). The Coolify/compose
// capability set grants it; the Orchard pod security context does not, and
// setpriv fails instead of ignoring the flag. Read the current process's status
// and include the flag only when it is actually available. If the status file
// cannot be read or parsed, keep the flag (fail closed), matching
// docker/claude-as-agent and src/agentCaps.ts.
import { readFileSync } from "node:fs";

export function canDropBoundingSet() {
  try {
    const match = /^CapEff:\s*([0-9a-fA-F]+)\s*$/m.exec(
      readFileSync("/proc/self/status", "utf8"),
    );
    if (!match?.[1]) return true;
    return (BigInt(`0x${match[1]}`) & 0x100n) !== 0n;
  } catch {
    return true;
  }
}

export function setprivFlags(uid) {
  return [
    `--reuid=${uid}`,
    `--regid=${uid}`,
    "--clear-groups",
    "--inh-caps=-all",
    ...(canDropBoundingSet() ? ["--bounding-set=-all"] : []),
    "--no-new-privs",
    "--",
  ];
}
