/**
 * Capability handling for `setpriv` calls that start an agent process.
 *
 * Dropping the capability bounding set (`setpriv --bounding-set=-all`) needs
 * CAP_SETPCAP in the calling process. Orchard's pod security context does not
 * grant CAP_SETPCAP, and setpriv fails rather than ignoring the flag, so the
 * flag is included only when the current process has CAP_SETPCAP in CapEff
 * (capability bit 8). Everything else (uid/gid switch, cleared groups,
 * --inh-caps=-all, --no-new-privs) is always kept.
 *
 * If /proc/self/status cannot be read or parsed, fail closed: keep the flag.
 */

import { readFileSync } from "node:fs";

export const PROC_SELF_STATUS = "/proc/self/status";
/** CAP_SETPCAP is capability bit 8 (0x100). */
export const CAP_SETPCAP_BIT = 8;

/**
 * Parse `/proc/self/status` text and report whether `CapEff` has `bit` set.
 * Returns null when the value is missing or cannot be parsed.
 */
export function statusHasCapability(status: string, bit: number): boolean | null {
  const match = /^CapEff:\s*([0-9a-fA-F]+)\s*$/m.exec(status);
  const digits = match?.[1];
  if (!digits) return null;
  try {
    return (BigInt(`0x${digits}`) & (1n << BigInt(bit))) !== 0n;
  } catch {
    return null;
  }
}

/**
 * True when this process may drop the capability bounding set. Unreadable or
 * unparseable status returns true (fail closed: keep `--bounding-set=-all`).
 */
export function currentProcessHasSetpcap(): boolean {
  try {
    const status = readFileSync(PROC_SELF_STATUS, "utf8");
    return statusHasCapability(status, CAP_SETPCAP_BIT) ?? true;
  } catch {
    return true;
  }
}

/**
 * The capability part of a setpriv invocation shared by the launcher's
 * TypeScript call sites. `--inh-caps=-all` is always present; the bounding-set
 * drop is added only when CAP_SETPCAP is available (or assumed on failure).
 */
export function setprivCapabilityArgs(canDropBoundingSet?: boolean): string[] {
  const dropBounding = canDropBoundingSet ?? currentProcessHasSetpcap();
  return dropBounding
    ? ["--inh-caps=-all", "--bounding-set=-all"]
    : ["--inh-caps=-all"];
}
