/**
 * Entry point: `slack-claude-bot [command]`.
 *
 * Each branch imports only what it needs. The helpers run as a Slack user's own
 * uid, so the bot (its secrets, stores and Slack client) must never load there.
 */

import { HELPERS } from "./selfExec.js";

const [command, ...args] = process.argv.slice(2);

switch (command) {
  case undefined:
    await import("./index.js");
    break;
  case "rotate-keys":
    await (await import("./rotateKeys.js")).runRotateKeys();
    break;
  case HELPERS.agentFs:
    await (await import("./agentFsCli.js")).runAgentFs(args);
    break;
  case HELPERS.readFile:
    (await import("./readerCli.js")).runFileReader(args);
    break;
  case HELPERS.listSkills:
    (await import("./readerCli.js")).runSkillsReader(args);
    break;
  default:
    process.stderr.write("usage: slack-claude-bot [rotate-keys]\n");
    process.exitCode = 2;
}
