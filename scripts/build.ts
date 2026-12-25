/**
 * Build the bot into one executable: `bun scripts/build.ts [target] [outfile]`.
 *
 * The bundle is compiled to bytecode ahead of time and embedded with the Bun
 * runtime. A compiled program would by default still read `.env` and
 * `bunfig.toml` from its working directory at run time; both are turned off,
 * because the file helpers start in places a user can write to.
 */

const [target = `bun-linux-${process.arch}`, outfile = "dist/slack-claude-bot"] =
  process.argv.slice(2);

const build = Bun.spawnSync(
  [
    process.execPath,
    "build",
    "--compile",
    "--bytecode",
    "--format=esm",
    "--minify",
    "--no-compile-autoload-dotenv",
    "--no-compile-autoload-bunfig",
    `--target=${target}`,
    `--outfile=${outfile}`,
    "src/main.ts",
  ],
  { stdout: "inherit", stderr: "inherit" },
);
process.exit(build.exitCode);
