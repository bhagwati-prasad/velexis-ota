# Local development

This runbook gets a developer machine (or an agent's sandbox) from a fresh clone to the whole Velexis stack running locally: the prerequisites, the one-time setup of PostgreSQL, Redis, keys and environment files, the daily commands, the local stand-ins for external services (Mailpit for e-mail, the Stripe CLI for webhooks, the Amadeus stub), how to run each test level, and fixes for common problems. Like the VM, local development uses **native services, no Docker** ([ADR-0007](adr/0007-single-vm-without-docker.md)). Task X-016 in [`plans/foundation-tasks.md`](plans/foundation-tasks.md) creates the helper scripts named here and keeps this page true.

Related: [`AGENTS.md`](../../AGENTS.md) §10 (command cheat sheet), [`architecture.md`](architecture.md) §3 and §6 (ports, configuration matrix), [`deployment-single-vm.md`](deployment-single-vm.md) (production), [`../../packages/README.md`](../../packages/README.md) (shared packages), [ADR-0015](adr/0015-testing-strategy.md) (testing).

## 1. Prerequisites

| Tool | Version | Install (Ubuntu 24.04; macOS with Homebrew in brackets) |
|---|---|---|
| Node.js | 24 LTS (`.nvmrc`; [ADR-0029](adr/0029-nodejs-24-runtime.md)) | `nvm install` in the repository root (`brew install nvm`), then `nvm alias default 24`; moving between majors: [`runbooks/node-upgrade.md`](runbooks/node-upgrade.md) §4 |
| pnpm | 9 (exact version in `package.json` → `packageManager`) | `corepack enable` (corepack ships with Node 24) |
| PostgreSQL | 16 | PGDG apt repository, with its signing key from `https://www.postgresql.org/media/keys/ACCC4CF8.asc` (fingerprint `B97B0AFCAA1A47F044F244A07FCC7D46ACCC4CF8`, the one PostgreSQL's download page for Ubuntu prints, checked by `apt-signing-key.sh` as Redis's is, below; FIX-W93-DEPLOY-KEYS): `sudo apt install postgresql-16` (`brew install postgresql@16`; keg-only, `dev-setup.sh` finds its `psql` itself) |
| Redis | 7.4 | packages.redis.io apt repository, pinned to 7.4, with its signing key from `https://packages.redis.io/keys/deb` (fingerprint `7D18B3118601AE8E7164060C1DAFBC586C45B649`, below): `sudo apt install redis-server redis-tools` (`brew install redis`) |
| Mailpit | 1.2x | `sudo bash < <(curl -sL https://raw.githubusercontent.com/axllent/mailpit/develop/install.sh)` (`brew install mailpit`) |
| Stripe CLI | 1.x | Stripe's apt repository or the release binary (`brew install stripe/stripe-cli/stripe`); only from M3 |
| age, jq | any | `sudo apt install age jq` (`brew install age jq`); age only for backup work |
| Caddy | 2.8 (optional) | Only to try the Caddyfile locally |

The exact commands for the vendor repositories are the same as in [`provision-vm.sh`](../../deploy/scripts/provision-vm.sh) (`step_packages`); the `dev-setup` job of [`ci.yml`](../../.github/workflows/ci.yml) runs them on a clean `ubuntu-24.04` runner.

**Redis's signing key (since 2026-12-16; FIX-W89-REDIS-KEY).** Redis replaced the key that signs packages.redis.io and revoked the old one: fingerprint `54318FA4052D1E61A6B6F7BB5F4349D6BF53AA0C` (key id `5F4349D6BF53AA0C`), downloaded from `https://packages.redis.io/gpg`, an address that now answers `403` ([Redis's APT page](https://redis.io/docs/latest/operate/oss_and_stack/install/install-stack/apt/), "Signing key change"; [Redis's notice](https://redis.io/blog/security-incident-redis-development-systems-122026/)). The new key is at `https://packages.redis.io/keys/deb` and has the fingerprint `7D18B3118601AE8E7164060C1DAFBC586C45B649`. This repository installs it with [`apt-signing-key.sh`](../../deploy/scripts/apt-signing-key.sh), which writes it to `/etc/apt/keyrings/redis.gpg` (the file that `/etc/apt/sources.list.d/redis.list` names) only when the downloaded key has that fingerprint, and otherwise stops, naming the expected and the found fingerprints:

```bash
sudo bash deploy/scripts/apt-signing-key.sh https://packages.redis.io/keys/deb 7D18B3118601AE8E7164060C1DAFBC586C45B649 /etc/apt/keyrings/redis.gpg
```

The `dev-setup` job, `provision-vm.sh`'s step `packages` and box B2 of the demo page ([`deploy/demo-deployment.html`](../../deploy/demo-deployment.html)) run the same script with the same address, fingerprint and keyring. If you installed Redis from packages.redis.io before 2026-12-16, your machine still holds the revoked key, and `apt-get update` refuses Redis's repository with `NO_PUBKEY 1DAFBC586C45B649` until the new key is installed. Redis's APT page says to find every file that holds the old key:

```bash
for f in /usr/share/keyrings/* /etc/apt/keyrings/* /etc/apt/trusted.gpg /etc/apt/trusted.gpg.d/*; do
  gpg --show-keys "$f" 2>/dev/null | grep -q 54318FA4052D1E61A6B6F7BB5F4349D6BF53AA0C && echo "$f"
done
```

and to "Remove each file it prints, except `/etc/apt/trusted.gpg`: for that one, run `sudo apt-key del 5F4349D6BF53AA0C`", then to proceed with the installation, which "installs the new key and replaces the old source file". Here the installation is the step "Install PostgreSQL 16 and Redis 7.4" of the `dev-setup` job (box B2 of the demo page): it first removes every source file of `/etc/apt/sources.list.d/` that names packages.redis.io or apt.postgresql.org, then writes the key above and the source.

## 2. One-time setup

```bash
git clone <repository-url> velexis && cd velexis
nvm install && corepack enable                 # the .nvmrc major (24); corepack ships with Node 24
pnpm install                                   # all workspaces, exact versions from pnpm-lock.yaml

cp .env.example .env.local                     # shared local values; never commit .env.local
bash deploy/scripts/dev-setup.sh               # roles, database "velexis", test admin role, Redis password (sudo on Linux)
pnpm dev:keys                                  # .local/keys/: master key, pepper, JWT keys, document URL key; .local/storage/
pnpm build                                     # shared packages first (apps import their dist/)
pnpm db:migrate                                # platform + reference migrations
pnpm db:seed:reference                         # airports, airlines, countries, currencies, time zones, aircraft
```

Run both scripts as your normal user. They are idempotent: a second run changes nothing, so re-run them whenever something looks wrong. The `dev-setup` job of [`ci.yml`](../../.github/workflows/ci.yml) runs this section up to `pnpm dev:keys` on a clean `ubuntu-24.04` runner, twice, on every pull request.

What [`dev-setup.sh`](../../deploy/scripts/dev-setup.sh) does, so you can do it by hand if needed. It first refuses to run when `/etc/velexis` exists: that folder marks a production host, which [`provision-vm.sh`](../../deploy/scripts/provision-vm.sh) sets up with generated secrets. Then, in order:

1. Starts PostgreSQL and Redis if they are installed but stopped (`systemctl start postgresql` and `redis-server` with sudo on Ubuntu, `service …` without systemd, `brew services start postgresql@16` and `redis` on macOS).
2. Runs [`deploy/postgres/bootstrap.sql`](../../deploy/postgres/bootstrap.sql) as the PostgreSQL superuser (`sudo -u postgres psql` on Linux, your own user with Homebrew) with the **development** passwords of `.env.example` (`dev_migrator`, `dev_provisioner`, `dev_platform`, `dev_ota`), passed as `\set` lines on stdin: creates the database `velexis`, the roles `velexis_migrator`, `velexis_provisioner`, `velexis_platform_app`, `velexis_ota_app`, the `platform` and `reference` schemas and the default privileges. The passwords are reset on every run.
3. Creates `velexis_test_admin` (`LOGIN CREATEDB`, password `dev_test_admin`, member of `velexis_migrator`) for the integration-test harness, which clones a migrated template database per test file ([ADR-0022](adr/0022-shared-test-support-package.md)).
4. If Redis answers without a password, sets it to `dev_redis` (`CONFIG SET requirepass`, then `CONFIG REWRITE` so it survives a restart), matching `REDIS_URL`. A Redis that already has a password is left alone; if the rewrite is refused, it warns and you add `requirepass dev_redis` to `redis.conf` yourself.
5. Logs in over TCP as every role of `.env.example`, checks that Redis needs the `REDIS_URL` password, and prints a summary. It exits with an error if a check fails.

What [`pnpm dev:keys`](../../tools/dev/README.md) does: it creates `.local/keys/` (mode `0700`) with the five key files of [ADR-0010](adr/0010-secrets-envelope-encryption.md) (`master-v1.key`, `api-key-pepper`, `document-url.key`, `platform-jwt-ed25519.pem`, `ota-jwt-ed25519.pem`, each `0600`) and `.local/storage/`. It never overwrites an existing file unless you pass `--force`. The key and storage paths of `.env.example` are relative to the repository root, where `.local/` is.

Per-app overrides go into `<app>/.env.local` (for example the OTA backend's `DATABASE_URL` with the `velexis_ota_app` role and its own `JWT_PRIVATE_KEY_FILE`). The precedence is: real environment, then `<app>/.env.local`, then the root `.env.local` (`@velexis/config`, task X-002).

**Development data** (once, after the setup above; both commands refuse `APP_ENV=production`, write nothing then, and change nothing on a second run):

```bash
pnpm stub:amadeus &                                      # the platform seed verifies its test Amadeus account against it
pnpm --filter @velexis/platform-backend dev:seed         # platform admin admin@example.com (MFA), test Amadeus account, 40 test offices
pnpm --filter @velexis/ota-backend dev:seed              # the demo OTA tenant_demo on demo.ota.example.com, with three test API keys, and the second test OTA tenant_demoown with one
```

The OTA backend's `dev:seed` ([`ota/backend/README.md`](../../ota/backend/README.md) §5, task OBE-007) needs the platform's first. As a development-only exception to "the OTA backend never writes platform tables", it writes as `velexis_migrator` (`DATABASE_MIGRATOR_URL` of the root `.env.local`): the tenant `demo` ("Demo Travel"), its storefront sub-domain `demo.<STOREFRONT_BASE_DOMAIN>`, an Amadeus test connection through the Velexis test account with one of its test offices, a `velexis` Stripe test payment connection, a `pk_test_…` key, an `sk_test_…` key scoped `storefront` and an `sk_test_…` console automation key for the SDK's smoke test (`console:automation` with `amadeus:read` only; FIX-W37-OTA), hashed with `.local/keys/api-key-pepper`. It then provisions `tenant_demo` through the OTA worker's own provisioning function (`DATABASE_PROVISIONER_URL`), sets the tenant `active` and prints the keys it created **once**, each on its own labelled line: copy them then (SDK callers send `X-Api-Key`; a lost key is revoked or rolled in the portal). The storefront dev server serves the demo OTA without a key. Since X-055 the same command also writes a second test OTA, `demoown` ("Demo Own Amadeus Travel", `tenant_demoown`, no storefront host, no payment connection), whose Amadeus test connection is its own credentials on the stub (`tenant`, `active`), with one `sk_test_…` console automation key of the demo console key's scopes, printed once as `Own Amadeus console automation test key`: the SDK's smoke test makes its raw Amadeus reads with it (`SDK_SMOKE_OWN_CONSOLE_KEY`), because the Amadeus tools are for an OTA with its own Amadeus connection (ADR-0030 item 21). So a first run prints four keys.

## 3. Daily work

```bash
mailpit --smtp 127.0.0.1:1025 --listen 127.0.0.1:8025 &   # or run it as a user service
pnpm stub:amadeus &                                       # Amadeus stub on 127.0.0.1:4900 (from M1)
pnpm stub:pkfare &                                        # PKFare fake on 127.0.0.1:4950 (X-058; for PKFare work only)
pnpm dev                                                  # every app in watch mode (Turborepo)
pnpm --filter @velexis/ota-backend dev                    # or one app only
```

Browse the apps at the URLs below (the `PUBLIC_*` URLs of `.env.example`), not at the `127.0.0.1` address a dev server prints: the portal's and the platform admin's cookies, the `Origin` checks of "Sign out" and "Open console" and their redirects use `PUBLIC_PORTAL_URL` and `PUBLIC_PLATFORM_ADMIN_URL`. With `APP_ENV=development` both apps send a request for another host to the same path on their `PUBLIC_*` URL with `307`, so `http://127.0.0.1:3000/dashboard` lands on `http://localhost:3000/dashboard` (known issue KI-012, FIX-W69-PAGES). If you change a `PUBLIC_*` URL in `.env.local`, browse that address instead.

| What | Local URL | Notes |
|---|---|---|
| Portal | <http://localhost:3000> | `platform/frontend`; `127.0.0.1:3000` is sent here |
| Platform admin | <http://localhost:3001> | `platform/admin`; MFA required even locally; `127.0.0.1:3001` is sent here |
| OTA admin | <http://localhost:3002> | `ota/admin`; reach it through the portal's "Open console" (SSO) |
| Platform API | <http://localhost:3100> | worker health on 3101 |
| OTA API | <http://localhost:4000> | worker health on 4001; SDK users send `X-Api-Key` with a `pk_test_`/`sk_test_` key |
| Storefront | <http://localhost:5173> | Vite dev server; proxies `/api` to 4000 and adds `X-Velexis-Edge` (`VELEXIS_EDGE_SECRET`) and `X-Velexis-Host` like Caddy, so the OTA backend resolves the demo tenant |
| Mailpit | <http://localhost:8025> | Every e-mail sent locally lands here |
| Amadeus stub | <http://localhost:4900> | Scenarios: [§5](#5-amadeus-stub) |
| PKFare fake | <http://127.0.0.1:4950> | POST only, signed with the fake's partner id and key: [§5](#the-pkfare-fake) |

Useful database commands:

```bash
psql postgres://velexis_migrator:dev_migrator@127.0.0.1:5432/velexis            # owner of platform and reference, DDL allowed
pnpm db:migrate:tenants                                                          # apply tenant migrations to every tenant schema
pnpm --filter @velexis/db exec node dist/cli/migrate.js tenants --dir ../../ota/backend/migrations/tenant --report "$PWD/.local/migrate.json"
node ota/backend/dist/cli.js tenants:report-migrations --report .local/migrate.json  # publish the report as a deploy does (OBE-007)
pnpm --filter @velexis/db exec node dist/cli/migrate.js tenant --schema tenant_demo --dir ../../ota/backend/migrations/tenant --create
pnpm db:codegen                                                                  # after a migration: regenerate Kysely types, commit them
```

To start over: `sudo -u postgres dropdb --force velexis` (macOS: `dropdb --force velexis`), then `bash deploy/scripts/dev-setup.sh && pnpm db:migrate && pnpm db:seed:reference`.

## 4. E-mail with Mailpit

- Apps send to `SMTP_URL=smtp://127.0.0.1:1025` (no TLS, no auth). Nothing ever leaves the machine.
- The UI at `:8025` shows HTML, text and headers. Integration tests read messages through the API (`MAILPIT_API_URL`) with `@velexis/testing/mailpit` (task X-025).
- Clear the inbox: `curl -X DELETE http://127.0.0.1:8025/api/v1/messages`.

## 5. Amadeus stub

[`tools/amadeus-stub`](../../tools/) (task X-026, M1) is a small Node server that implements the Amadeus OAuth token endpoint and the flight operations of [`docs/amadeus-api/`](../amadeus-api/) from recorded, scrubbed fixtures ([ADR-0015](adr/0015-testing-strategy.md)).

- Point the OTA backend at it: `AMADEUS_BASE_URL_TEST=http://127.0.0.1:4900` (already in `.env.example`). The Velexis test Amadeus account in the local database can hold any dummy client id and secret.
- **Wrong credentials, locally** (known issue KI-011, FIX-W69-PAGES). To see the platform admin's "Invalid credentials" state of the Velexis Amadeus account, start the stub with both `AMADEUS_STUB_CLIENT_ID` and `AMADEUS_STUB_CLIENT_SECRET` (dummies of your own; from your shell or the git-ignored `tools/amadeus-stub/.env.local`). The stub then gives a token to that pair only and answers any other with `401 invalid_client`; one variable alone stops it with exit code 2.

  ```bash
  AMADEUS_STUB_CLIENT_ID=velexis-dev-seed AMADEUS_STUB_CLIENT_SECRET=local-stub-secret pnpm stub:amadeus   # velexis-dev-seed: the client id dev:seed uses
  ```

  With the platform worker running, **Verify now** on `/amadeus/accounts` (the seed's secret is random) or **Rotate secret** to any other value shows "Invalid credentials" once the verification job ran; **Rotate secret** to `local-stub-secret` makes the account "Active" again. While restricted, the stub refuses every other pair (the OTA's searches through the account too, and `dev:seed`'s verification of a new account), so run `dev:seed` against the default stub and restart the stub without the two variables afterwards. Details: [`tools/amadeus-stub/README.md`](../../tools/amadeus-stub/README.md#refuse-credentials-locally).
- Choose a scenario per request with the header `X-Stub-Scenario` (`sold-out`, `price-changed`, `ticketing-failed`, `version-conflict`, `server-error`, `rate-limited`, `timeout`, `timeout-lost`), or with magic values in end-to-end runs (destination `ZZZ` returns no offers; a credit card numbered `4000000000000002` is refused).
- Every request is validated against the Amadeus specification, so a malformed request from our client fails loudly.
- **Recording fixtures** from the real Amadeus Enterprise test environment (task X-034; the human step of OBE-027) uses your own test credentials and is **never** run in CI: the command refuses to start when `CI` is set (or `APP_ENV`/`NODE_ENV` is `production`).

  ```bash
  # In the git-ignored .env.local, or exported by your shell (from your password manager); never in a committed file.
  AMADEUS_RECORD_CLIENT_ID=...
  AMADEUS_RECORD_CLIENT_SECRET=...
  # AMADEUS_RECORD_BASE_URL=https://test.travel.api.amadeus.com   (the default; https only)

  pnpm --filter @velexis/amadeus-stub record quoteAirOffers --request ~/amadeus/price.json
  pnpm --filter @velexis/amadeus-stub record getFlightOrder --request ~/amadeus/order.json --scenario cancelled
  ```

  The request file holds `{ "query"?, "pathParams"?, "body"? }`, with synthetic travellers. The command validates it against the specification, gets a token, sends it, scrubs the response (names, dates of birth, document and ticket numbers, e-mail addresses to `@example.com`, phone numbers to reserved test ranges, postal addresses, record locators, card data), scans the result and writes `tools/amadeus-stub/fixtures/<folder>/<scenario>.json`. It never prints the secret, the token or a body, and writes nothing when the scan still finds personal data. Details: [`tools/amadeus-stub/README.md`](../../tools/amadeus-stub/README.md#record-a-fixture-from-the-amadeus-test-environment).
- **The fixture scan** (`tools/amadeus-stub/test/fixtures-scan.test.ts`, part of `pnpm test`) fails on any personal data left in a committed fixture: an e-mail address outside `example.com`, a run of 13 to 19 digits that does not start with the synthetic prefix `000`, a passport-like document number, a phone number outside the reserved test ranges, or a name that is not in the synthetic name lists ([`fixtures/README.md`](../../tools/amadeus-stub/fixtures/README.md)).

### The PKFare fake

[`tools/pkfare-stub`](../../tools/pkfare-stub/README.md#the-fake-server) (task X-058) is PKFare's counterpart of the Amadeus stub: `pnpm stub:pkfare` starts a server on `127.0.0.1:4950` (`PKFARE_STUB_PORT`; change `PKFARE_BASE_URL_TEST` and `_LIVE` of `.env.local` with it) that answers PKFare's Shopping, PrecisePricing, Penalty and AncillaryPricing and, since X-064's order part (2026-12-22), its order operations PreciseBooking, OrderPricing, Ticketing, OrderDetail and CancelOrder, and, since X-076 (2027-01-01), WalletBalance, from the fixtures recorded in PKFare's sandbox (the wallet's answers excepted, below) ([below](#recording-pkfare-fixtures-from-the-sandbox)), at the paths those fixtures recorded. The OTA backend's `PKFARE_BASE_URL_TEST` and `_LIVE` already point there (OBE-159). Nothing calls PKFare in daily work unless you turn it on: since OBE-160 (2026-12-16) the OTA API searches PKFare through the engine when the tenant has a PKFare source that sells and PKFare's global switch is on, and the switch is off by default (platform migration `0005`), so start the fake only for PKFare work.

- It checks the legacy `sign` of each request with its own synthetic partner id and key (`FAKE_PARTNER_ID` and `FAKE_PARTNER_KEY` of `@velexis/pkfare-stub`, no PKFare values): a PKFare account of the local database (no seed writes one) must hold those two to be answered; any other gets the fake's `401`.
- It never invents a PKFare answer. AncillaryPricing answers PKFare's recorded refusal B069 only, because the sandbox answered every AncillaryPricing call with it and no answer with extras is recorded (PKF-126); the order operations answer the recorded file of their operation and the order's state, filled with the fake's own order number, status, amounts and times, and a state no recording shows gets the fake's own error, naming the gap; ModifyOrderStatus gets the fake's own error too, naming the operation; a path no fixture recorded (another version's, for one) gets the fake's own error, naming the path. Since X-076 (2027-01-01) the wallet is answered from PKFare's pages instead, by the exception of [ADR-0015](adr/0015-testing-strategy.md) (its Revisions line of 2026-12-30). With a wallet that a test sets, WalletBalance answers a file written from PKFare's page and marked `"source": "documentation"`, filled with that balance, and Ticketing debits the answer's `payAmount` or, on a shorter balance, answers the documented refusal B022, until a recording replaces those files ([the wallet](../../tools/pkfare-stub/README.md#the-wallet)); with no wallet set, as in the end-to-end stack, WalletBalance answers PKFare's recorded refusal B207 and Ticketing pays without a balance.
- Tests start it in-process (`createPkfareFake`) and can script a refusal by code, a slow answer, a time-out or a dropped connection, and move its clock; since X-064 they also script an order's answers and status changes and read its counters (the fake's README, "The order side"), and since X-076 they set the fake's wallet and read its counts ("The wallet"). With `E2E_WITH_OTA=1` the end-to-end stack starts it from its build.

### Recording PKFare fixtures from the sandbox

[`tools/pkfare-stub`](../../tools/pkfare-stub/README.md) (task X-056) records one answer of PKFare's sandbox as a scrubbed fixture with `pnpm pkfare:record <operation>`. It is a person's manual step with sandbox credentials only (plan §8; the runs of X-057 and OBE-108), and it is **never** run in CI: it refuses to start when `CI` is set (or `APP_ENV`/`NODE_ENV` is `production`). The PKFare fake of the same package ([above](#the-pkfare-fake), X-058) answers from the fixtures it records.

```bash
# In the git-ignored .env.local, or exported by your shell (from your password manager); never in a committed file.
PKFARE_RECORD_SIGNATURE=legacy          # or v2; no default, because the mode of our Partner ID is not known (PKF-007)
PKFARE_RECORD_PARTNER_ID=...
PKFARE_RECORD_KEY=...                   # legacy only
# PKFARE_RECORD_KEY_ID=... and PKFARE_RECORD_SECRET=... (Base64) for v2 instead
PKFARE_RECORD_BASE_URL=https://api.pkfare.com   # the sandbox host (PKF-001); the only host it accepts

pnpm pkfare:record Shopping --request ~/pkfare/shopping.json
pnpm pkfare:record Ticketing --request ~/pkfare/ticketing.json --scenario balance-not-enough
```

The request file holds the body without its `authentication` object and stays outside the repository. The recorder overwrites every traveller's name, birthday and document and the contact with its own synthetic set, signs the request (the legacy `sign` in the body, or the six `X-PK-*` headers of Signature V2), sends it once, scrubs the answer by the operation's allow-list, searches the file for the credentials, the signature sent, the document numbers sent and card numbers, and writes `tools/pkfare-stub/fixtures/<folder>/<scenario>.json` with the status and the response time. It never prints a credential, a signature or a body, and writes nothing on a refusal or a hit. The host check stops a wrong host, not production credentials, so use sandbox credentials only. Details, the operations and their versions: [`tools/pkfare-stub/README.md`](../../tools/pkfare-stub/README.md#record-a-fixture-from-pkfares-sandbox).

## 6. Stripe with the Stripe CLI (from M3)

```bash
stripe login                                       # once, test mode only
bash tools/dev/stripe-listen.sh                    # both endpoints below; Ctrl-C stops both
bash tools/dev/stripe-listen.sh --only ota         # OTA customer payments only (the platform API is not running)
bash tools/dev/stripe-listen.sh --print-secrets    # only print the .env.local lines
```

[`tools/dev/stripe-listen.sh`](../../tools/dev/stripe-listen.sh) (task X-028) runs one `stripe listen` per webhook endpoint of [`architecture.md`](architecture.md#d-stripe-webhooks-platform-billing-vs-ota-payments) §5 (d), each subscribed to the events its production endpoint receives, with the output prefixed `[ota]` or `[billing]`:

| Listener | Forwards to | Events |
|---|---|---|
| `ota` | `localhost:4000/webhooks/stripe/velexis/test` (OTA API) | `payment_intent.amount_capturable_updated`, `.succeeded`, `.payment_failed`, `.canceled`, `charge.refunded`, `charge.refund.updated`, `charge.dispute.created`, `charge.dispute.closed` ([ADR-0011](adr/0011-payments-stripe-and-airline-card.md), [OTA ADR-0010](../../ota/docs/adr/0010-stripe-gateway-and-payment-webhooks.md)) |
| `billing` (M5) | `localhost:3100/webhooks/stripe/billing` (platform API) | `checkout.session.completed`, `customer.subscription.created`, `.updated`, `.deleted`, `invoice.finalized`, `.paid`, `.payment_failed`, `.voided` ([ADR-0013](adr/0013-subscription-billing-stripe-billing.md)) |

- Before it starts the listeners, the script prints the CLI's `whsec_…` signing secret (`stripe listen --print-secret`; the CLI keeps one per account and device, so both listeners share it) as the lines `STRIPE_WEBHOOK_SECRET_VELEXIS_TEST=…` and `STRIPE_BILLING_WEBHOOK_SECRET=…`. Put them in `.env.local` and restart the backends. Each listener's `Ready!` line shows the secret it signs with; if it ever differs (for example after a new `stripe login`), update `.env.local` (§9, "Webhook signature errors").
- Test mode only: the script never passes `--live`, refuses a live `STRIPE_API_KEY` (`sk_live_`, `rk_live_`) and refuses to run where `/etc/velexis` exists. When one listener exits (not logged in, network gone), it stops the other and exits with that status.
- The plain commands, if you prefer two terminals: `stripe listen --forward-to localhost:4000/webhooks/stripe/velexis/test` and `stripe listen --forward-to localhost:3100/webhooks/stripe/billing` (without the event filters, every event of the account reaches both backends, which acknowledge and ignore what is not theirs).
- Use Stripe's documented test cards only (3-D Secure: `4000 0027 6000 3184`). Never type a real card number anywhere in development.
- Trigger events without a browser: `stripe trigger payment_intent.succeeded`. Objects that `stripe trigger` creates carry no Velexis metadata, so the OTA backend treats their events as events of an unknown tenant: it logs and acknowledges them ([`architecture.md`](architecture.md#d-stripe-webhooks-platform-billing-vs-ota-payments) §5 (d)). Add the metadata with `--add payment_intent:metadata.<key>=<value>` ([`packages/testing/fixtures/README.md`](../../packages/testing/fixtures/README.md#refreshing-a-fixture-from-stripe-trigger) shows the keys).
- Automated tests do not use the CLI: they sign synthetic fixture events with `@velexis/testing/stripe` ([`packages/testing/README.md`](../../packages/testing/README.md#stripe-velexistestingstripe), fixtures and how to refresh them in [`packages/testing/fixtures/README.md`](../../packages/testing/fixtures/README.md)).
- Live keys are never used locally.

## 7. Tests

| Level | Command | Needs |
|---|---|---|
| Unit, contract, UI | `pnpm test` (or `pnpm --filter <pkg> test -- <pattern>`) | nothing running |
| Integration | `pnpm test:int` | PostgreSQL, Redis, Mailpit; the Amadeus stub is started in-process by the tests |
| End-to-end | `pnpm test:e2e` | the apps built (the harness starts them, with `E2E_WITH_OTA=1` also the stub and the OTA worker, on a fresh database), PostgreSQL, Redis, Mailpit, Playwright's Chromium, Stripe CLI for payment journeys; [`tools/e2e/README.md`](../../tools/e2e/README.md) |
| Types and lint | `pnpm typecheck`, `pnpm lint`, `pnpm format:check` | nothing running |
| Plans | `pnpm plan:lint` | nothing |
| Local setup scripts | `node --test tools/dev/dev-keys.test.mjs`, `shellcheck -S style deploy/scripts/dev-setup.sh tools/dev/stripe-listen.sh` | nothing (the `dev-setup` CI job also runs §2 on a clean runner; no CI job checks `stripe-listen.sh` yet) |

`pnpm test` runs four packages at a time (`turbo run test --concurrency=4`, also in CI). The tests' time budgets (Vitest's 5 s per test, the explicit budgets of setup hooks) assume CPUs that ten packages' test workers do not share: at Turborepo's default of ten on CI's 4 CPUs, UI tests that take 0.3 s on an idle machine took 5 s and failed, while four at a time takes the same total time with every such test under 2.5 s.

Integration tests build one migrated template database per run (platform, reference, `tenant_alpha`, `tenant_beta`) as `velexis_test_admin`, then clone it per test file, so tests never touch your `velexis` development data.

## 8. Trying the Caddyfile locally (optional)

```bash
VELEXIS_EDGE_SECRET=dev_edge_secret_change_me caddy validate --config deploy/caddy/Caddyfile --adapter caddyfile
bash deploy/caddy/test/caddy-smoke.sh   # Caddy 2.8.4 and Node 24; no root, no DNS entries
```

The smoke test runs the real Caddyfile on `127.0.0.1:8443` with Caddy's local CA, `*.localhost` host names and an echo server in place of the apps, and checks the edge headers, blocked paths, on-demand TLS, maintenance page and admin socket ([`deploy/caddy/test/README.md`](../../deploy/caddy/test/README.md)). For day-to-day storefront work you do not need Caddy: the storefront's Vite proxy already mimics the edge headers.

## 9. Troubleshooting

| Problem | Likely cause | Fix |
|---|---|---|
| `ConfigError: … missing` at start-up | `.env.local` missing or an app-specific value not set | Compare with `.env.example`; set the value in `<app>/.env.local` |
| `password authentication failed for user "velexis_…"` | Roles created with other passwords | Re-run `dev-setup.sh` (it resets the development passwords) |
| `permission denied for table …` as the OTA role | Platform read grants not applied, or the table is not on the read list | `pnpm db:migrate` (applies `R__ota_read_access.sql`); the OTA backend may only read the tables of ADR-0004 |
| `relation "bookings" does not exist` in the OTA backend | Query ran outside `tenantTx` (the OTA role's `search_path` is `pg_catalog`) | Use `tenantTx`; never set `search_path` yourself |
| `NOAUTH Authentication required` from Redis | The client sends no password (Redis has `dev_redis` since `dev-setup.sh`) | Check `REDIS_URL` in `.env.local`; with redis-cli use `REDISCLI_AUTH=dev_redis redis-cli` |
| `WRONGPASS` from `redis-cli -u "$REDIS_URL"` | redis-cli sends an empty user name for `redis://:password@`; the apps do not | `REDISCLI_AUTH=dev_redis redis-cli` instead of `-u` |
| `dev-setup.sh` warns that Redis refused `CONFIG REWRITE` | Redis runs without a writable configuration file | Add `requirepass dev_redis` to `redis.conf` and restart Redis, or the password is gone after the next restart |
| `dev-setup.sh` warns that Redis has another password | Your Redis had a password before | Put that password in `REDIS_URL` in `.env.local`, or set Redis's password to `dev_redis` |
| `ERROR: /etc/velexis exists` from `dev-setup.sh` | The machine looks like a production host | Never run it there; on a development machine remove the stray folder |
| `invalid LC_COLLATE locale name: "C.UTF-8"` from `dev-setup.sh` on macOS | `bootstrap.sql` creates the database with the `C.UTF-8` locale, which macOS may lack (not yet verified on macOS) | Create the database first, then re-run: `createdb -O velexis_migrator -E UTF8 --locale=C -T template0 velexis` (upper/lower case of non-ASCII letters then differ from the VM) |
| Key file `… is readable by others` or missing at start-up | `.local/keys/` not created, or a file's mode was changed | `pnpm dev:keys` (creates missing files and tightens loose modes; `--force` replaces all keys and invalidates local encrypted data) |
| `OOM command not allowed when used memory > 'maxmemory'` | A cache key without a TTL filled Redis | Find it with `redis-cli --bigkeys`; every cache key needs a TTL |
| Integration tests hang at start | PostgreSQL or Redis not running, or `TEST_DATABASE_ADMIN_URL` wrong | `pg_isready`, `redis-cli ping`, check `.env.local` |
| Stale types after an OpenAPI or migration change | Generated files not rebuilt | `pnpm contracts:generate`, `pnpm db:codegen`, `pnpm build` |
| Webhook signature errors | `whsec_` changed after restarting `stripe listen` | Copy the new secret into `.env.local` and restart the backend |
| "Sign out" or "Open console" answers `403`, or the portal or the platform admin seems to forget the session after a redirect | The app was browsed on another host than its `PUBLIC_*` URL (`127.0.0.1` against `localhost`) while `APP_ENV` is not `development`, which redirects to it ([§3](#3-daily-work), KI-012) | Browse the `PUBLIC_PORTAL_URL` / `PUBLIC_PLATFORM_ADMIN_URL` address (`http://localhost:3000`, `http://localhost:3001`) |
