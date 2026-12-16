import { defineConfig } from "vitest/config";

// `pnpm test` (`vitest run`): every test of the package in test/: the recorder's, the fixture set's and the fake's.
// A test that needs a server starts its own on 127.0.0.1, and every id, key and secret is made up, so the tests need
// no credentials, no database and no outside network: nothing they send leaves the machine. The loopback check of
// fake.test.ts also tries the fake's port on the machine's other addresses and fails if one of them connects.
export default defineConfig({
  test: {
    name: "@velexis/pkfare-stub",
    include: ["test/**/*.test.ts"],
    environment: "node",
  },
});
