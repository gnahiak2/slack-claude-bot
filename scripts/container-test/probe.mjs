// Runs as an agent uid. Reports what the kernel lets this uid see.
// usage: probe.mjs stat|read|list|write <path>
import { createHash } from "node:crypto";
import { lstatSync, readFileSync, readdirSync, writeFileSync } from "node:fs";

const [cmd, p] = process.argv.slice(2);
try {
  if (cmd === "stat") {
    const s = lstatSync(p);
    console.log(JSON.stringify({ ok: true, uid: s.uid, gid: s.gid, mode: s.mode & 0o7777, dir: s.isDirectory(), size: s.size }));
  } else if (cmd === "read") {
    const b = readFileSync(p);
    console.log(JSON.stringify({ ok: true, sha: createHash("sha256").update(b).digest("hex"), text: b.toString("utf8").slice(0, 80) }));
  } else if (cmd === "list") {
    console.log(JSON.stringify({ ok: true, entries: readdirSync(p) }));
  } else if (cmd === "write") {
    writeFileSync(p, "x", { flag: "wx" });
    console.log(JSON.stringify({ ok: true }));
  }
} catch (err) {
  console.log(JSON.stringify({ ok: false, code: err.code }));
}
