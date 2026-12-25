// Import one of the bot's own modules inside a test container. The `test` image
// has the TypeScript sources; images from before the Bun port have dist/.
import { existsSync } from "node:fs";

export function load(name) {
  return import(existsSync("/app/src/main.ts") ? `/app/src/${name}.ts` : `/app/dist/${name}.js`);
}
