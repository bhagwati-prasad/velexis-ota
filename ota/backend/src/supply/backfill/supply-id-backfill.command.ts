// `supply:backfill-ids (--tenant <key> | --all) [--batch-size <n>]` of dist/cli.js (OBE-147, its steps 2 and 3;
// conventions §9: a backfill of tenant data is a batched job per tenant): the job of supply-id-backfill.ts, which gives
// the rows written before OBE-147 their supply id and copies `amadeus_order_id` into `supplier_order_ref` of the old
// Amadeus bookings. Run on the VM as the OTA zone, after the deploy of the release that has it, in every environment,
// and again until its report lists no unmapped row, before OBE-215's contract step:
//
//   sudo velexis-run ota node dist/cli.js supply:backfill-ids --all
//   sudo velexis-run ota node dist/cli.js supply:backfill-ids --tenant <key>
//
// It reads `APP_ENV`, `LOG_LEVEL` and `DATABASE_URL` only (ota-backend.env: the velexis_ota_app role, which reads the
// granted platform columns and writes tenant data through `tenantTx`; it never writes a platform table). `--tenant`
// names one OTA by its key (any status whose schema exists); `--all` takes every `active` and `suspended` OTA, as
// tenants:scrub-card-copies does, one after the other, and goes on past a tenant that fails. Running it again is
// harmless: it writes only rows still without a value.
//
// Report (stdout): per tenant schema, one line with the counts of each table (rows read without a supply id, set,
// left unmapped) and of `supplier_order_ref` (copied, and bookings still left with `amadeus_order_id` but without
// it), then one line per row left unmapped (tenant, table, row id, reason), then a summary line. Never a traveller's
// data, an order id, a supply id or a DSN. Exit codes (cli.ts): 0 when every schema ran (an unmapped row does not
// change it: the report lists it), 1 on invalid arguments or configuration, an unknown tenant, or a schema whose run
// failed (stderr names it and the error's class and code; run the command again for it).
//
// Proposed (lead), made after the owner's go for wave 77 and named in the wave's report, where the owner may change it:
// the command's name (the block's note leaves it to the task; shorter than its example `supply:backfill-supply-ids`, so
// that the column of `help` keeps its width), this file's names, the report's lines, the log events
// `supply_ids.backfilled` and `supply_ids.backfill_failed`, and exit code 0 with unmapped rows. 2026-12-01: accepted
// with the owner's go for wave 78.
import { ConfigError, defineConfig, loadDevEnvFiles, type EnvSource } from "@velexis/config";
import { createPlatformDb, createPool, createTenantDb, isTenantSchema } from "@velexis/db";
import { createLogger, type Logger } from "@velexis/logger";
import type { CliStreams } from "../../cli";
import { APP_DIR, workerConfigSchema } from "../../config";
import { PlatformReadRepository } from "../../tenancy/platform-read.repository";
import type { PlatformTenant, TenantStatus } from "../../tenancy/platform-read.types";
import {
  BACKFILL_TABLES,
  SUPPLY_ID_BATCH_SIZE,
  backfillSupplyIds,
  type BackfillOutcome,
} from "./supply-id-backfill";
import { SupplyIdSources, platformReadsOf } from "./supply-id-sources";

/** The command word. */
export const SUPPLY_ID_BACKFILL_COMMAND = "supply:backfill-ids";

/** The usage line of the command. */
export const SUPPLY_ID_BACKFILL_USAGE = `Usage: node dist/cli.js ${SUPPLY_ID_BACKFILL_COMMAND} (--tenant <key> | --all) [--batch-size <n>]`;

/** The process name of the command's log lines and of its PostgreSQL `application_name`. */
export const SUPPLY_ID_BACKFILL_APP = "ota-cli-backfill-supply-ids";

/** The tenants `--all` takes. */
export const SUPPLY_ID_BACKFILL_STATUSES: readonly TenantStatus[] = Object.freeze(["active", "suspended"]);

/** The variables the command reads: those of ota-backend.env (DATABASE_URL is velexis_ota_app). */
export const SUPPLY_ID_BACKFILL_CONFIG_SCHEMA = {
  APP_ENV: workerConfigSchema.APP_ENV,
  LOG_LEVEL: workerConfigSchema.LOG_LEVEL,
  DATABASE_URL: workerConfigSchema.DATABASE_URL,
} as const;

/** The arguments of a run: one tenant or all of them, and the batch size. */
export interface SupplyIdBackfillArguments {
  readonly target: { readonly kind: "tenant"; readonly key: string } | { readonly kind: "all" };
  readonly batchSize: number;
}

/**
 * The arguments (`--tenant <key>` or `--tenant=<key>`, `--all`, `--batch-size <n>` of 1 to 99999), or `undefined`
 * when they are not exactly one target and at most one batch size.
 */
export function supplyIdBackfillArgumentsOf(args: readonly string[]): SupplyIdBackfillArguments | undefined {
  let key: string | undefined;
  let all = false;
  let batchSize: number | undefined;
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index] ?? "";
    const [name, inline] = arg.startsWith("--") && arg.includes("=") ? arg.split("=", 2) : [arg, undefined];
    const value = (): string | undefined => {
      if (inline !== undefined) {
        return inline;
      }
      index += 1;
      return args[index];
    };
    if (name === "--all" && inline === undefined && !all) {
      all = true;
    } else if (name === "--tenant" && key === undefined) {
      key = value();
      // A tenant key as `platform.tenants.key` holds it: `tenant_<key>` is a tenant schema name.
      if (key === undefined || !isTenantSchema(`tenant_${key}`)) {
        return undefined;
      }
    } else if (name === "--batch-size" && batchSize === undefined) {
      const raw = value();
      if (raw === undefined || !/^[1-9][0-9]{0,4}$/.test(raw)) {
        return undefined;
      }
      batchSize = Number(raw);
    } else {
      return undefined;
    }
  }
  if (all === (key !== undefined)) {
    return undefined;
  }
  return {
    target: key === undefined ? { kind: "all" } : { kind: "tenant", key },
    batchSize: batchSize ?? SUPPLY_ID_BATCH_SIZE,
  };
}

/** The report's lines of one tenant schema (see the file header). */
export function reportLinesOf(tenantKey: string, schema: string, outcome: BackfillOutcome): string[] {
  const tables = BACKFILL_TABLES.map((table) => {
    const counts = outcome.tables[table];
    return `${table} ${counts.set} set of ${counts.read} read without one (${counts.unmapped} unmapped)`;
  });
  return [
    `${SUPPLY_ID_BACKFILL_COMMAND}: ${schema}: ${tables.join("; ")}; supplier_order_ref ${outcome.orderRefs.copied} ` +
      `copied (${outcome.orderRefs.left} left with amadeus_order_id and without it).`,
    ...outcome.unmapped.map(
      (row) =>
        `${SUPPLY_ID_BACKFILL_COMMAND}: unmapped: tenant ${tenantKey}, ${row.table}, ${row.id}, ${row.reason}.`,
    ),
  ];
}

/** The command's configuration: `env` (tests), else the process environment and, in development, `.env.local`. */
function loadBackfillConfig(env: EnvSource | undefined) {
  if (env !== undefined) {
    return defineConfig(SUPPLY_ID_BACKFILL_CONFIG_SCHEMA, env);
  }
  loadDevEnvFiles({ appDir: APP_DIR });
  return defineConfig(SUPPLY_ID_BACKFILL_CONFIG_SCHEMA);
}

function cliLogger(config: { APP_ENV: string; LOG_LEVEL: string }, io: CliStreams): Logger {
  const level = config.LOG_LEVEL === "debug" ? "debug" : config.LOG_LEVEL === "error" ? "error" : "warn";
  return createLogger({
    app: SUPPLY_ID_BACKFILL_APP,
    env: config.APP_ENV,
    level,
    destination: { write: (line: string) => void io.stderr.write(line) },
  });
}

/**
 * A short reason for a failure, for stderr: the error's class name and its SQLSTATE or errno code, never its message
 * (PostgreSQL's can quote values).
 */
function failureReason(error: unknown): string {
  const name =
    error instanceof Error && /^[A-Za-z][A-Za-z0-9_]{0,63}$/.test(error.name) ? error.name : "Error";
  const code: unknown =
    typeof error === "object" && error !== null ? (error as { code?: unknown }).code : undefined;
  return typeof code === "string" && /^[A-Z0-9][A-Z0-9_]{1,31}$/.test(code) ? `${name} ${code}` : name;
}

/** What `runSupplyIdBackfill` gets from cli.ts. */
export interface SupplyIdBackfillIo extends CliStreams {
  /** The configuration variables instead of the process environment and `.env.local` files (tests). */
  readonly env?: EnvSource | undefined;
}

/** `supply:backfill-ids` (see the file header). */
export async function runSupplyIdBackfill(args: readonly string[], io: SupplyIdBackfillIo): Promise<number> {
  const parsed = supplyIdBackfillArgumentsOf(args);
  if (parsed === undefined) {
    io.stderr.write(
      `${SUPPLY_ID_BACKFILL_COMMAND}: name one tenant or --all.\n${SUPPLY_ID_BACKFILL_USAGE}\n`,
    );
    return 1;
  }
  let config: ReturnType<typeof loadBackfillConfig>;
  try {
    config = loadBackfillConfig(io.env);
  } catch (error) {
    if (error instanceof ConfigError) {
      io.stderr.write(`${SUPPLY_ID_BACKFILL_COMMAND}: the configuration is invalid:\n${error.message}\n`);
      return 1;
    }
    throw error;
  }
  const logger = cliLogger(config, io);
  const pool = createPool(config.DATABASE_URL, { applicationName: SUPPLY_ID_BACKFILL_APP, logger, max: 2 });
  const platformDb = createPlatformDb(pool);
  const platform = new PlatformReadRepository(platformDb);
  const reads = platformReadsOf(platform, platformDb);
  const tenants = createTenantDb(pool, { appEnv: config.APP_ENV });
  try {
    let targets: PlatformTenant[];
    try {
      if (parsed.target.kind === "tenant") {
        const tenant = await platform.tenantByKey(parsed.target.key);
        if (tenant === null) {
          io.stderr.write(
            `${SUPPLY_ID_BACKFILL_COMMAND}: no tenant has the key ${parsed.target.key}; nothing was written.\n`,
          );
          return 1;
        }
        targets = [tenant];
      } else {
        targets = [];
        for (const id of await platform.tenantIdsByStatus(SUPPLY_ID_BACKFILL_STATUSES)) {
          const tenant = await platform.tenantById(id);
          if (tenant !== null) {
            targets.push(tenant);
          }
        }
      }
    } catch (error) {
      io.stderr.write(
        `${SUPPLY_ID_BACKFILL_COMMAND}: the tenants could not be read (${failureReason(error)}); nothing was written.\n`,
      );
      return 1;
    }
    let failed = 0;
    let unmapped = 0;
    for (const tenant of targets) {
      const schema = tenant.schemaName;
      try {
        const sources = new SupplyIdSources(reads, tenant.id);
        const outcome = await backfillSupplyIds(tenants, schema, sources.candidatesOf, {
          batchSize: parsed.batchSize,
        });
        unmapped += outcome.unmapped.length;
        logger.info(
          { schema, tables: outcome.tables, unmapped: outcome.unmapped.length, orderRefs: outcome.orderRefs },
          "supply_ids.backfilled",
        );
        io.stdout.write(`${reportLinesOf(tenant.key, schema, outcome).join("\n")}\n`);
      } catch (error) {
        failed += 1;
        logger.error({ schema, err: failureReason(error) }, "supply_ids.backfill_failed");
        io.stderr.write(
          `${SUPPLY_ID_BACKFILL_COMMAND}: ${schema}: the run failed (${failureReason(error)}); run the command ` +
            "again for it: repeating it is harmless.\n",
        );
      }
    }
    io.stdout.write(
      `${SUPPLY_ID_BACKFILL_COMMAND}: ${targets.length - failed} of ${targets.length} tenant schema(s) done; ` +
        `${unmapped} row(s) left unmapped.\n`,
    );
    return failed === 0 ? 0 : 1;
  } finally {
    await pool.end().catch(() => undefined);
  }
}
