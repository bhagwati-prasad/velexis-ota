// The files of an earlier version of the platform migrations, for the upgrade tests of test/integration/migrations
// (conventions §9: a migration applies from scratch and as an upgrade of a database at the previous version). Each
// numbered file is copied as it is; R__ota_read_access.sql is copied without the grants of the tables that a later
// numbered file creates, as that version held it: the runner applies the repeatable file after the numbered ones, so
// today's file would name a table the earlier version does not have. Today that is PBE-088's grant on Velexis's supply
// rules, whose tables 0010 creates (data-model.md §4.15). The upgrade to the real folder applies the repeatable file
// again, since its SHA-256 changed, with the numbered files it has not applied yet.
import { copyFile, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

export const OTA_READ_ACCESS_FILE = "R__ota_read_access.sql";

/** The statements of R__ota_read_access.sql whose tables a numbered file creates, by that file. */
const GRANTS_OF_LATER_TABLES: ReadonlyArray<{ readonly createdBy: string; readonly statement: string }> = [
  {
    createdBy: "0010_add_supply_rules.sql",
    statement:
      "\nGRANT SELECT ON platform.supply_rules, platform.supply_rule_sources, platform.supply_rule_tenants\n" +
      "  TO velexis_ota_app;\n",
  },
];

/** The repeatable grants' event when an upgrade applies the file again (its SHA-256 changed). */
export const REPEATABLE_GRANTS_APPLIED = {
  id: "R__ota_read_access",
  phase: "repeatable",
  status: "applied",
  transaction: true,
} as const;

/**
 * Copies `files` from `fromDir` into `toDir` as the version that holds exactly these numbered files: the repeatable
 * grants lose each statement whose tables a numbered file outside `files` creates.
 */
export async function copyPreviousMigrations(
  fromDir: string,
  files: readonly string[],
  toDir: string,
): Promise<void> {
  for (const file of files) {
    if (file !== OTA_READ_ACCESS_FILE) {
      await copyFile(join(fromDir, file), join(toDir, file));
      continue;
    }
    let text = await readFile(join(fromDir, file), "utf8");
    for (const { createdBy, statement } of GRANTS_OF_LATER_TABLES) {
      if (files.includes(createdBy)) {
        continue;
      }
      if (!text.includes(statement)) {
        throw new Error(`${OTA_READ_ACCESS_FILE} no longer holds the grant of the tables of ${createdBy}`);
      }
      text = text.replace(statement, "");
    }
    await writeFile(join(toDir, file), text);
  }
}
