/**
 * Import this in test files that wait on the bot's own timers. Those timers are
 * unref'd (the Slack socket keeps the real bot running), so on Node 22 an
 * otherwise idle test process would end before they fire.
 */
import { after, before } from "node:test";

let timer: NodeJS.Timeout | undefined;
before(() => {
  timer = setInterval(() => undefined, 1_000);
});
after(() => clearInterval(timer));
