import { ConfigError } from "./config.js";
import { jsonLogger } from "./logger.js";
import { moveKeyMain } from "./move-key/main.js";
import { MoveKeyError } from "./move-key/run.js";

// The `node dist/move-key.js` entry point: the key move of ADR 0013's break-in runbook (task
// 0099). The plan and the progress go to stdout, every failure to stderr, with exit code 1.
moveKeyMain(process.argv.slice(2)).catch((error: unknown) => {
  if (error instanceof MoveKeyError) {
    process.stderr.write(`${error.message}\n`);
  } else {
    // A ConfigError names each bad setting and never echoes a value.
    const fields = error instanceof ConfigError ? { problems: error.problems } : { error };
    jsonLogger("error", (line) => process.stderr.write(line)).error("move_key_failed", fields);
  }
  process.exitCode = 1;
});
