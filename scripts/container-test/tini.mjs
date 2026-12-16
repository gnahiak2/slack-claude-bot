// Container test helper for the image's tini entrypoint.
//
//   node /test/tini.mjs signal   write ready, wait for SIGTERM, write term and
//                                exit 0 (proves Docker's signal reaches node)
//   node /test/tini.mjs orphan   leave an orphan reparented to PID 1, then count
//                                zombie processes and report PID 1
//
// /out is a host-mounted directory; the test only writes two tiny files.
import { spawn } from "node:child_process";
import { readFileSync, readdirSync, writeFileSync } from "node:fs";

const mode = process.argv[2] ?? "signal";
const out = "/out";
const write = (name, value) => writeFileSync(`${out}/${name}`, String(value));

if (mode === "signal") {
  let done = false;
  const finish = () => {
    if (done) return;
    done = true;
    write("term", "SIGTERM reached node");
    process.exit(0);
  };
  process.on("SIGTERM", finish);
  process.on("SIGINT", finish);
  write("ready", "waiting");
  setInterval(() => undefined, 1000);
} else if (mode === "orphan") {
  // The shell exits immediately, so its background grandchild is reparented to
  // PID 1. tini (or docker-init with --init) must reap it; otherwise it stays a
  // zombie and the count below catches it.
  spawn("sh", ["-c", "( sleep 0.1; exit 0 ) & exit 0"], { stdio: "ignore" });
  setTimeout(() => {
    let zombies = 0;
    for (const entry of readdirSync("/proc")) {
      if (!/^\d+$/.test(entry)) continue;
      try {
        const stat = readFileSync(`/proc/${entry}/stat`, "utf8");
        const close = stat.lastIndexOf(")");
        if (stat.slice(close + 2, close + 3) === "Z") zombies += 1;
      } catch {
        /* the process exited while scanning */
      }
    }
    write("zombies", zombies);
    write("pid1", readFileSync("/proc/1/comm", "utf8").trim());
    process.exit(0);
  }, 1000);
} else {
  console.error(`unknown mode: ${mode}`);
  process.exit(2);
}
