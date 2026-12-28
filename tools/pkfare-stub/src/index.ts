// @velexis/pkfare-stub: the PKFare tools for development and tests (plan §4.15; ADR-0015, ADR-0022). A devDependency
// only (ADR-0022 item 2; `tools/ci/check-package-json.mjs`): no app imports it. Tests start the fake in-process with
// `createPkfareFake` (X-058), whose order side (X-064, src/orders.ts) is reached through the fake's own methods;
// `pnpm stub:pkfare` runs src/cli.ts on 127.0.0.1:4950. The recorder of fixtures from PKFare's sandbox (X-056) is the
// CLI's `record` command and is not exported here.
export {
  createPkfareFake,
  FAKE_ERRORS,
  FAKE_HOST,
  FAKE_JSON,
  MAX_BODY_BYTES,
  MAX_RECORDED_REQUESTS,
  TIMEOUT_HOLD_MS,
  type FakeErrorBody,
  type FakeErrorCode,
  type FakeOutcome,
  type FakeRequest,
  type FakeScript,
  type FakeScriptKind,
  type PkfareFake,
  type PkfareFakeOptions,
  type ScriptOptions,
} from "./fake";
export { ManualClock, SYSTEM_CLOCK, type FakeClock } from "./clock";
export {
  FixtureSetError,
  isOrderOperation,
  isServedOperation,
  loadFixtureSet,
  MANIFEST_FILE,
  ORDER_OPERATIONS,
  RECORDED_PATH,
  SERVED_OPERATIONS,
  type FixtureRoute,
  type FixtureSet,
  type MissingEntry,
  type OrderOperation,
  type RecordedFixture,
  type ServedOperation,
} from "./fixture-set";
export {
  DEFAULT_ORDER_HOLD_MS,
  ORDER_WRITE_OPERATIONS,
  pkfareTime,
  UNRECORDED_ORDER_STATES,
  type FakeOrder,
  type FakeOrderCounts,
  type OrderOperationCounts,
  type OrderScript,
  type OrderScriptKind,
  type OrderScriptOptions,
  type OrderStatusChange,
  type PerOrderOperation,
  type UnrecordedOrderState,
} from "./orders";
export { fakeAuthentication, FAKE_PARTNER_ID, FAKE_PARTNER_KEY, hasFakeSignature } from "./sign-check";
export { DEFAULT_PKFARE_STUB_PORT, readFakeCliConfig, startFakeCli, type FakeCliConfig } from "./cli";
export { FIXTURE_DIR, type PkfareOperation } from "./record";
