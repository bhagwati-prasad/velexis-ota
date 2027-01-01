---
id: architecture
title: Deploy and operations — architecture guide
summary: The single-VM topology (hosts, ports, units, users), the release and deploy pipeline, Caddy with the Coraza WAF and on-demand TLS, PostgreSQL and Redis settings, backups, monitoring, security logs and the outbound allow-list, with the files to change for each.
---

## At a glance

| | |
|---|---|
| Host | One Ubuntu 24.04 VM, 4 vCPU / 8 GB / 160 GB SSD ([[single-vm]], ADR-0007); no Docker |
| Public ports | 80, 443 (tcp + udp for HTTP/3) to [[caddy]]; 22 for SSH (rate-limited, optional `SSH_ALLOW_FROM`) |
| Loopback ports | portal 3000, platform admin 3001, OTA admin 3002, platform API 3100, platform worker health 3101, OTA API 4000, OTA worker health 4001, PostgreSQL 5432, Redis 6379; Caddy admin only on `/run/caddy/admin.sock` |
| Entry points | `repo:deploy/scripts/provision-vm.sh` (once per VM), `repo:deploy/scripts/deploy.sh` (every deploy), `repo:.github/workflows/deploy.yml` (the pipeline) |
| Release layout | `/srv/velexis/releases/<sha>/` (read-only, `root:velexis`), `/srv/velexis/current` symlink, snapshots in `/var/lib/velexis/system/<sha>/` |
| Config | `/etc/velexis/<app>.env` (`root:root 0600`), keys in `/etc/velexis/keys/{platform,ota}/` |
| Tests | `deploy/scripts/test/*.test.sh`, `deploy/systemd/test/units-smoke.sh`, `deploy/caddy/test/caddy-smoke.sh`, `tools/ci/apt-signing-key.test.mjs` (since FIX-W89-REDIS-KEY, 2026-12-18; since FIX-W93-DEPLOY-KEYS, 2026-12-24, also NodeSource's, PGDG's and Caddy's keys, and, in `check-vm.test.sh`'s section 11, check-vm's check of Redis's apt keyring; since FIX-W94-KEYRINGS, 2026-12-25, in its section 12, check-vm's check of NodeSource's, PGDG's and Caddy's apt keyrings; since FIX-W95-KEYRING-NITS, 2026-12-26, in its section 13, check-vm's `FAIL` for an ASCII-armored copy of the right key in each of the four keyrings and for a vendor without a key address), `tools/ci/gcp-deployment.test.mjs` (since X-077, 2026-12-28: the Google Cloud deployment guide against the repository), `tools/ci/gcp-minimal.test.mjs` (since X-078, 2026-12-29: the minimal toy-VM Google Cloud guide against the repository); CI jobs Deploy files, systemd units smoke test, VM check test, Local development setup, Build and test (the key test and, since X-077, the guide's test and, since X-078, the minimal guide's, with the other tests of `tools/ci`) |

```diagram
topology
```

## Components

```diagram
components
```

| Folder / file | Job |
|---|---|
| `repo:deploy/scripts/provision-vm.sh` | Idempotent provisioning in steps (`packages node harden users postgres redis caddy keys database envfiles scripts caddyconf summary`; `ssh` and `egress` by name). Generates secrets once into `/etc/velexis/.provision-secrets`, never overwrites a key or env file, records steps in `/var/lib/velexis/provision/steps/`, re-baselines AIDE once. Lockout guard for SSH changes |
| `repo:deploy/scripts/apt-signing-key.sh` | Not installed as a command (FIX-W89-REDIS-KEY, 2026-12-18): `apt-signing-key.sh <https-url> <fingerprint> <keyring>` downloads a vendor's apt signing key over HTTPS into a private temporary folder, reads it in a throwaway GnuPG home (nothing is imported into root's keyrings) and only when the file holds exactly one primary key with that fingerprint (40 hexadecimal digits in capitals) writes it, dearmored, to the keyring that the apt source's `signed-by=` names (`install -m 0644`); anything else (another key, more than one primary key or none, a failed download, a malformed argument) stops it with exit 1 and the keyring left as it was, a refused key with a message naming the expected and the found fingerprints. `provision-vm.sh`'s step `packages`, the `dev-setup` job of `repo:.github/workflows/ci.yml` and box B2 of `repo:deploy/demo-deployment.html` take Redis's key through it (Security). Since FIX-W93-DEPLOY-KEYS (2026-12-24) the step `packages` also takes NodeSource's, PGDG's and Caddy's keys through it, and the `dev-setup` job and box B2 PGDG's, each with the fingerprint written at its call (of the script itself only the header comment changed). The runbook's one-off line for Redis's key and, since FIX-W94-KEYRINGS (2026-12-25), its line for a vendor's key, which `check-vm.sh` names when NodeSource's, PGDG's or Caddy's keyring does not hold only that vendor's key, run it by hand, as root. Since FIX-W95-KEYRING-NITS (2026-12-26) `provision-vm.sh`'s step `node` names that line for NodeSource's key too when `/etc/apt/keyrings/nodesource.gpg` is missing or empty, with the address and the fingerprint of NodeSource's call in the step `packages`, and `repo:deploy/README.md`'s row of the script names the developer running the runbook's lines by hand among its users |
| `repo:deploy/scripts/check-vm.sh` | Read-only verifier, one `PASS`/`FAIL` per item, groups `system services audit firewall ssh database redis caddy users files envfiles`; prints no value. Since FIX-W93-DEPLOY-KEYS (2026-12-24) the group `system` also checks that `/etc/apt/keyrings/redis.gpg` holds only Redis's signing key and that no apt keyring holds the key Redis revoked, reading the keyrings with `gpg --show-keys` and no keyring of its own, so it still writes nothing (`FAIL` without `gpg`). Since FIX-W94-KEYRINGS (2026-12-25) the group `system` also checks that NodeSource's, PGDG's and Caddy's keyrings (`/etc/apt/keyrings/nodesource.gpg`, `pgdg.gpg`, `caddy.gpg`) each hold only the primary key whose fingerprint `provision-vm.sh`'s step `packages` pins for it (subkeys not counted), from its own copy of those fingerprints and of the key addresses (`VENDOR_KEYS`, `VENDOR_KEY_URLS`); such a `FAIL` names the keys found, or the missing file, and the runbook's `apt-signing-key.sh` line for that vendor's key (Security). Since FIX-W95-KEYRING-NITS (2026-12-26) each of the four keyrings, Redis's too, must also be dearmored, as `apt-signing-key.sh` writes it: an ASCII-armored copy of the right key is a `FAIL` naming the key found, that the file is ASCII-armored, and the item's line (Redis's one-off line or the vendor's `apt-signing-key.sh` line), the file being told armored by its armor header line, which `check-vm.sh` only reads; and a vendor of `VENDOR_KEYS` without a `VENDOR_KEY_URLS` address gives a `FAIL` naming the missing address and the check goes on, where it stopped there before under its `set -u`, with no later item and no total line |
| `repo:deploy/scripts/deploy.sh` | [[velexis-deploy]]: verify, snapshot, stage, migrate, report, switch, restart, [[automatic-rollback]], activate Caddy, prune |
| `repo:deploy/scripts/pack-release.sh` | Builds the [[release-folder]] in CI with `RELEASE.json`, [[sha256sums]] and `caddy/bin/caddy` |
| `repo:deploy/scripts/run-as.sh` | [[velexis-run]]: one-off command as a zone user, copying the installed unit's identity, env files and sandbox |
| `repo:deploy/scripts/healthcheck.sh` | [[on-vm-health-check]] (readiness, jobs, the OTA worker's oldest open case, disk, Redis memory, backup age, TLS expiry, [[payment-page-inventory]]) |
| `repo:deploy/scripts/alert.sh` | [[velexis-alert]]: `unit-failed <unit>` and `message <subject> <file>` over SMTP with curl (TLS required unless loopback) |
| `repo:deploy/scripts/backup.sh`, `repo:deploy/scripts/restore.sh` | [[backup-set]] with [[age-encryption]] to the [[off-site-bucket]]; restores, [[restore-drill]] |
| `repo:deploy/scripts/ship-logs.sh`, `repo:deploy/scripts/log-review.sh` | [[security-log-shipment]] and [[security-log-review]] |
| `repo:deploy/scripts/egress.sh`, `repo:deploy/egress/allowed-hosts.conf` | [[outbound-allow-list]] (nftables table `inet velexis_egress`) |
| `repo:deploy/scripts/dev-setup.sh` | [[dev-setup]] for development machines only |
| `repo:deploy/caddy/Caddyfile` | Hosts, snippets `(storefront)`, `(api_common)`, `(waf)`, `(waf_refusal_json)`, `(maintenance_page)`, `(api_unavailable)`, `(log_query_filter)`, `(log_request_fields)`, `(security_headers)`, `(request_id)` |
| `repo:deploy/caddy/waf/coraza.conf`, `repo:deploy/caddy/waf/exclusions.conf`, `repo:deploy/caddy/waf/logdata.conf` | [[coraza-waf]] engine settings, [[waf-exclusion|exclusions]], generated log data that never quotes a value |
| `repo:deploy/caddy/build/build-caddy.sh`, `repo:deploy/caddy/build/versions.env` | Reproducible [[velexis-caddy-build]] pinned by `CADDY_SHA256` |
| `repo:deploy/systemd` | Seven app units, timers, `velexis-alert@.service`, the [[caddy-drop-in]] |
| `repo:deploy/postgres/bootstrap.sql`, `repo:deploy/postgres/velexis.conf`, `repo:deploy/redis/velexis.conf` | Database, roles, privileges; tuning; Redis password, `noeviction`, AOF |
| `repo:deploy/env` | One template per [[env-file]] |
| `repo:deploy/journald/velexis.conf`, `repo:deploy/logrotate/velexis` | 4 GB / 30 days journal; weekly rotation of `/var/log/velexis/*.log` |
| `repo:deploy/demo-deployment.html` | Copy-paste demo guide for Codespaces / an Ubuntu computer (not production) |
| `repo:deploy/gcp-deployment/index.html` | Since X-077 (2026-12-28): the offline copy-paste guide for one Google Cloud Compute Engine VM in test mode, first a rehearsal VM, then the production VM, every command from Cloud Shell. Not installed: the owner opens it from disk by double-click. One self-contained file with the demo page's Content-Security-Policy; it loads nothing and stores nothing. Its inputs (domain, user names, Google Cloud, Backblaze B2, UptimeRobot, SMTP, Stripe test keys, Amadeus test access, the release tag and its commit) fill every box; each env file's lines go in through one setter that reads the values on stdin, with the shell history off; secret fields are masked, never exported and emptied when the page is left; the non-secret inputs export to a file and import back. PKFare stays off (its contact fields only), live mode is not covered. Its section "Not covered by this release, and open gaps" names the gaps G1 to G20; G1, G2, G19 and G20 are the owner's decisions, open. Facts it could not verify carry "Check on the rehearsal VM". Tested by `repo:tools/ci/gcp-deployment.test.mjs` (Testing) |
| `repo:deploy/gcp-deployment/gcp-minimal.html` | Since X-078 (2026-12-29): the offline copy-paste guide for a toy Google Cloud Compute Engine VM that the owner has already created, in test mode, to try the apps: sample OTAs, an Amadeus search in Amadeus's test environment and a booking paid with Stripe's test card `4242 4242 4242 4242`. Never for the production VM, which follows `index.html`. Not installed: the owner opens it from disk. It has the full guide's head up to the referrer meta (its title differs), Content-Security-Policy, setter `#tpl-setenv`, `envToken`, `shQuote`, fills and Copy code, byte for byte, and loads nothing and stores nothing. Its eight inputs (the repository address, the domain, the VM's IP, the owner's address for Let's Encrypt, the first platform admin's address, prefilled from it, and the OTA's Stripe test keys and webhook secret; the two secrets password fields, never saved and emptied when the page is left) fill the boxes, and its 18 boxes all run in the VM's SSH window: the code cloned and pinned to the page's last commit on `origin/HEAD`; `provision-vm.sh` in three `--steps` runs without the step `harden` (nor `ssh` or `egress`), so its lockout guard never runs; the release built and packed on the VM; one env box for eight files through the full guide's setter, with the shell history off; Mailpit v1.29.7, in the 1.29 minor that CI's tests use (`axllent/mailpit:v1.29`; its SHA-256 checked before the install, a unit without root rights on 127.0.0.1 only, `SMTP_URL=smtp://127.0.0.1:1025` in both backends), which catches every e-mail, read through Mailpit's API in the SSH window; and a hand-run `velexis-deploy` of a `cp -a` copy of the release. Three A records at the owner's registrar (`platform`, `*.platform`, `*.ota`) point to the VM's ephemeral IP, and only they change with it. Left out on purpose: a static IP, hardening and the SSH second factor, the outbound allow-list, backups, alerts, monitoring, log shipping, the Deploy workflow and release tags, a rehearsal VM and live mode. PKFare is not on the page until PBE-083, PBE-084 and PAD-018 are built (PBE-083 waits for PKFare's answer on the sandbox wallet; 2027-01-01: PBE-083 is built, merged in wave 99 on the WalletBalance answer written from PKFare's page by the owner's word of 2026-12-30, while the page's own sentence still says that it waits; PBE-084 and PAD-018 are not built, so PKFare stays off the page). Its source notes name files, never lines, so it has no line command. Mailpit on this VM and the build with the hand-run deploy are X-078's readings (1) and (2), Proposed (lead), made after the owner's answers of 2026-12-28, where the owner may change them: ADR-0025 item 7 ("no Mailpit") governs the production VM, and ADR-0023's rejected alternative "Build on the VM" is overridden for this toy VM only. Tested by `repo:tools/ci/gcp-minimal.test.mjs` (Testing) |

### Units, users and ports

| Unit | User | Runs | Port | MemoryMax | Heap flags | Restart order |
|---|---|---|---|---|---|---|
| `velexis-platform-worker` | `velexis-platform` | `platform-backend/dist/worker.js` | 3101 (health) | 512M | old 400, semi 1 | 1 |
| `velexis-ota-worker` | `velexis-ota` | `ota-backend/dist/worker.js` (+ `ota-worker.env`) | 4001 (health) | 512M | old 400, semi 1 | 2 |
| `velexis-platform-api` | `velexis-platform` | `platform-backend/dist/main.js` | 3100 | 768M | old 640, semi 16 | 3 |
| `velexis-ota-api` | `velexis-ota` | `ota-backend/dist/main.js` | 4000 | 768M | old 640, semi 32 | 4 |
| `velexis-portal` | `velexis-portal` | `platform/frontend/server.js` | 3000 | 512M | old 384, semi 1 | 5 |
| `velexis-platform-admin` | `velexis-platform-admin` | `platform/admin/server.js` | 3001 | 512M | old 384, semi 1 | 6 |
| `velexis-ota-admin` | `velexis-ota-admin` | `ota/admin/server.js` | 3002 | 512M | old 384, semi 1 | 7 |
| `caddy` (package unit + drop-in) | `caddy` | `/usr/bin/caddy` → `/usr/local/bin/caddy-velexis` | 80, 443 | — | — | reload/restart only when changed |

Workers restart first so new consumers run before new producers (ADR-0009). The storefront has no unit: Caddy serves
`/srv/velexis/current/storefront`.

## Data

The deploy owns no business tables, but it is the only writer of the migration ledgers and it feeds the platform's
mirror of tenant migrations.

```diagram
er-deploy-data
```

| Store | What deploy/ops touches | Who |
|---|---|---|
| `platform.schema_migrations`, `reference.schema_migrations` | [[migration-ledger]] rows per applied file (`id`, `checksum`, `phase`, `status`) | `migrate.js platform|reference` as `velexis_migrator` in a [[transient-unit]] |
| `tenant_<key>.schema_migrations` | the same per [[tenant-schema]] | [[tenant-fan-out]] (`SET LOCAL ROLE velexis_provisioner`) |
| `platform.tenant_schema_migrations`, `platform.tenants.schema_version` | mirror kept by the platform worker from the [[migration-report]] events | `velexis-run ota … tenants:report-migrations` → queue [[platform-tenant-events]] |
| `reference.*` | reference data reload when the datasets' checksum changes (`/var/lib/velexis/reference-data.sha256`) | `reference-data/dist/cli/load.js` as `velexis_platform_app` in a transient unit |
| Redis `tlsask:<host>` (60 s) | cache of **positive** [[tls-ask-endpoint]] answers only (value `1`); refusals sit in the API process's own LRU (10 000 hosts, 60 s) | platform API, asked by Caddy |
| `/var/lib/velexis/` | `deploy-history`, `caddy-dropin.sha256`, `migrate-<sha>.json`, `backup-last-success`, `healthcheck/`, `egress/`, `ship-logs/`, `log-review/`, `provision/`, `storage/` (OTA documents) | root scripts; `storage/` by `velexis-ota` |

**[[database-roles]]** (`repo:deploy/postgres/bootstrap.sql`): `velexis_migrator` owns the database, `platform` and
`reference`, is a member of `velexis_provisioner`, `lock_timeout 5s`; `velexis_provisioner` has `CREATE` on the
database and owns every `tenant_<key>`; `velexis_platform_app` gets DML on `platform` and `reference` through default
privileges; `velexis_ota_app` gets `SELECT` on `reference`, usage on `platform` (the grants of
`R__ota_read_access.sql`) and `search_path = pg_catalog`. Both app roles have
`idle_in_transaction_session_timeout = 60s`. PostgreSQL: `max_connections 100`, `shared_buffers 1.5GB`,
`max_locks_per_transaction 256`, slow statements ≥ 500 ms, never bound parameters.

**Redis**: loopback, `requirepass`, `maxmemory 512mb`, [[noeviction-policy]], AOF `everysec`, no RDB, `FLUSHALL` and
`DEBUG` disabled; every cache key needs a TTL; BullMQ prefix `vx`.

## Key flows

### Deploy workflow and activation

```diagram
seq-deploy-workflow
```

```diagram
seq-velexis-deploy
```

Points that matter for bugs:

- One-off DSNs never reach an app user: migrations and the reference loader run through `run_transient`
  (`systemd-run --pipe --wait --collect -p DynamicUser=yes -p SupplementaryGroups=velexis -p EnvironmentFile=…`).
- Any failure before the switch re-stages the running release's own units (`restore_running_system_files`).
- The tenant fan-out fails the deploy only when **more than** 10 % of the schemas failed (`migrate.js` exit 3). With
  fewer failures it exits 0, the deploy switches, and the failed schemas stay on the old version until the next
  deploy: read `failed[]` of `/var/log/velexis/migrate-<sha>.json` after every deploy.
- A release with the migration CLI must hold `migrations/platform`, `migrations/reference` and `migrations/tenant` (a
  symbolic link counts as missing): `velexis-deploy` refuses one that lacks a set (`release lacks migrations/<set>`)
  before anything changes, `pack-release.sh` fails on a missing set folder, and `migrate.js` exits 1 for a `--dir` that
  does not exist.
- Caddy is reloaded for a changed Caddyfile or WAF files, restarted (never both) for a changed build or
  [[caddy-drop-in]], and the restart is recorded in `/var/lib/velexis/caddy-dropin.sha256`.

### A storefront request at the edge

```diagram
seq-storefront-request
```

| Host / path | WAF mode | Body limit | Error page |
|---|---|---|---|
| storefront `/api/*`, `/checkout/*` | blocking `{$VELEXIS_WAF_ENGINE:On}` | 256 KB (`/api`), WAF 256 KiB | JSON envelope on `/api`, text on `/checkout` |
| other storefront paths | DetectionOnly | WAF 256 KiB | storefront `404.html` |
| `api.ota.example.com` | blocking | 1 MB (1100 KiB for `POST /v1/console/settings/assets`), WAF 1200 KiB | JSON `FORBIDDEN` / `INVALID_REQUEST` / `SERVICE_UNAVAILABLE` |
| `api.platform.example.com` | DetectionOnly | 1 MB | JSON `SERVICE_UNAVAILABLE` |
| portal, platform admin | DetectionOnly | 5 MB | maintenance page |
| OTA admin | DetectionOnly | 10 MB | maintenance page |
| `/webhooks/stripe/…` on `api.ota.example.com` | detection only (rule 10001) | 1 MB | — |

Core Rule Set v4 at paranoia level 1, anomaly threshold 5, request rules + RESPONSE-980 only, responses not inspected;
1000+ arguments → 400, arguments above 128 KiB → 413.

### Backup, health check and security logs

```diagram
seq-backup
```

```diagram
seq-healthcheck
```

```diagram
seq-security-logs
```

## Lifecycles

```diagram
release-states
```

```diagram
unit-states
```

```diagram
healthcheck-states
```

```diagram
fanout-states
```

```diagram
backup-set-states
```

```diagram
caddy-dropin-states
```

```diagram
waf-mode-states
```

```diagram
egress-states
```

```diagram
aide-baseline-states
```

## Integrations

| With | How | Contract / file |
|---|---|---|
| [[app:platform-api]] | Proxy for `api.platform.example.com`; [[on-demand-tls]] asks `GET /internal/tls/ask?domain=` (200 with no body for a provisioning/active/suspended tenant sub-domain, or a verified custom storefront domain of an active tenant whose plan has `customDomains > 0` while the `custom_domains` switch is on; anything else, malformed input included, `404`) | `repo:platform/backend/src/domains/tls-ask.service.ts` |
| [[app:ota-api]] | Proxy for `api.ota.example.com` and storefront `/api/*` with the [[edge-secret]] (`X-Velexis-Edge`) and `X-Velexis-Host`; deploy publishes the fan-out report with `dist/cli.js tenants:report-migrations` | `repo:ota/backend/src/cli.ts` |
| [[app:storefront]] | Static files; daily [[payment-page-inventory]] check of `checkout/pay-card.html` and `checkout/pay-airline.html` | `storefront/payment-page-inventory.json` of the release |
| [[app:packages]] | `@velexis/db` migration CLI and `@velexis/reference-data` loader inside the release | `repo:packages/db/src/migrate/ledger.ts` |
| Let's Encrypt / ZeroSSL | ACME for named hosts and on-demand storefronts (~50 new certs/week/domain limit) | Caddyfile global options |
| SMTP relay | `velexis-alert` (`alert.env`), app mails (`SMTP_URL`) on port 465 | `repo:deploy/env/alert.env.example` |
| Off-site bucket (S3-compatible, other provider) | `rclone copy --immutable`, object lock, lifecycle `daily/` 14 d, `monthly/` 186 d, `logs/` 400 d. Since X-077 (2026-12-28) the Google Cloud guide sets it up on Backblaze B2 (its S3-compatible API), where two of the guide's open gaps touch retention, both the owner's decisions, not settled: the VM's key has `writeFiles`, which can hide any file, and the lifecycle rules delete a hidden version a day later once its 14-day lock has ended, so root on the VM can get `monthly/` sets and `logs/` files older than 14 days deleted, and the runbook's "A root compromise of the VM can therefore not destroy the off-site copies" (`repo:docs/mvp/deployment-single-vm.md#L394`) does not hold on B2 (G19); and `logs/`' 12-month lock: B2 locks by a bucket-wide default, not per prefix, and Ubuntu 24.04's rclone 1.60.1 drops the lock headers on any provider, so the guide leaves `SECURITY_LOG_LOCK_DAYS` unset and `logs/` gets the bucket's 14 days (G1). Both are to be checked on the rehearsal VM | `repo:deploy/env/backup.env.example` |
| GitHub Actions | Deploy key over SSH (`DEPLOY_*` secrets), actions pinned to full SHAs ([[action-pinning]]) | `repo:.github/workflows/deploy.yml` |
| External uptime monitor | `https://api.platform.example.com/health/live`, `https://api.ota.example.com/health/live`, portal `/`, `https://demo.ota.example.com/` every minute. Since X-077 (2026-12-28) the Google Cloud guide sets the four up in UptimeRobot, whose free plan checks every 5 minutes, so X-029's alert within 3 minutes is not met on it; the paid 60-second plan meets it (the guide's gap G13, the owner's choice of plan, to be checked on the rehearsal VM) | deployment guide §13 |

## Security

- **[[trust-zone]] users** (ADR-0026): five no-shell users, group `velexis` only for reading releases,
  `ProtectProc=invisible`, `InaccessiblePaths=` for other zones' env files and keys (defence in depth).
- **[[unit-sandboxing]]**: `ProtectSystem=strict`, `PrivateTmp`, `PrivateDevices`, no capabilities,
  `SystemCallFilter=@system-service ~@privileged`, `MemoryMax`, `LimitCORE=0`; `systemd-analyze security` ≤ 2.0
  enforced in CI (app units 1.4, `velexis-alert@` 1.7).
- **Secrets**: [[env-file]]s read by systemd only; [[kek|master key]] and [[api-key-pepper]] as identical 0400 copies
  in both backend key folders; the [[edge-secret]] in `caddy.env` and `ota-backend.env`; Caddy runs without
  `--environ` so it never prints its environment. Backups encrypt `/etc/velexis` to a separate config age key.
- **SSH**: keys only, `AllowUsers <admin> deploy`, `MaxAuthTries 3`, fail2ban, [[ssh-second-factor]] for the admin;
  the [[deploy-user]] has `restrict`, no TTY, sudo for `velexis-deploy` only.
- **Network**: ufw inbound 22/80/443; [[outbound-allow-list]] with `policy drop` and logged refusals
  (`VELEXIS-EGRESS-DENY`); [[caddy-admin-socket]] instead of TCP 2019.
- **Edge**: [[coraza-waf]] with [[owasp-core-rule-set]], HSTS, strict storefront CSP, `/internal/*` and private
  `/health/*` → 404, client copies of edge headers removed, [[log-query-filter]] on access, error and WAF logs.
  The `(security_headers)` and `(storefront_headers)` snippets set `Referrer-Policy: strict-origin-when-cross-origin`
  only as a default (`?Referrer-Policy`): an app's own policy reaches the browser (the portal's `no-referrer` on token
  pages and `strict-origin` on the console hand-off, the platform admin's `same-origin`, the APIs' helmet values, the
  OTA API's own on a storefront's `/api/*`, helmet's `strict-origin-when-cross-origin` today), and only
  answers without one (Caddy's error pages, the maintenance page, the 404s, WAF refusals) get Caddy's value
  (`repo:deploy/caddy/Caddyfile#L147`).
- **Integrity and audit**: [[aide]] daily, [[auditd]] watches (`velexis-keys`, `velexis-aide`, `caddy-config`,
  `caddy-binary` …), [[security-log-shipment]] off the VM with 12-month object lock, [[security-log-review]] hourly.
  Since X-077 (2026-12-28), open: on Backblaze B2, where the Google Cloud guide puts the bucket, the 12-month lock
  cannot be had in this release (Integrations; the guide's gap G1, the owner's decision, to be checked on the rehearsal
  VM).
- **Host**: swap off and core dumps off (card data in memory must never reach disk), UTC with chrony,
  `unattended-upgrades` without reboots.
- **PCI**: the whole VM is the [[cardholder-data-environment]]; the [[pci-evidence-pack]]
  (`repo:ota/docs/pci/README.md`) maps controls to this folder. Live [[airline-card]] payments stay off
  (`AIRLINE_CARD_ENABLED=false`) until `repo:ota/docs/runbooks/airline-card-go-live.md` is signed off; since
  2026-12-19 its §2.1 also holds a condition to settle before then: how an offer that a Velexis price rule adjusted
  (OBE-192) is paid by airline card (the owner's answer "Decide before go-live (Recommended)").
- **Vendor packages** (ADR-0007): the step `packages` of `provision-vm.sh` adds the apt repositories of Node.js
  (NodeSource), PostgreSQL (PGDG), Redis (packages.redis.io, pinned to 7.4) and Caddy (pinned to 2.8), each source
  naming its own keyring in `/etc/apt/keyrings/` with `signed-by=`, and the steps `node`, `postgres`, `redis` and
  `caddy` install the packages from them. Redis replaced the key that signs packages.redis.io on 2026-12-16
  and revoked the old one (fingerprint `54318FA4052D1E61A6B6F7BB5F4349D6BF53AA0C`, downloaded from
  `https://packages.redis.io/gpg`, an address that now answers `403` and so failed CI's Local development setup job on
  2026-12-18). Since FIX-W89-REDIS-KEY (2026-12-18; the owner's go for wave 89, which was also the owner's yes under
  ruling G5 for that job's one line of `ci.yml`) the step, the `dev-setup` job and box B2 of the demo page take Redis's
  key from `https://packages.redis.io/keys/deb` through `repo:deploy/scripts/apt-signing-key.sh`, which writes
  `/etc/apt/keyrings/redis.gpg` only when the downloaded key has the fingerprint
  `7D18B3118601AE8E7164060C1DAFBC586C45B649` (Redis's APT page) and otherwise stops the run, naming both fingerprints;
  the job passed again with it on the merged tree. The NodeSource, PGDG and Caddy keys are still taken as downloaded
  (2026-12-24: no longer; below).
  Open, and not answered here: what a machine set up before 2026-12-16, which holds the revoked key, must do beyond
  what Redis's page says (on such a VM the step `packages` stops at its first `apt-get update`, before it writes the
  new key; the lead proposes a one-off `apt-signing-key.sh` line before `--steps packages`, which is not decided);
  whether the other three vendors' keys get the same check; and whether [[check-vm]] checks the Redis keyring and the
  absence of the revoked key (it checks no apt keyring today). 2026-12-24: all three are answered and built. The owner
  chose "(i) One-off runbook line (Recommended)" for such a machine and, with the go for wave 93
  ("Go: fixes, then what frees (Recommended)"), the pack "Deploy keys (about 3 h)", which was also the owner's yes under
  ruling G5 for one more line of `ci.yml`'s `dev-setup` job; FIX-W93-DEPLOY-KEYS (`68690f54`, a fix task without a plan
  block) built them. The runbook `repo:docs/mvp/deployment-single-vm.md` (§ Redis 7.4) now holds that one-off line:
  before its next run of the step `packages`, such a VM writes Redis's new key once by hand, as root, with
  `apt-signing-key.sh` from a `deploy/` folder that holds it (the active release's, or a newer commit's copied as §3
  step 4 copies it); the line also repairs a keyring the old download line left empty after the `403`, and a refusal
  changes nothing. The step `packages` takes NodeSource's, PGDG's and Caddy's keys through the same script, each with
  the fingerprint written at its call, and the `dev-setup` job and box B2 PGDG's too: PGDG's is the one PostgreSQL's
  download page for Ubuntu prints, Caddy's ends in the key id that Cloudsmith's setup page names, and NodeSource's is
  the key its address served on 2026-12-24, since NodeSource publishes no fingerprint, so that check proves only that
  the key is still that one (the runbook's table lists the four keys, and what to do when a vendor replaces its key;
  2026-12-25: the owner keeps NodeSource's pin as built, "(a) Keep the pin (Recommended)").
  [[check-vm]]'s group `system` checks that `/etc/apt/keyrings/redis.gpg` holds only Redis's signing key and that no apt
  keyring holds the revoked one (the files of `/usr/share/keyrings/`, `/etc/apt/keyrings/` and
  `/etc/apt/trusted.gpg.d/`, and `/etc/apt/trusted.gpg`, where Redis's APT page looks), naming the keys or files it
  finds and the one-off line; it does not check NodeSource's, PGDG's or Caddy's keyrings, an open follow-up (2026-12-25:
  it does since FIX-W94-KEYRINGS, below). The task's
  choices (one task for the three points; the fingerprint at each call site with the line counts of `ci.yml` and
  `provision-vm.sh` kept; the fixtures' names; NodeSource's pin; the check in the group `system` over those four places,
  read by `gpg` with no keyring; the `FAIL` lines naming the one-off line (2026-12-25: Redis's; the other three
  keyrings' name the vendor's line, below); the test's stand-in `gpg`; box B2's and the runbook's words) are Proposed
  (lead), made after the owner's go for wave 93 and named in the wave's report, where the owner may change it. 2026-12-25: accepted with the owner's go for wave 94; NodeSource's pin is now
  the owner's own keep, "(a) Keep the pin (Recommended)", and the check of Redis's keyring alone stays this task's
  scope, the other three keyrings being FIX-W94-KEYRINGS's (below).
  2026-12-25: with the go for wave 94 ("Go: fixes, then what frees (Recommended)") the owner picked the pack
  "Keyring checks (0.5–1 h)", and FIX-W94-KEYRINGS (`e78eddd4`, a fix task without a plan block) built it:
  [[check-vm]]'s group `system` also checks, after Redis's two items and with `gpg --show-keys` and no keyring of its
  own, that `/etc/apt/keyrings/nodesource.gpg`, `pgdg.gpg` and `caddy.gpg` each hold only the primary key whose
  fingerprint the step `packages` pins for it (subkeys not counted, as for Redis's). Such a `FAIL` names the keys
  found ("no key" for an empty file), or the missing file, and the runbook's line for a vendor's key (§ Redis 7.4),
  `sudo bash /srv/velexis/current/deploy/scripts/apt-signing-key.sh <key address> <fingerprint> <keyring>` with that
  vendor's values, to run as root from a `deploy/` folder that holds `apt-signing-key.sh`, then
  `check-vm.sh --only system`: while a keyring does not hold its vendor's key, `apt-get update` refuses that vendor's
  repository, and the step `packages` stops at its first `apt-get update`, before its key calls, as for Redis's key.
  The task's first review found that the way out its draft named, `provision-vm.sh --steps packages`, stops there on
  such a VM, and the lead's ruling 15 took the vendor's own `apt-signing-key.sh` line instead. `check-vm.sh` keeps the
  three fingerprints and the three key addresses side by side (`VENDOR_KEYS`, `VENDOR_KEY_URLS`), so a new key or
  address changes there too, and section 12 of `check-vm.test.sh` checks both against `provision-vm.sh`'s calls;
  `provision-vm.sh`'s comment on NodeSource's pin now speaks of "the fingerprint of the key its address served on
  2026-12-24", where it said "the fingerprint it served" (the pin itself unchanged). Redis's check is unchanged. The task's choices (Redis's form for the three
  vendors, primary keys only; section 12's form, which reads the pins and addresses from `provision-vm.sh`; the
  comment's words; the reason worded for a keyring that does not hold its vendor's key; the runbook's sentences, the
  one on the three addresses in `check-vm.sh` among them; the lead's ruling 15 on the way out; the root VM test run
  on the wave's throwaway machine, the lead's ruling 5) are Proposed (lead), made after the owner's go for wave 94 and
  named in the wave's report, where the owner may change it. 2026-12-26: accepted with the owner's go for wave 95,
  except where its pick "Keyring nits (0.5–1.5 h)" changed them in FIX-W95-KEYRING-NITS (`df92d8dc`, below): section
  12's first comment and the test header's item 12 are reworded, and of the runbook's sentences its `system` row is
  extended and the first sentence of its vendors' paragraph, of wave 93, became two; the lead's ruling 15 stands as it
  was. Open, and not answered here: the armored-file case;
  NodeSource's unpublished fingerprint (once its keyring holds a new key, `check-vm.sh` reports `FAIL` until both pins
  change); that `apt-get update` refuses a repository whose keyring lacks its key and that the vendor's line repairs
  it, which rest on the code's order and on the runbook's statement for Redis's key until a VM shows them; the first
  real NodeSource and Caddy downloads through the script on a VM (X-020's human steps); and GitHub's "VM check test"
  job after the wave, the second proof of section 12. 2026-12-26: the armored-file case is done in FIX-W95-KEYRING-NITS
  (`df92d8dc`, below), by the owner's pick "Keyring nits (0.5–1.5 h)" (how apt reads such a file stays open), and
  GitHub's "VM check test" job of CI run 51845752819 on `8d6e9cca`, wave 94's head, passed: section 12's 20 checks,
  each PASS, among 479 PASS lines and no FAIL line, with the real-sshd checks that the merge's local run lacked.
  NodeSource's unpublished fingerprint, what a VM shows first and the first real downloads stay open.
  2026-12-26: with the go for wave 95 ("Go: fixes, then what frees (Recommended)") the owner picked the pack "Keyring
  nits (0.5–1.5 h)", and FIX-W95-KEYRING-NITS (`df92d8dc`, a fix task without a plan block) built it: the armored-file
  case, and FIX-W94-KEYRINGS's second review's four nits and its audit's two. [[check-vm]]'s group `system` refuses an
  ASCII-armored copy of the right key under any of the four keyrings' names, Redis's too: `gpg --show-keys` reads such
  a file as that key, but `apt-signing-key.sh` writes every keyring dearmored, so the `FAIL` names the key found, says
  that the file is ASCII-armored, not dearmored as `apt-signing-key.sh` writes it, and gives the item's line (Redis's
  one-off line, or the vendor's line with its address, fingerprint and keyring). It tells the file by its armor header
  line and only reads it; the PASS lines and every other `FAIL` are unchanged. A vendor of `VENDOR_KEYS` without a
  `VENDOR_KEY_URLS` address now gives one `FAIL` naming the missing address, and the check goes on, where before it
  stopped there under its `set -u`, with no later item and no total line. `provision-vm.sh`'s step `node`, when
  NodeSource's keyring is missing or empty, now says to run the step `packages` first on a new VM and, on a
  provisioned VM, the runbook's line for a vendor's key with NodeSource's address and fingerprint copied from its
  call: its old "run the step packages first" was untrue on a provisioned VM that lost the keyring, since the step
  `packages` stops at its first `apt-get update` (the lead's ruling 15 of wave 94), and the step's test in
  `check-vm.test.sh` (X-047 AC4) now builds the expected refusal from that call. Section 13 of `check-vm.test.sh`
  holds the 7 new checks (each of the four keyrings holding its own committed key as the armored file of
  `tools/ci/fixtures`; three copies of `check-vm.sh`, each without one vendor's address, `check-vm.sh` itself
  unchanged); section 12's first comment and the header's item 12 are reworded; the runbook's `system` row and the
  first sentence of its vendors' paragraph, and `repo:deploy/README.md`'s rows of `apt-signing-key.sh` and of the
  test, follow. By the lead's ruling 5 of wave 95 the builder, the reviewer, the integrator and the auditor ran
  `check-vm.test.sh` as root on the wave's machine, all but step 6's real-sshd checks: 479 PASS and 0 FAIL at the
  merge, with no user, group or file left behind; GitHub's "VM check test" job on the wave's head is the second proof
  of section 13 (2026-12-27: the job of CI run 51987294923 on `2236e37a`, wave 95's head, passed: section 13's 7 checks, each PASS, among 486 PASS lines and no FAIL line, with the real-sshd checks that the merge's local run lacked). The task's choices (the armored refusal for all four keyrings through one helper; the armor header
  line anywhere in the file, checked only when the fingerprint is the right one; one `FAIL` per vendor without an
  address, then on; the guard's test on a copy of `check-vm.sh`, with no test-only hook; section 13 with its own tags
  and header item; the step `node`'s refusal with the full vendor's line copied from its call, tied to the call by the
  test; the runbook's `system` row and the deploy README's test row changed beyond the pack's two doc lines; the
  runbook's sentence made two; the "used by" words; the root VM test run on the wave's machine, the lead's ruling 5 of
  wave 95) are Proposed (lead), made after the owner's go for wave 95 and named in the wave's report, where the owner
  may change it. 2026-12-27: accepted with the owner's go for wave 96. Open, and not answered here: how apt reads an ASCII-armored file under a `.gpg` name (not shown; the
  check refuses it because the step `packages` writes every keyring dearmored); NodeSource's unpublished fingerprint
  (a rotation now changes its call, `VENDOR_KEYS` and the step `node`'s refusal, which the tests tie to the call);
  what a VM shows first; the first real NodeSource and Caddy downloads; and the audit's two nits (the refusal's
  "missing or empty" is tested for a missing keyring only; the test header's item 11 keeps the loose wording that item
  12 lost).
  The fix's nine defaults (download the key and check its
  fingerprint, the fingerprint written at each call site, one shared script with a test of two committed public keys,
  the docs' wording for machines set up before 2026-12-16, strict input, a subkey not refused, the keyring written only
  after the check, box B2's first line and its stop on a refusal, the whole script run as root) are Proposed (lead),
  made after the owner's go for wave 89 and named in the wave's report, where the owner may change it. 2026-12-19:
  accepted with the owner's go for wave 90 (the lead's option for such a machine is not among them and stays a proposal,
  not decided). 2026-12-24: the owner decided it, "(i) One-off runbook line (Recommended)", and FIX-W93-DEPLOY-KEYS
  built it (above).

## Configuration

| File | Key variables (names only) |
|---|---|
| `platform-backend.env` | `APP_ENV`, `TRUST_PROXY`, `DATABASE_URL`, `REDIS_URL`, `PLATFORM_BFF_KEY`, `MASTER_KEY_DIR`, `MASTER_KEY_CURRENT`, `API_KEY_PEPPER_FILE`, `JWT_PRIVATE_KEY_FILE`, `SMTP_URL`, `MAIL_FROM`, `OPS_ALERT_EMAIL`, `PUBLIC_*_URL`, `STOREFRONT_BASE_DOMAIN`, `STOREFRONT_IPV4/IPV6`, `DNS_RESOLVERS`, `STRIPE_*`, `AMADEUS_BASE_URL_TEST/LIVE`, `MAX_TENANTS_PER_ACCOUNT`, `FEATURE_*`; `STORAGE_DRIVER`, `STORAGE_DIR` and `SENTRY_DSN`, which the platform backend never reads, left the template (KI-043, KI-044); a VM's leftover lines for them are passed on by systemd and ignored |
| `ota-backend.env` (+ `ota-worker.env`: `DATABASE_PROVISIONER_URL`) | `DATABASE_URL`, `REDIS_URL`, key files, `DOCUMENT_URL_KEY_FILE`, `SMTP_URL`, `PUBLIC_OTA_API_URL`, `OTA_ADMIN_SERVICE_KEY`, `PLATFORM_ADMIN_SERVICE_KEY` (OBE-196, the support interface; the same value as `platform-admin.env`), `VELEXIS_EDGE_SECRET`, `STRIPE_*_TEST/LIVE`, webhook secrets, `AMADEUS_BASE_URL_*`, `PKFARE_BASE_URL_*` (since OBE-159, left empty: the host of Velexis's PKFare account serves, then PKFare's official host), `PKFARE_CONTACT_EMAIL` and `PKFARE_CONTACT_PHONE` (since OBE-169, 2026-12-22: Velexis's contact of every PKFare order, empty in the template; a VM provisioned before needs both lines before the next deploy, an empty value being fine while PKFare is off, and both must hold Velexis's contact before PKFare is switched on, since without them every PKFare checkout answers `424 SUPPLIER_NOT_CONFIGURED`; 2026-12-24: the owner sets both, by "I do both (Recommended)"), `AIRLINE_CARD_ENABLED`, `STORAGE_DRIVER` (`local`; the configuration check refuses any other value, `s3` included), `STORAGE_DIR`; no `SENTRY_DSN` (the backend reads none, KI-043) |
| `platform-frontend.env`, `platform-admin.env`, `ota-admin.env` | `APP_ENV`, `PUBLIC_*_URL`, `PLATFORM_API_URL` + `PLATFORM_BFF_KEY` or `OTA_API_URL` + `OTA_ADMIN_SERVICE_KEY`; `platform-admin.env` also holds `PLATFORM_ADMIN_SERVICE_KEY` since OBE-196 (the same value as `ota-backend.env`; the platform admin reads it once PAD-022 lands) |
| `caddy.env` | `PLATFORM_BASE_DOMAIN`, `STOREFRONT_BASE_DOMAIN`, `ACME_EMAIL`, `VELEXIS_EDGE_SECRET`, optional `VELEXIS_WAF_ENGINE=DetectionOnly` |
| `migrator.env`, `reference-loader.env` | `DATABASE_MIGRATOR_URL`, `MIGRATE_TENANT_CONCURRENCY` (4), `MIGRATE_TENANT_MAX_FAILURE_RATIO` (0.1); `DATABASE_URL` |
| `backup.env` | `BACKUP_DIR`, `AGE_RECIPIENTS_FILE`, `AGE_CONFIG_RECIPIENTS_FILE`, `RCLONE_CONFIG`, `RCLONE_REMOTE`, `RETENTION_LOCAL_DAYS`, `PG_DATABASE`, `REDIS_AOF_DIR`, `REDIS_PASSWORD`, `STORAGE_DIR`, `BACKUP_MARKER_FILE`, optional `SECURITY_LOG_LOCK_DAYS` |
| `alert.env` | `ALERT_SMTP_URL`, `ALERT_SMTP_USER`, `ALERT_SMTP_PASSWORD`, `ALERT_SMTP_TLS`, `ALERT_FROM`, `ALERT_TO`, `ALERT_HOST_LABEL` |
| `healthcheck.env` (optional) | `HEALTHCHECK_STOREFRONT_HOST` (default `demo.<STOREFRONT_BASE_DOMAIN>`), `HEALTHCHECK_PAGES` (`payment` or `all`) |
| provision-vm.sh environment | `ADMIN_USER`, `ADMIN_MFA` (`fido2`/`totp`), `DEPLOY_SSH_PUBKEY_FILE`, `CADDY_BINARY`, `SSH_ALLOW_FROM`, `NODE_MAJOR` (24), `NEW_MASTER_KEY` |

`@@NAME@@` values are generated by `provision-vm.sh`; `CHANGE_ME` values are yours. `velexis-deploy` refuses a release
whose templates name a variable the VM's file lacks, and while any assignment systemd reads (indented, with blanks
around `=`, continued or quoted over lines) still holds `CHANGE_ME` (named as `file:VARIABLE`, never the value;
comments, indented ones included, do not count); `check-vm.sh --only envfiles` reports `FAIL` for the same
values and `provision-vm.sh --steps envfiles` lists them. A placeholder host without `CHANGE_ME` (such as
`ALERT_SMTP_URL=smtps://smtp.example.com:465`) still passes both.
Error tracking is not implemented yet (M6): neither backend reads `SENTRY_DSN` and their templates no longer list it; the three Next.js templates keep it, validated only, with no client, so it stays empty.

## Testing

| Test | Where | CI job |
|---|---|---|
| `deploy.test.sh` (fake systemctl, fake apps, fake Caddy builds and drop-ins) | `repo:deploy/scripts/test/deploy.test.sh` | Deploy files |
| `healthcheck.test.sh` | `repo:deploy/scripts/test/healthcheck.test.sh` | Deploy files |
| `ship-logs.test.sh`, `log-review.test.sh` | `repo:deploy/scripts/test/ship-logs.test.sh`, `repo:deploy/scripts/test/log-review.test.sh` | Deploy files |
| Caddy build + `caddy-smoke.sh` | `repo:deploy/caddy/test/caddy-smoke.sh` | Deploy files |
| `units-smoke.sh` (real units under systemd, user boundary, alert to Mailpit, egress table in a netns) | `repo:deploy/systemd/test/units-smoke.sh` | systemd units smoke test |
| `check-vm.test.sh` (real sshd, real nft; since FIX-W93-DEPLOY-KEYS, 2026-12-24, `gpg` too: section 11's 13 checks of Redis's apt keyring and of the revoked key in each place Redis's APT page searches, with a stand-in `gpg` that only shows keys; since FIX-W94-KEYRINGS, 2026-12-25, section 12's 20 checks of NodeSource's, PGDG's and Caddy's keyrings: the four calls of the step `packages` read from `provision-vm.sh` (NodeSource, PGDG, Redis, Caddy, in that order) and each vendor's committed key, dearmored as its healthy keyring, with the fingerprint of its call; `check-vm.sh --only system` passing the three on a healthy VM; and per keyring another vendor's key, its key and another, an empty file, no file and two stand-ins one digit away, each `FAIL` line ending in the vendor's `apt-signing-key.sh` line with the address and the fingerprint read from `provision-vm.sh`; by the lead's ruling 5 of wave 94 it ran as root on the wave's throwaway machine, all but step 6's real-sshd checks (no sshd there), 472 PASS and 0 FAIL at the merge, with no user, group or file left behind, and GitHub's job after the wave is the second proof (2026-12-26: GitHub's job of CI run 51845752819 on `8d6e9cca` passed, section 12's 20 checks among 479 PASS lines and no FAIL, with the real-sshd checks); since FIX-W95-KEYRING-NITS, 2026-12-26, section 13's 7 checks: each of the four keyrings holding its own committed key as the ASCII-armored file of `tools/ci/fixtures` (`FAIL` ending in the key found, "ASCII-armored" and the item's line), and three copies of `check-vm.sh`, each without one vendor's `VENDOR_KEY_URLS` address (that vendor's `FAIL`, the other items and the total line); by the lead's ruling 5 of wave 95 it ran as root on the wave's machine again, all but step 6's real-sshd checks, 479 PASS and 0 FAIL at the merge, with no user, group or file left behind, and GitHub's job on the wave's head is the second proof (2026-12-27: GitHub's job of CI run 51987294923 on `2236e37a` passed, section 13's 7 checks among 486 PASS lines and no FAIL, with the real-sshd checks)) | `repo:deploy/scripts/test/check-vm.test.sh` | VM check test |
| `backup-restore.test.sh` | `repo:deploy/scripts/test/backup-restore.test.sh` | Integration tests (its last step installs age, rclone and zstd from apt, KI-040) |
| dev-setup twice on a clean runner | `repo:deploy/scripts/dev-setup.sh` | Local development setup |
| Release dry run | `repo:deploy/scripts/pack-release.sh` | Build and test |
| Unit heap flags | `repo:tools/perf/unit-node-options.test.mjs` | Build and test |
| `apt-signing-key.sh` (FIX-W89-REDIS-KEY): a stand-in `curl` serves two committed public keys, no network or root; Redis's key accepted, another key, the revoked fingerprint, two keys, an answer that is no key, a failed download and bad input refused with the keyring unchanged; the three call sites and both runbooks checked; no tracked file but the plans' records downloads from the revoked key's address, a search of the whole tree that since FIX-W90-GREP-BUFFER (2026-12-19) reads up to 64 MiB of `git grep`'s output, since the built guidebook is one line of about 5 MB, and names a spawn error (the size and the assertion are Proposed (lead), made after the owner's go for wave 90 and named in the wave's report, where the owner may change it; 2026-12-21: accepted with the owner's go for wave 91). Since FIX-W93-DEPLOY-KEYS (2026-12-24) five committed public keys, with copies of what NodeSource's, PGDG's and Caddy's addresses served on 2026-12-24, and 18 cases: each vendor's key accepted, subkeys and all, the next vendor's key and Redis's refused at its address, its fingerprint with the first or last digit changed or a subkey's refused; the four calls of the step `packages`, each before the source line that names its keyring, PGDG's call in the `dev-setup` job and box B2, the VM runbook's table and its one-off line; and no tracked file but the plans' records pipes a downloaded key into `gpg --dearmor` | `repo:tools/ci/apt-signing-key.test.mjs` (needs `gpg`) | Build and test |
| The Google Cloud deployment guide (X-077, 2026-12-28): static checks S1 to S27 (the page the only tracked file of its folder; since X-078 (2026-12-29) the page and `gcp-minimal.html` exactly the two files of its folder, on disk and in `git ls-files`, a third file failing; it loads and stores nothing, with the demo page's Content-Security-Policy; every env-file block against its template in `deploy/env/`, test mode enforced; every cited path, its line or range within the file and its piece in the file, `--steps` and `--only` value, `velexis-*` command and unit against the repository; the hosts against the Caddyfile, the monitor URLs against the runbook, the SMTP lines against the allow-list; how each box guards a secret: the history off, the echo off, nothing on the screen; no secret in the export), runtime checks R1 to R6 in `node:vm`, `bash` and a pty (the page's logic with an empty global object; the setter of `#tpl-setenv` on rendered copies of the templates; every box that writes under `/etc/velexis/` pasted into an interactive `bash`, its values read back as systemd and bash read them, with no value in the shell history or any argv; boxes pasted too early or at another box's prompt; the export and import), and 100 mutations of a scratch copy of the page, each giving exactly its problem; ten tests of its line command (`node tools/ci/gcp-deployment.test.mjs --refs [--fix [--dry-run]]`, which checks and moves the page's line numbers and is never a CI step); 133 tests, about 75 s; needs `git`, `bash`, `awk` and `script` (util-linux), never root or the network | `repo:tools/ci/gcp-deployment.test.mjs` | Build and test |
| The minimal toy-VM Google Cloud guide (X-078, 2026-12-29): one named test per acceptance item AC1 to AC9 of X-078 (the tenth is the owner's human step), each problem naming its item, with its own small reader of the boxes' shell commands (split at `;`, `&&`, `||`, `|` and a lone `&` outside quotes, whatever form of `sudo` comes first): exactly the two files of the folder; the full guide's head up to the referrer meta and its Content-Security-Policy byte for byte, nothing loaded or stored, no injected code or inline handler, links only to `#id` or allowed vendor pages, the two secret fields password inputs without autofill, emptied on `pagehide`; the `provision-vm.sh --steps` lists against its `ALL_STEPS` (never `harden`, `ssh` or `egress`; together every step but `harden` and `summary`, in order); every env line against `deploy/env/*.env.example` (no generated `@@…@@` line, every `CHANGE_ME` line set) and the full guide's setter, `envToken` and `shQuote` byte for byte; the input patterns against both backends' `config.ts`, the two `MAIL_FROM` values against each `MAIL_FROM_PATTERN`, no operator input; `cp -a`, never `mv`, and the order of the steps; Mailpit's one pinned release of CI's `axllent/mailpit` minor, its SHA-256 checked before the install, its unit on 127.0.0.1 and not root, `SMTP_URL` on its SMTP address; no secret-shaped value, foreign host or address, Node.js major, line number, card number but Stripe's test card, GitHub owner or personal name; every cited path and the PKFare line. Then 172 mutations of a scratch copy of the page or of a repository file it reads, each failing its own item by name; 185 tests, about 20 s; needs only `git`, never root or the network; no line command, since the page cites files, never lines | `repo:tools/ci/gcp-minimal.test.mjs` | Build and test |

## Where to change things

| To change … | Look at |
|---|---|
| A public host, header, CSP, body limit, proxy target | `repo:deploy/caddy/Caddyfile` (then `caddy-smoke.sh`) |
| A WAF false positive | `repo:deploy/caddy/waf/exclusions.conf` (+ the request in `repo:deploy/caddy/test/caddy-smoke.sh`) |
| WAF engine settings, argument and body limits | `repo:deploy/caddy/waf/coraza.conf` |
| Caddy, Coraza or CRS versions | `repo:deploy/caddy/build/versions.env` (new `CADDY_SHA256`), `repo:deploy/caddy/build/build-caddy.sh` |
| Which URL query values are scrubbed from logs | `(log_query_filter)` in `repo:deploy/caddy/Caddyfile` |
| Deploy order, health timeout, rollback, pruning, Caddy activation | `repo:deploy/scripts/deploy.sh` (+ `repo:deploy/scripts/test/deploy.test.sh`) |
| What goes into a release | `repo:deploy/scripts/pack-release.sh` |
| The pipeline (refs, approval, e2e gate, smoke check) | `repo:.github/workflows/deploy.yml` (owner only; agents never edit workflows to pass) |
| CI jobs | `repo:.github/workflows/ci.yml`, `repo:tools/ci/README.md` |
| E2E schedule and projects | `repo:.github/workflows/e2e.yml`, `repo:tools/e2e/README.md` |
| A unit's memory, heap, sandbox, env files, port | `repo:deploy/systemd` (`velexis-<app>.service`) |
| Timer schedules | `repo:deploy/systemd/velexis-backup.timer`, `repo:deploy/systemd/velexis-healthcheck.timer`, `repo:deploy/systemd/velexis-ship-logs.timer`, `repo:deploy/systemd/velexis-log-review.timer`, `repo:deploy/systemd/velexis-egress-refresh.timer` |
| Health check thresholds and checks | `repo:deploy/scripts/healthcheck.sh` (`DISK_MAX_PERCENT`, `BACKUP_MAX_AGE`, `FAILED_JOBS_MAX`, `QUEUE_AGE_MAX`, `OPEN_CASE_AGE_MAX`, `TLS_MIN_SECONDS`) |
| Alert e-mail format / SMTP handling | `repo:deploy/scripts/alert.sh`, `repo:deploy/env/alert.env.example` |
| Backup contents, MANIFEST | `repo:deploy/scripts/backup.sh`; restore commands `repo:deploy/scripts/restore.sh` |
| What security logs are shipped, alerts, summary | `repo:deploy/scripts/ship-logs.sh`, `repo:deploy/scripts/log-review.sh` |
| An outbound host | `repo:deploy/egress/allowed-hosts.conf` (then `provision-vm.sh --steps egress`) |
| Roles, schemas, default privileges | `repo:deploy/postgres/bootstrap.sql`, `repo:deploy/postgres/schemas.sql` |
| PostgreSQL / Redis tuning | `repo:deploy/postgres/velexis.conf`, `repo:deploy/redis/velexis.conf` |
| A new env variable | `repo:deploy/env` template + a human step to add it on the VM before the deploy; since X-077 (2026-12-28) a template line that holds `CHANGE_ME` or `example.com`, and a new `STRIPE_*` or `FEATURE_*` line of `platform-backend.env` or `*_LIVE` or `STRIPE_WEBHOOK_SECRET_CONNECT_*` line of `ota-backend.env`, also needs its line in the Google Cloud guide's block for that file, and a variable the guide sets must stay in its template (`repo:tools/ci/gcp-deployment.test.mjs` fails until then); since X-078 (2026-12-29) a new `CHANGE_ME` line of any template also needs its line in the minimal guide's env box, and a variable that guide sets must stay a line of its template (`repo:tools/ci/gcp-minimal.test.mjs` fails until then) |
| The Google Cloud deployment guide (since X-077, 2026-12-28) | `repo:deploy/gcp-deployment/index.html`, checked by `repo:tools/ci/gcp-deployment.test.mjs`, which fails until the page follows a change to the env templates, the Caddyfile's sites, `repo:deploy/egress/allowed-hosts.conf`, the step lists of `provision-vm.sh`, the groups of `check-vm.sh`, a pattern the page copies from the code or the demo page's Content-Security-Policy, and when a cited file is gone, a cited line lies past its file's end or a cited piece leaves its file (it cites lines of 68 files on 2026-12-28: the runbooks, flows and READMEs, the scripts, templates and systemd units, the Caddy and egress files, the workflows, the plans, ADRs and the conventions, and code of both backends); a line moved within a cited file does not fail it: `node tools/ci/gcp-deployment.test.mjs --refs` reports the notes whose piece left its lines and `--refs --fix` places them, run by every task that changes a file the page cites and by the wave integrator after the merges, never by CI (`repo:tools/ci/README.md`); then `repo:deploy/README.md`, `repo:docs/mvp/deployment-single-vm.md` §3 and `repo:tools/ci/README.md`, which point to it |
| The minimal toy-VM Google Cloud guide (since X-078, 2026-12-29) | `repo:deploy/gcp-deployment/gcp-minimal.html`, checked by `repo:tools/ci/gcp-minimal.test.mjs`, which fails until the page follows a change to the env templates' names or `CHANGE_ME` lines, the steps of `provision-vm.sh` (`ALL_STEPS`), where `pack-release.sh` and `build-caddy.sh` put the release and its Caddy build, a pattern the page copies from `repo:platform/backend/src/config.ts` or `repo:ota/backend/src/config.ts` (`MAIL_FROM_PATTERN` too), CI's Mailpit minor in `repo:.github/workflows/ci.yml`, or the full guide's head up to the referrer meta, Content-Security-Policy, setter, `envToken` or `shQuote`, and when a cited file is gone; it cites files, never lines, so a line moved elsewhere never fails it; then `repo:deploy/README.md`, `repo:docs/mvp/deployment-single-vm.md` §3 and `repo:tools/ci/README.md`, which point to it |
| Hardening, users, SSH, AIDE, auditd, packages | `repo:deploy/scripts/provision-vm.sh` and the matching check in `repo:deploy/scripts/check-vm.sh` |
| A vendor's apt signing key and its fingerprint (Redis's since FIX-W89-REDIS-KEY) | `repo:deploy/scripts/apt-signing-key.sh` and its three call sites, each with the same address, fingerprint and keyring: `step_packages` of `repo:deploy/scripts/provision-vm.sh`, the `dev-setup` job of `repo:.github/workflows/ci.yml` (owner only, ruling G5) and box B2 of `repo:deploy/demo-deployment.html`; then `repo:tools/ci/apt-signing-key.test.mjs` and the runbooks `repo:docs/mvp/local-development.md` §1 and `repo:docs/mvp/deployment-single-vm.md`. Since FIX-W93-DEPLOY-KEYS (2026-12-24) every vendor's key: the four calls of `step_packages`, PGDG's and Redis's calls in the `dev-setup` job and box B2, the runbook's table of the four keys (§ Redis 7.4), and for Redis's key also its one-off line there and the two fingerprints of `repo:deploy/scripts/check-vm.sh`. Since FIX-W94-KEYRINGS (2026-12-25) `repo:deploy/scripts/check-vm.sh` also holds NodeSource's, PGDG's and Caddy's fingerprints (`VENDOR_KEYS`) and key addresses (`VENDOR_KEY_URLS`), which section 12 of `repo:deploy/scripts/test/check-vm.test.sh` checks against the calls of `step_packages`, and the runbook's line for a vendor's key takes them from its table. Since FIX-W95-KEYRING-NITS (2026-12-26) NodeSource's address and fingerprint are also in `step_node`'s refusal of a missing or empty keyring in `repo:deploy/scripts/provision-vm.sh`, which the step `node`'s test in `repo:deploy/scripts/test/check-vm.test.sh` (X-047 AC4) checks against NodeSource's call |
| One-off command zones | `repo:deploy/scripts/run-as.sh` |
| Local database bootstrap | `repo:deploy/scripts/dev-setup.sh`, `repo:.env.example` |
| Maintenance page | `repo:deploy/caddy/maintenance/index.html` |

## Further reading

- `repo:deploy/README.md` — file map, units, release flow, first deploy, local checks.
- `repo:docs/mvp/deployment-single-vm.md` — the operations guide (§1 sizing … §16 incident quick reference).
- `repo:deploy/gcp-deployment/index.html` — since X-077 (2026-12-28), the offline guide for one Google Cloud VM (open it
  from disk; use the copy in the commit of the release tag you deploy).
- `repo:deploy/gcp-deployment/gcp-minimal.html` — since X-078 (2026-12-29), the offline minimal guide for a toy Google
  Cloud VM in test mode (open it from disk; it pins the VM's clone to its own last commit on the default branch; never
  for the production VM).
- Runbooks: `repo:docs/mvp/runbooks/outbound-allow-list.md`, `repo:docs/mvp/runbooks/restore-drill.md`,
  `repo:docs/mvp/runbooks/ssh-access.md`, `repo:docs/mvp/runbooks/master-key-rotation.md`,
  `repo:docs/mvp/runbooks/node-upgrade.md`, `repo:docs/mvp/runbooks/second-agent-review.md`,
  `repo:ota/docs/runbooks/README.md`, `repo:ota/docs/runbooks/tenant-migration-failures.md`,
  `repo:ota/docs/runbooks/stripe-incidents.md`, `repo:ota/docs/runbooks/supplier-timeout-and-reconciliation.md`,
  `repo:ota/docs/runbooks/ticketing-failures.md`, `repo:ota/docs/runbooks/jwt-key-rotation.md`,
  `repo:ota/docs/runbooks/launch-checklist.md`, `repo:platform/docs/runbooks/platform-operations.md`,
  `repo:platform/docs/runbooks/launch-checklist.md`.
- PCI: `repo:ota/docs/pci/README.md` (scope = the whole VM; calendar of ASV scans, internal scans, penetration tests,
  daily payment-page and AIDE checks, log review, quarterly reviews, restore drill), `repo:ota/docs/pci/data-flow.md`,
  `repo:ota/docs/pci/script-inventory.md`, `repo:ota/docs/pci/incident-response.md`,
  `repo:ota/docs/pci/responsibility-matrix.md`.
- ADRs: `repo:docs/mvp/adr/0007-single-vm-without-docker.md`, `repo:docs/mvp/adr/0009-background-jobs-bullmq.md`,
  `repo:docs/mvp/adr/0010-secrets-envelope-encryption.md`, `repo:docs/mvp/adr/0016-observability.md`,
  `repo:docs/mvp/adr/0018-hosted-storefront-custom-domains.md`,
  `repo:docs/mvp/adr/0023-release-artefact-and-deploy-user.md`,
  `repo:docs/mvp/adr/0026-system-users-per-trust-zone.md`, `repo:docs/mvp/adr/0027-pci-scope-and-vm-controls.md`,
  `repo:docs/mvp/adr/0028-how-work-reaches-main.md`, `repo:docs/mvp/adr/0029-nodejs-24-runtime.md`.
- Tests: `repo:deploy/caddy/test/README.md`, `repo:tools/ci/README.md`.
