import { defineConfig } from "vitest/config";

// `pnpm test` (`vitest run`): the recorder's tests in test/. They send to a server of their own on 127.0.0.1 with
// made-up ids, keys and secrets and need nothing else: no credentials, no database, no network beyond the loopback.
export default defineConfig({
  test: {
    name: "@velexis/pkfare-stub",
    include: ["test/**/*.test.ts"],
    environment: "node",
  },
});
