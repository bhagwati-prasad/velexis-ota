import { beforeAll, describe, expect, it } from "vitest";
import { CLI_COMMANDS, runCli } from "./cli";

function buffer(): { write(chunk: string): void; text(): string } {
  const chunks: string[] = [];
  return { write: (chunk) => void chunks.push(chunk), text: () => chunks.join("") };
}

async function run(
  argv: string[],
  env?: Record<string, string>,
): Promise<{ code: number; stdout: string; stderr: string }> {
  const stdout = buffer();
  const stderr = buffer();
  const code = await runCli(argv, { stdout, stderr, env });
  return { code, stdout: stdout.text(), stderr: stderr.text() };
}

describe("runCli", () => {
  // The command modules load on first use with Nest, pg and BullMQ behind them (about 1.5 s here, several times that
  // on a loaded CI runner): loaded once in this hook with its own budget, so the tests measure only the commands.
  beforeAll(async () => {
    await Promise.all([
      import("./dev/dev-seed.command.js"),
      import("./provisioning/report-migrations.command.js"),
      import("./payments/airline-card/scrub-card-copies.command.js"),
      import("./secrets/rewrap.command.js"),
      import("./supply/backfill/supply-id-backfill.command.js"),
    ]);
  }, 60_000);

  it("lists every command on help, with exit code 0", async () => {
    for (const argv of [["help"], ["--help"], ["-h"]]) {
      const { code, stdout, stderr } = await run(argv);

      expect(code).toBe(0);
      expect(stderr).toBe("");
      expect(stdout).toContain("Usage: node dist/cli.js <command> [arguments]");
      for (const command of CLI_COMMANDS) {
        expect(stdout).toContain(`  ${command}`);
      }
    }
    expect(CLI_COMMANDS).toContain("help");
  });

  it("prints the usage on stderr with exit code 1 without a command", async () => {
    const { code, stdout, stderr } = await run([]);

    expect(code).toBe(1);
    expect(stdout).toBe("");
    expect(stderr).toContain("Usage:");
  });

  it("refuses an unknown command with exit code 1", async () => {
    const { code, stdout, stderr } = await run(["tenants:drop-everything"]);

    expect(code).toBe(1);
    expect(stdout).toBe("");
    expect(stderr).toContain('cli: unknown command "tenants:drop-everything"');
    expect(stderr).toContain("Commands:");
  });

  it("lists the deploy report and the development seed (OBE-007)", async () => {
    const { stdout } = await run(["help"]);

    expect(CLI_COMMANDS).toEqual(expect.arrayContaining(["tenants:report-migrations", "dev:seed"]));
    expect(stdout).toContain("tenants:report-migrations  --report <file>");
  });

  it("refuses dev:seed with APP_ENV=production and exit code 1 before reading anything else [OBE-007 AC3]", async () => {
    // Only APP_ENV is given: a command that went on would fail on the missing DSNs, not with the refusal.
    const { code, stdout, stderr } = await run(["dev:seed"], { APP_ENV: "production" });

    expect(code).toBe(1);
    expect(stdout).toBe("");
    expect(stderr).toBe(
      "dev:seed creates development data and refuses APP_ENV=production; nothing was written.\n",
    );
  });

  it("[FIX-W30-OTA AC5] lists tenants:scrub-card-copies and refuses it without one target, before reading any configuration", async () => {
    const { stdout } = await run(["help"]);
    expect(CLI_COMMANDS).toContain("tenants:scrub-card-copies");
    expect(stdout).toContain("tenants:scrub-card-copies  --tenant <key> | --all");

    for (const argv of [
      ["tenants:scrub-card-copies"],
      ["tenants:scrub-card-copies", "--all", "--tenant", "alpha"],
    ]) {
      // No variable is given: a command that went on would fail on the missing configuration, not with the usage.
      const { code, stdout: out, stderr } = await run(argv, {});
      expect(code).toBe(1);
      expect(out).toBe("");
      expect(stderr).toBe(
        "tenants:scrub-card-copies: name one tenant or --all.\n" +
          "Usage: node dist/cli.js tenants:scrub-card-copies (--tenant <key> | --all) [--batch-size <n>]\n",
      );
    }
  });

  it("[OBE-100 AC1] lists secrets:rewrap and refuses invalid arguments with exit code 2, before reading any configuration", async () => {
    const { stdout } = await run(["help"]);
    expect(CLI_COMMANDS).toContain("secrets:rewrap");
    expect(stdout).toContain(
      "secrets:rewrap             [--tenant <key> | --all] [--dry-run] [--batch-size <n>]",
    );

    for (const argv of [
      ["secrets:rewrap", "--all", "--tenant", "alpha"],
      ["secrets:rewrap", "--batch-size", "0"],
      ["secrets:rewrap", "--now"],
    ]) {
      // No variable is given: a command that went on would fail on the missing configuration, not with the usage.
      const { code, stdout: out, stderr } = await run(argv, {});
      expect(code).toBe(2);
      expect(out).toBe("");
      expect(stderr).toMatch(
        /^secrets:rewrap: invalid arguments; nothing was re-wrapped\.\nUsage: node dist\/cli\.js secrets:rewrap \[--tenant <key> \| --all\] \[--dry-run\] \[--batch-size <n>\]\n/,
      );
    }
  });

  it("[OBE-147 AC1] lists supply:backfill-ids and refuses it without one target, before reading any configuration", async () => {
    const { stdout } = await run(["help"]);
    expect(CLI_COMMANDS).toContain("supply:backfill-ids");
    expect(stdout).toContain("supply:backfill-ids        --tenant <key> | --all [--batch-size <n>]");

    for (const argv of [
      ["supply:backfill-ids"],
      ["supply:backfill-ids", "--all", "--tenant", "alpha"],
      ["supply:backfill-ids", "--all", "--batch-size", "0"],
    ]) {
      // No variable is given: a command that went on would fail on the missing configuration, not with the usage.
      const { code, stdout: out, stderr } = await run(argv, {});
      expect(code).toBe(1);
      expect(out).toBe("");
      expect(stderr).toBe(
        "supply:backfill-ids: name one tenant or --all.\n" +
          "Usage: node dist/cli.js supply:backfill-ids (--tenant <key> | --all) [--batch-size <n>]\n",
      );
    }
  });
});
