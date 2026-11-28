// cli.js: the PKFare tools as a process. Today that is the recorder of fixtures from PKFare's sandbox (X-056,
// src/record.ts); X-058 adds the fake server.
//
//   pnpm pkfare:record <operation> --request <file.json> [--scenario <name>]
//                                             (root; = pnpm --filter @velexis/pkfare-stub run record ...)
//   node dist/cli.js record <operation> ...
//
// It loads the development env files first (root and package `.env.local`, both git-ignored), so the sandbox
// credentials can live there instead of the shell. Exit codes: 0 written, 1 refused or failed, 2 usage (an unknown
// command, or a command line the recorder cannot use).
import { resolve } from "node:path";
import { loadDevEnvFiles } from "@velexis/config";
import { RECORD_COMMAND, runRecordCli } from "./record";

/** tools/pkfare-stub (this file is `src/cli.ts` or `dist/cli.js`). */
const PACKAGE_DIR = resolve(__dirname, "..");

function main(): void {
  loadDevEnvFiles({ appDir: PACKAGE_DIR });
  const [command, ...args] = process.argv.slice(2);
  if (command !== RECORD_COMMAND) {
    // The command is not echoed: whatever was typed there must not reach the terminal log.
    process.stderr.write(
      `pkfare-stub: unknown command; the one command is ${RECORD_COMMAND} (pnpm pkfare:record)\n`,
    );
    process.exitCode = 2;
    return;
  }
  runRecordCli(args).then(
    (code) => {
      process.exitCode = code;
    },
    (error: unknown) => {
      process.stderr.write(`pkfare-stub record: ${error instanceof Error ? error.name : typeof error}\n`);
      process.exitCode = 1;
    },
  );
}

if (require.main === module) {
  main();
}
