---
id: usage
title: Deploy and operations — usage guide
summary: How the operator provisions the single VM, deploys and rolls back releases, reads health checks, alerts and security logs, backs up and restores, changes the outbound allow-list and the WAF, and how CI, E2E and the Deploy workflow decide what reaches the VM.
---

## What it is

`repo:deploy` is not an app with screens: it is the [[single-vm]] that runs every other Velexis app, and the
commands, timers and workflows around it. Everything runs on one Ubuntu 24.04 VM without Docker (ADR-0007):

- **Edge:** [[caddy]] (the [[velexis-caddy-build]] with the [[coraza-waf]]) on ports 80/443 terminates TLS for the six
  public host patterns, gets certificates [[on-demand-tls|on demand]] for storefronts and proxies to the apps on
  `127.0.0.1`.
- **Apps:** seven systemd units, one system user per [[trust-zone]], each with its [[env-file]] in `/etc/velexis`
  (`root:root 0600`, read by systemd only) and strict [[unit-sandboxing]].
- **Data:** PostgreSQL 16 and Redis 7.4 on loopback only, with four [[database-roles]].
- **Operations:** [[velexis-deploy]] (the only command the [[deploy-user]] may run), [[velexis-run]],
  the [[on-vm-health-check]], nightly [[backup-set|backups]], the [[security-log-shipment]] and
  [[security-log-review]], the [[outbound-allow-list]] and [[velexis-alert]] e-mails.
- **Pipeline:** the [[ci-workflow]] on every pull request, the [[e2e-workflow]] nightly and before each deploy, and
  the [[deploy-workflow]] that builds a [[release-folder]] and activates it on the VM.

```diagram
topology
```

Who uses it: the owner/developer as operator (SSH with a [[ssh-second-factor]]), GitHub Actions as the deploy user,
and you, the bug hunter, to check what a deploy, a health check or a backup actually changed.

## Before you start

You cannot (and should not) run the VM scripts against your own machine: `provision-vm.sh` and `check-vm.test.sh`
change system settings. Locally you use three things:

1. **[[dev-setup]]** for the databases every other app needs:

```try
command: bash deploy/scripts/dev-setup.sh
expect: A summary "Velexis local services" with status ok for every login of .env.example (velexis_migrator/dev_migrator, velexis_provisioner/dev_provisioner, velexis_platform_app/dev_platform, velexis_ota_app/dev_ota, velexis_test_admin/dev_test_admin; development only), the row "password required" with ok and REDIS_URL for Redis (dev_redis), then "Next steps". A second run changes nothing and shows Redis "password already set (unchanged)".
```

```diagram
flow-local-setup
```

2. **The test harnesses** of the VM scripts. They run the real scripts unchanged under a temporary `VELEXIS_ROOT`
   with fake `systemctl`, health ports and buckets, without root (about 1 minute each):

| What | Command | Needs |
|---|---|---|
| [[velexis-deploy]] | `bash deploy/scripts/test/deploy.test.sh` (`DEPLOY_TEST_KEEP=1` keeps its folder) | Node 24 |
| Health check | `bash deploy/scripts/test/healthcheck.test.sh` | curl, jq, openssl, Node ≥ 18 |
| Backup and restore | `bash deploy/scripts/test/backup-restore.test.sh` | local PostgreSQL of dev-setup, age, rclone 1.6x, zstd, pg 16 client |
| Logs | `bash deploy/scripts/test/ship-logs.test.sh && bash deploy/scripts/test/log-review.test.sh` | jq, age, zstd, rclone |
| Caddyfile end to end | `bash deploy/caddy/test/caddy-smoke.sh` | the Caddy build in `/tmp/caddy-build`, Node 24 |
| Release folder | `RELEASE_SHA=$(git rev-parse HEAD) bash deploy/scripts/pack-release.sh /tmp/release` | a built workspace |
| Shell lint | `shellcheck -S style deploy/scripts/*.sh deploy/scripts/test/*.sh deploy/systemd/test/*.sh deploy/caddy/test/*.sh deploy/caddy/build/*.sh` | shellcheck |
| Apt signing key (`apt-signing-key.sh`, FIX-W89-REDIS-KEY) | `node --test tools/ci/apt-signing-key.test.mjs` (no root, no network: a stand-in `curl` serves two committed public keys; since FIX-W93-DEPLOY-KEYS, 2026-12-24, five, with NodeSource's, PGDG's and Caddy's, in 18 cases) | Node 24, `gpg` (the test fails, rather than skips, without it) |
| Google Cloud guide (`repo:deploy/gcp-deployment/index.html`, since X-077, 2026-12-28) | `node --test tools/ci/gcp-deployment.test.mjs` (no root, no network: the page against the scripts, templates, Caddyfile, allow-list and runbooks of the same commit, its setter and its boxes run in `bash` and a pty, 100 mutations of a scratch copy; about 75 s); after a change to a file the page cites, `node tools/ci/gcp-deployment.test.mjs --refs`, and `--refs --fix` when it reports a note (its line numbers; never a CI step) | Node 24, `git`, `bash`, `awk`, `script` (util-linux) |
| Minimal Google Cloud guide (`repo:deploy/gcp-deployment/gcp-minimal.html`, since X-078, 2026-12-29) | `node --test tools/ci/gcp-minimal.test.mjs` (no root, no network: the page against the env templates, `provision-vm.sh`, `pack-release.sh`, both backends' `config.ts`, CI's Mailpit image and the full guide of the same commit, 172 mutations of a scratch copy; about 20 s); no line command, since the page cites files, never lines | Node 24, `git` |

```warning
`sudo bash deploy/scripts/test/check-vm.test.sh` and `deploy/systemd/test/units-smoke.sh` need root, systemd as PID 1,
`nft` and PostgreSQL/Redis/Mailpit: run them only on a CI runner or a throwaway VM, never on the production VM.
2026-12-25: by the lead's ruling 5 of wave 94, FIX-W94-KEYRINGS's builder, fixer, reviewers, integrator and auditor
ran `check-vm.test.sh` as root on the wave's throwaway cloud machine, all but step 6's real-sshd checks (no sshd there;
472 PASS and 0 FAIL at the merge, with no user, group or file left behind); on your own computer the advice above
stands. 2026-12-26: by the lead's ruling 5 of wave 95, in the same form, FIX-W95-KEYRING-NITS's builder, reviewer,
integrator and auditor ran it as root on the wave's cloud machine too, all but step 6's real-sshd checks (479 PASS
and 0 FAIL at the merge, section 13's 7 new checks among them, with no user, group or file left behind); GitHub's "VM
check test" job is the second proof (2026-12-27: its job of CI run 51987294923 on `2236e37a`, wave 95's head, passed, with 486 PASS lines and no FAIL, section 13's 7 checks and the real-sshd checks among them).
```

3. **A throwaway Ubuntu 24.04 VM** (at least 4 GB RAM) for the real thing: provisioning, `check-vm.sh`, a Deploy run.
   Production hosts in this guide are placeholders (`platform.example.com`, `*.ota.example.com`).

## Tour

There are no screens; the "areas" are the commands, timers, files and workflows. Each row says what to try and what
should happen.

### Commands on the VM

| Command (installed as) | What it shows or does | Try | Expected |
|---|---|---|---|
| `sudo velexis-deploy --status` (`repo:deploy/scripts/deploy.sh`) | Active release and each unit's `is-active` (root only) | run it | `current: /srv/velexis/releases/<sha>` (or `current: none`) and seven `velexis-… active` lines, exit 0. It takes no lock: while a deploy runs it prints the same status, exits 0 and writes nothing to `deploy.log` |
| `sudo velexis-deploy <sha>` | Activate `/srv/velexis/incoming/<sha>` | (CI does this) | `deploy <sha> done` in `/var/log/velexis/deploy.log`, exit 0 |
| `sudo velexis-deploy --rollback` | Back to the previous release (snapshot units, Caddyfile, WAF, Caddy build) | after a deploy | `ROLLBACK to <sha>`; history line `<sha> rollback` |
| `sudo velexis-run <zone> <cmd…>` (`repo:deploy/scripts/run-as.sh`) | One-off command as a zone user with the zone unit's env files and sandbox | `sudo velexis-run platform node -e "process.exit(3)"` | exit code 3; `125` = velexis-run refused |
| `sudo velexis-healthcheck --status` (`repo:deploy/scripts/healthcheck.sh`) | Last state of every check, since when, first problem | run it | every check `ok`; sends nothing |
| `sudo velexis-healthcheck --payment-pages` | One run now including the daily payment-page check | after a deploy | `ok   payment-page-checkout-pay-card` and `…-pay-airline` lines, no alert; a following `--status` ends with `payment pages last checked on: <today> (UTC)` |
| `sudo systemctl start velexis-backup` (`repo:deploy/scripts/backup.sh`) | Backup now | then `journalctl -u velexis-backup -n 30` | last line: duration, destination, size |
| `sudo velexis-restore list / fetch / db / storage / redis / config / drill` (`repo:deploy/scripts/restore.sh`) | Restore tools; scratch database `velexis_restore` by default | `drill` on a scratch VM | figures of the restore beside the live ones, database dropped after |
| `sudo velexis-shiplogs --status` (`repo:deploy/scripts/ship-logs.sh`) | Last shipment, failure, cursor, daily files | run it | last verified shipment < 2 h old |
| `sudo velexis-logreview --status` / `--summary` (`repo:deploy/scripts/log-review.sh`) | Each review check's state; a summary now | `--summary` | one `security log review <date>` e-mail |
| `sudo velexis-egress refresh` / `validate <file>` (`repo:deploy/scripts/egress.sh`) | Load/refresh the nftables table; validate a list | `validate /etc/velexis/egress/allowed-hosts.conf` | exit 0, no output |
| `sudo bash …/check-vm.sh [--only g1,g2] [--templates dir]` (`repo:deploy/scripts/check-vm.sh`) | Read-only `PASS`/`FAIL` per hardening item, groups `system services audit firewall ssh database redis caddy users files envfiles`; since FIX-W93-DEPLOY-KEYS (2026-12-24) the group `system` also checks, with `gpg`, that Redis's apt keyring holds only Redis's signing key and that no apt keyring holds the revoked one; since FIX-W94-KEYRINGS (2026-12-25) also that NodeSource's, PGDG's and Caddy's keyrings each hold only the key whose fingerprint the step `packages` pins for it, a `FAIL` naming the runbook's `apt-signing-key.sh` line for that vendor's key; since FIX-W95-KEYRING-NITS (2026-12-26) an ASCII-armored copy of the right key in any of the four keyrings is a `FAIL` too (the keyring must be dearmored, as `apt-signing-key.sh` writes it), naming the key found and the same line, and a vendor without a key address in `check-vm.sh` is a `FAIL`, not a stop | `--only envfiles` | all `PASS`, exit 0; never a value |
| `sudo bash …/provision-vm.sh [--steps …]` (`repo:deploy/scripts/provision-vm.sh`) | Idempotent provisioning; steps `packages node harden users postgres redis caddy keys database envfiles scripts caddyconf summary`, plus `ssh`, `egress` by name. Since FIX-W89-REDIS-KEY (2026-12-18) the step `packages` takes Redis's apt signing key from `https://packages.redis.io/keys/deb` through `apt-signing-key.sh`, only when its fingerprint is `7D18B3118601AE8E7164060C1DAFBC586C45B649`, else the run stops there naming both fingerprints; since FIX-W93-DEPLOY-KEYS (2026-12-24) it takes NodeSource's, PGDG's and Caddy's keys the same way, each with the fingerprint written at its call (`repo:docs/mvp/deployment-single-vm.md`, the table of the four keys) | `--steps envfiles` on a provisioned VM | lists missing env variables; never rewrites an env file or key |

### Timers (all `velexis-*.timer`, root-owned services)

| Timer | Schedule | Writes | Alerts |
|---|---|---|---|
| `velexis-backup.timer` | daily 02:30 UTC (+≤10 min) | `/var/backups/velexis/<stamp>/`, bucket `daily/<date>/`, `/var/lib/velexis/backup-last-success` | unit failure → `velexis-alert@` |
| `velexis-healthcheck.timer` | every 5 min | `/var/lib/velexis/healthcheck/*.state` | one mail per state change |
| `velexis-egress-refresh.timer` | at boot, then every 2 min | `/var/lib/velexis/egress/addresses` | first failure of a run of failures |
| `velexis-ship-logs.timer` | hourly at :05 | bucket `logs/…`, `/var/log/velexis/security/` | unit failure |
| `velexis-log-review.timer` | hourly at :20 (summary after 06:00 UTC) | `/var/lib/velexis/log-review/` | immediate security alerts + daily summary |
| `dailyaidecheck.timer` (Ubuntu's) | daily 01:50–03:50 UTC | `/var/log/aide/aide.log` | through log-review (`aide-change`, `aide-error`, `aide-stale`) |

`systemctl list-timers 'velexis-*'` shows the next runs.

### Public hosts (through Caddy)

| Host | Goes to | Try | Expected |
|---|---|---|---|
| `platform.example.com` | portal 127.0.0.1:3000 | `curl -sI https://platform.example.com/` | 200, HSTS, `X-Frame-Options: DENY`, no `Server`; maintenance page (503) when the portal is down |
| `admin.platform.example.com` | platform admin :3001 | `/health/ready` | `404` (health is loopback-only on the Next.js hosts) |
| `api.platform.example.com` | platform API :3100 | `/health/live` | `{"status":"ok"}`; `/internal/*` and other `/health/*` → 404 |
| `admin.ota.example.com` | OTA admin :3002 | any page | body limit 10 MB; WAF detection only |
| `api.ota.example.com` | OTA API :4000 | `/health/live` | `{"status":"ok"}`; WAF **blocking**; JSON `SERVICE_UNAVAILABLE` 503 when the API is down; `/internal/*` (the support interface of OBE-196 included) → 404 |
| `*.ota.example.com`, verified custom domains | static storefront + `/api/*` → :4000 | `/`, `/checkout/pay-airline.html` | strict CSP; the airline page has its own CSP and `Cache-Control: no-store` |
| any `http://` | redirect | `curl -sI http://platform.example.com/` | `308` to `https://` |

### Workflows

| Workflow | When | What to look at |
|---|---|---|
| CI (`repo:.github/workflows/ci.yml`) | every PR and push to `main`, and by hand (since X-077, 2026-12-28, the Google Cloud guide has it run by hand on the release tag before the Deploy) | Jobs Plan lint, Deploy files, systemd units smoke test, VM check test, Local development setup, Build and test, Integration tests, Integration tests on other hosts and ports, SDK on Node.js 22.12 |
| E2E (`repo:.github/workflows/e2e.yml`) | nightly 02:23 UTC, on demand, label `e2e`, called by Deploy | Projects `portal`, `platform-admin`, `storefront`, `ota-admin`; `storefront-stripe`/`portal-stripe` with Stripe test secrets; artefact `e2e-<run id>-<attempt>` on failure |
| Deploy (`repo:.github/workflows/deploy.yml`) | Actions > Deploy > Run workflow, `main` or `v*` only | build (no secrets) + e2e → deploy (environment `production`, approval) → smoke check |

```diagram
seq-deploy-workflow
```

## How to …

### Provision a new VM

```diagram
flow-provision-vm
```

Steps (deployment guide §3): create the VM and DNS; generate the deploy key; copy `deploy/`, the public key and the
[[velexis-caddy-build]]; run `provision-vm.sh`; enrol and apply the [[ssh-second-factor]]; fill `/etc/velexis/*.env`;
set up backups and the log bucket; run [[check-vm]] until every line is `PASS`; back up `/etc/velexis` offline (it
holds the [[kek|master key]]).

On Google Cloud Compute Engine (since X-077, 2026-12-28) the owner follows `repo:deploy/gcp-deployment/index.html`,
opened from disk, which carries these steps with the Google Cloud ones, every command from Cloud Shell: first in
Rehearsal mode on a throwaway VM, then in Production mode on the production VM. Use the copy in the commit of the
release tag you deploy, and run CI by hand on that tag before the Deploy (CI runs on pull requests, on pushes to `main`
and by hand, not on every commit of the default branch); its test checks the page against that commit. Open: the
rehearsal carries neither X-021's unit checks on the throwaway VM (`units-smoke.sh`) nor the VM checklist of
`repo:docs/mvp/runbooks/node-upgrade.md` §5 that lead decision (25n) joins to the throwaway-VM steps, and the guide
says so in the rehearsal (its gap G20, the owner's decision).

For a toy Google Cloud VM that only tries the apps in test mode (since X-078, 2026-12-29), the owner follows
`repo:deploy/gcp-deployment/gcp-minimal.html` instead, opened from disk, every command in the VM's SSH window. It runs
`provision-vm.sh` in three `--steps` runs without the step `harden` (nor `ssh` or `egress`), so the lockout guard
(`runner_in_allowusers`) never runs, and it has no step for the second factor, backups, the log bucket or
[[check-vm]]. Its code box pins the VM's clone to the page's last commit on `origin/HEAD`, so the page must be on
GitHub's default branch first. Such a run counts as neither X-020's nor X-023's human step.

```note
The first daily AIDE report after setup lists your own changes (env files, SSH second factor, backup files): this is
expected after the one-time [[aide-re-baseline]]. Review them, then re-baseline by hand (deployment guide §12).
```

### Do the first deploy

```diagram
flow-first-deploy
```

2026-12-27: the first Deploy runs on a `v*` tag of a tested commit of the default branch, which the owner creates in
GitHub's web page (the owner's answer "Tag a v release now (Recommended)", X-023's note of that day): `main`
(`9f2f3c81` of 2026-10-13) is behind the integration branch, and its `.nvmrc` says 22, which a Node.js 24 VM refuses.
Since X-077 (2026-12-28) the Google Cloud guide gives that route: it asks for the tag and its 40-hex commit, and never
offers a hand-run `velexis-deploy` of a local build.
Since X-078 (2026-12-29) the minimal toy-VM guide does, for its toy VM only: it builds and packs the release on the VM
(`pnpm install --frozen-lockfile`, `pnpm build`, `pack-release.sh`), copies it with `cp -a` into
`/srv/velexis/incoming/` and runs `velexis-deploy` by hand. By X-078's reading (2), Proposed (lead) after the owner's
answer "Build on the VM (Recommended)" of 2026-12-28, where the owner may change it, this overrides ADR-0023's
rejected alternative "Build on the VM" and the lead's reading in X-023's note of 2026-12-27 for this toy VM only; the
production VM keeps the `v*` tag and the Deploy workflow.

### Deploy a release and verify it

```diagram
flow-deploy-and-verify
```

1. If the release adds env variables, add them on the VM first (empty is fine), or [[velexis-deploy]] refuses:
   `env files lack variables of this release's templates: <file>:<NAME> …. Nothing was changed.`
2. Run Deploy from `main`, approve. The deploy job fails unless `--status` shows the new sha as current.
3. On the VM: read `/var/log/velexis/deploy.log`, the [[migration-report]] `/var/log/velexis/migrate-<sha>.json`,
   `platform.tenants.schema_version`, then `sudo velexis-healthcheck --payment-pages`.

```bug-hunt
A fan-out with failed tenant schemas still deploys when at most 10 % failed (`MIGRATE_TENANT_MAX_FAILURE_RATIO`
0.1): the run is green and `deploy.log` shows no error. Only `failed[]` of the migration report, one ops alert
e-mail per failed tenant (to `OPS_ALERT_EMAIL`) and an audit row `tenant.migration_failed` in
`platform.platform_audit_log` tell you that those tenants run the new code on the old schema.
```

```diagram
seq-velexis-deploy
```

### Roll back

```diagram
flow-rollback
```

An [[automatic-rollback]] already happens when a unit is not healthy within 90 s; `--rollback` is the manual one.
Migrations are never reversed ([[expand-and-contract]]).

### Run a one-off command (admin grant, demo OTA, backfills)

```diagram
flow-one-off-command
```

### Back up now and check the bucket

```diagram
seq-backup
```

1. `sudo systemctl start velexis-backup && journalctl -u velexis-backup -n 30`: the last line reads
   `[HH:MM:SS] backup <UTC stamp> done in <n>s: offsite:<bucket>/daily/<date> (<size>)`.
2. `sudo rclone --config /etc/velexis/backup/rclone.conf lsl offsite:<bucket>/daily/$(date -u +%F)/` lists
   `velexis-db.dump.age`, `globals.sql.age`, `storage.tar.zst.age`, `redis-aof.tar.zst.age`, `config.tar.zst.age`,
   `MANIFEST.txt`.
3. `date -u -d "@$(sudo cat /var/lib/velexis/backup-last-success)"` is today.
4. A delete of a canary object with the VM's key must fail with `AccessDenied` (deployment guide §10 step 5).
   Since X-077 (2026-12-28), open: on Backblaze B2, where the Google Cloud guide puts the bucket, a delete by name
   needs only the key's `writeFiles` and hides the file, so the canary cannot get `AccessDenied` there and X-024's
   acceptance 4 cannot pass as written; the guide has a B2 variant of the canary. Its gap G2, the owner's decision.

### Restore (drill or real)

```diagram
flow-restore-drill
```

- Default target is a scratch database (`velexis_restore`); `--replace-live` restores beside the live database,
  checks it, then swaps names in one transaction and keeps `velexis_before_restore_<stamp>` for rollback. It does not
  start the apps: run Deploy (pending migrations) or `systemctl start` the units.
- One tenant only: deployment guide §11 and `repo:docs/mvp/runbooks/restore-drill.md` §4.

### Triage an alert

```diagram
flow-alert-triage
```

### Allow a new outbound host, or open one in an emergency

```diagram
flow-egress-change
```

### Run the WAF detection week and switch to blocking

```diagram
flow-waf-detection-week
```

### Review the security logs

```diagram
flow-security-review
```

### Rotate the master key

```diagram
flow-master-key-rotation
```

Other rotations: the OTA API's JWT key (`repo:ota/docs/runbooks/jwt-key-rotation.md`), the platform's
(`repo:platform/docs/runbooks/platform-operations.md` §7), database and Redis passwords (change
`/etc/velexis/.provision-secrets` **first**, then the env files, then `provision-vm.sh --steps database` or
`--steps redis`; deployment guide §7). The [[api-key-pepper]] is never rotated.

### Move to a new Node.js major

`sudo NODE_MAJOR=<n> bash /srv/velexis/current/deploy/scripts/provision-vm.sh --steps node`, then
`check-vm.sh` with the same `NODE_MAJOR`, restart the seven app units, and deploy a release built on that major
([[node-major-pin]]; `repo:docs/mvp/runbooks/node-upgrade.md`).

### Get a change through CI to main and the VM

```diagram
flow-ci-pull-request
```

## Roles and permissions

| Who | Can | A forbidden action looks like |
|---|---|---|
| Admin user (developer) | SSH with key + FIDO2 (`ADMIN_MFA=fido2`) or TOTP; sudo everything | A plain key alone is refused once the second factor is applied; `provision-vm.sh --steps harden,ssh` refuses, changing nothing, when run by a user `AllowUsers` would lock out, or from an address outside `SSH_ALLOW_FROM` |
| [[deploy-user]] | `rsync` to `/srv/velexis/incoming/`; `sudo /usr/local/sbin/velexis-deploy` only (key with `restrict`, no TTY, no forwarding) | Any other sudo command is denied; sudo drops `VELEXIS_ROOT`, `SYSTEMCTL` and the other test overrides |
| GitHub [[production-environment]] | Holds the four `DEPLOY_*` secrets; needs your approval | A run from any other branch fails in the build job's first step: `Deploy runs only from main or a v* tag` |
| Zone users (`velexis-platform`, `velexis-ota`, `velexis-portal`, `velexis-platform-admin`, `velexis-ota-admin`) | Run their units; read releases through group `velexis`; backend zones read `/etc/velexis/keys/<zone>/` | `Permission denied` on any env file, on the other zone's keys and on `/proc/<pid>/environ` of other zones (proved by `units-smoke.sh`) |
| Transient migration unit (dynamic user) | Reads the release and `migrator.env` (via systemd) only | No app process ever has `DATABASE_MIGRATOR_URL` in its environment |
| [[database-roles]] | `velexis_migrator` DDL at deploy; `velexis_provisioner` tenant schemas; `velexis_platform_app` DML on `platform`/`reference`; `velexis_ota_app` DML on tenants, read-only platform views | `permission denied for schema …` when an app role touches another zone's schema |

## Bug-hunting checklist

```bug-hunt
**Deploy and rollback**
- Upload a release with an extra file or a flipped byte: `checksum verification failed …`, nothing changes (`deploy.test.sh` does this).
- Add a variable to a template without adding it on the VM: the refusal must name `file:NAME`, and `/srv/velexis/current` must not move.
- Kill a unit's health (stop PostgreSQL on a throwaway VM mid-deploy): automatic rollback, history ends with `<prev> rollback`, exit 1, the Deploy run fails.
- Deploy the same sha twice: no installed file changes (release, snapshot, units, Caddyfile, scripts), but migrations run again as no-ops, the fan-out report is published again and every unit is restarted one by one; the log shows `release <sha> is already on the VM: units and Caddyfile from its snapshot, root scripts stay as installed` and `deploy-history` gets a line.
- `--status` during a running deploy prints the status, exits 0 and writes nothing to `deploy.log` (it runs before the deploy lock).
- A value that still holds `CHANGE_ME` in a VM env file stops `velexis-deploy` before anything changes (`env files hold values still at the templates' CHANGE_ME placeholders: <file>:<VARIABLE> ... Nothing was changed.`) and fails `check-vm.sh --only envfiles`; a placeholder host without `CHANGE_ME` (`smtp.example.com` in `ALERT_SMTP_URL`) still deploys without a word.
- `PLATFORM_ADMIN_SERVICE_KEY` (OBE-196) is new in `ota-backend.env` and `platform-admin.env`: a VM without it stops the deploy naming `ota-backend.env:PLATFORM_ADMIN_SERVICE_KEY` and `platform-admin.env:PLATFORM_ADMIN_SERVICE_KEY` (the human step: one value in both files, generated once by `provision-vm.sh` as `sk_pad_` and 48 hex characters, a form Proposed (lead), made after the owner's go for wave 72 and named in the wave's report, where the owner may change it; 2026-11-28: accepted with the owner's go for wave 73 ("keep the proposals")). `check-vm.sh --only envfiles` fails when the two files hold different values, and the OTA API refuses to start when it equals `OTA_ADMIN_SERVICE_KEY` (that refusal is Proposed (lead) in the same way; 2026-11-28: accepted with the owner's go for wave 73 ("keep the proposals")).
- `--rollback` refuses, changing nothing, a target whose template names a variable you removed or one still at `CHANGE_ME` (`rollback to <sha> refused: env files lack variables of release <sha>'s templates: <file>:<VARIABLE> ...`); the automatic rollback then leaves the failed release current and names both releases; a target built on another Node major is only noted (ADR-0029 D12, reviewed against KI-041 and confirmed on 2026-11-22).
- A redeploy of the active release that fails its health checks rolls back nothing: `$SHA was already the active release, so nothing was rolled back and it stays current`, naming `sudo velexis-deploy --rollback` and the release before it in `deploy-history` (or saying there is none), exit 1.
- Pruning keeps five releases by folder time; after re-deploying an old sha check that the current and `--rollback` target were not pruned (`ls /srv/velexis/releases`, `ls /var/lib/velexis/system`).
```

```bug-hunt
**Database after a deploy (read-only queries as postgres)**
- `SELECT id, status FROM platform.schema_migrations ORDER BY id;` and the same on `reference.` — no `failed` or `running` rows.
- `SELECT key, status, schema_version FROM platform.tenants WHERE status IN ('provisioning','active','suspended') ORDER BY schema_version;` — every tenant at the newest tenant migration.
- `SELECT tenant_id, version, status FROM platform.tenant_schema_migrations WHERE status <> 'applied';` — empty after a clean fan-out; compare with `SELECT id, status FROM tenant_<key>.schema_migrations ORDER BY id DESC LIMIT 5;`.
- `SELECT kind, status, count(*) FROM platform.provisioning_jobs GROUP BY 1,2;` — no job stuck in `running` after a deploy restarted the workers.
- Redis: the fan-out report's events land on the BullMQ queue `platform-tenant-events` (prefix `vx`) with `jobId = null`; a deploy whose report could not be published stops before the switch.
```

```bug-hunt
**Edge (Caddy and WAF)**
- `/health/ready` on `platform.`, `admin.platform.` and `admin.ota.` must answer 404 without reaching the app; `api.*/health/live` must answer 200.
- `curl -H 'X-Velexis-Edge: forged' https://acme.ota.example.com/api/v1/...`: the API must see only Caddy's value (smoke test checks it once each).
- `curl -X POST https://api.ota.example.com/internal/support/v1/tenants/ten_…/bookings/bkg_…/sessions` and the same path under a storefront's `/api/`: `404` from Caddy, never the OTA API, with or without an `X-Api-Key` (OBE-196; `caddy-smoke.sh` checks both).
- A storefront `/api` body > 256 KB → 413; a JSON field > 128 KiB through `api.ota.example.com` → 413 (console automations by API key hit this; the OTA admin on loopback does not).
- A WAF refusal on `/api/*` must be the JSON envelope (`FORBIDDEN` or `INVALID_REQUEST` with `requestId`), on `/checkout/*` plain text, both `no-store` and with security headers.
- `curl -sI https://platform.example.com/verify-email` and `https://admin.platform.example.com/`: `Referrer-Policy` is the app's own `no-referrer` or `same-origin`, because `(security_headers)` sets Caddy's `strict-origin-when-cross-origin` only when the answer has none (`?Referrer-Policy`); Caddy's own error pages, the maintenance page and `/health/*` 404s carry Caddy's value (`caddy-smoke.sh` checks both cases). On a storefront host `(storefront_headers)` does the same: `/api/*` keeps the OTA API's own `Referrer-Policy` (helmet's `strict-origin-when-cross-origin` today, the same value as Caddy's default), while `/`, the storefront's files and its 404 page get Caddy's `strict-origin-when-cross-origin` (`caddy-smoke.sh` proves the pass-through with test values from its echo upstream).
- Access log lines (`journalctl -u caddy -o cat | jq .request.uri`) must never contain values of `sig`, `token`, `client_secret`, `payment_intent_client_secret`, `setup_intent_client_secret`, `code`, `state`, `q`, `email`, `customerEmail`, `travelerLastName`, `targetId`, `next` — also in `Referer` and redirect `Location`.
- A new storefront host gets a certificate only after `GET 127.0.0.1:3100/internal/tls/ask?domain=<host>` answers 200 (`tlsask:<host>` cached 60 s in Redis); a suspended tenant's sub-domain still gets one.
```

```bug-hunt
**Health check and alerts**
- Stop `velexis-platform-worker`: exactly one `health check failed: velexis-platform-worker readiness` e-mail within 10 min, none while it stays down, one `recovered` after start.
- Fill `/` beyond 80 % on a throwaway VM: `disk-root` alert once. Redis above 70 % of 512 MB: `redis-memory`.
- Delete `/var/lib/velexis/backup-last-success`: `backup-age` alert on the next run.
- The OTA worker's readiness carries `oldestOpenCaseSeconds` since OBE-175: a case open longer than H (24 hours, a
  named constant until the owner sets it) gives one `open-case-age-velexis-ota-worker` alert; `null` (no case open)
  passes, and a readiness without the member is not checked. The check's name is Proposed (lead), made after the
  owner's go for wave 77 and named in the wave's report, where the owner may change it. 2026-12-01: accepted with the owner's go for wave 78.
- Change one byte of `/srv/velexis/current/storefront/checkout/pay-card.html` on a throwaway VM and run `--payment-pages`: one alert naming the page and item.
- Break `alert.env` and make one check change state (stop a worker): the alert cannot be sent, the run logs `could not be sent; the next run sends it again`, exits 1, the state file keeps the old state and `velexis-alert@velexis-healthcheck.service` starts (it reads the same broken `alert.env`, so it fails too). With no state change nothing is sent and the run exits 0.
- TLS expiry is checked for the five named hosts (`tls-platform.…`, `tls-admin.…`, `tls-api.…`) and for the storefront of `HEALTHCHECK_STOREFRONT_HOST` (`demo.<STOREFRONT_BASE_DOMAIN>` by default, its own `tls-<host>` row, checked once when it equals a named host); the other on-demand storefront and custom-domain certificates have no `tls-` check, because Caddy's store sits in the caddy user's 0700 folders that the unit cannot read.
- Every alert subject starts with `[velexis][<ALERT_HOST_LABEL>]` and no body contains a secret or an env value.
```

```bug-hunt
**Backups, restores, logs, egress**
- `backup.sh` must refuse when data and config recipients share a key, or an `AGE-SECRET-KEY-` is anywhere in `/etc/velexis`.
- A second manual backup the same day goes to `daily/<UTC stamp>/` beside the nightly set, never replacing it.
- `velexis-restore db … --replace-live` with a wrong hostname, wrong identity or corrupt file must leave `velexis` live and connectable.
- Security log chunks and daily files: no `[uri "…?x=value"]` value, no secret; `cat` values only from `ssh sudo login auditd egress caddy waf fail2ban aide security velexis systemd`.
- Error tracking is not implemented (M6): the two backend templates no longer list `SENTRY_DSN` (neither backend reads it), and the three Next.js templates keep it marked as validated only with no client, so setting it changes nothing.
- A call to a host missing from the allow-list fails at once with "Operation not permitted" and logs `VELEXIS-EGRESS-DENY` with the UID; 30+ in an hour → one burst alert.
- `check-vm.sh --only firewall` must FAIL while an emergency opening exists.
```

## Troubleshooting

| Symptom | First checks | Fix |
|---|---|---|
| Deploy job fails at "Activate" | `sudo tail -n 80 /var/log/velexis/deploy.log` | Missing env variables → add them; checksum → re-run Deploy; Node major → provision `--steps node`; unhealthy unit → read the journal lines the log copied |
| `migrations failed; the previous release keeps running` | `/var/log/velexis/migrate-<sha>.json` failed schemas (SQLSTATE) | `repo:ota/docs/runbooks/tenant-migration-failures.md`; fix and deploy again (nothing is applied twice) |
| `Caddyfile from … does not validate; nothing was activated` | the redacted `caddy validate` line in the log | Fix the Caddyfile/WAF rules in a PR; on a VM without the link run `provision-vm.sh --steps caddy` |
| `Caddy did not start with …` | `journalctl -u caddy -n 50` | `sudo velexis-deploy --rollback` (previous build/drop-in) |
| One app shows the maintenance page | `systemctl status velexis-<unit>`, `journalctl -u velexis-<unit> -n 100` | `systemctl restart`; after a deploy `--rollback` |
| APIs answer 503 | `curl -s 127.0.0.1:3100/health/ready`, `:4000`; `systemctl status postgresql redis-server` | restart the failed service; check disk |
| New storefront host has no certificate | `journalctl -u caddy --grep ask`; `curl '127.0.0.1:3100/internal/tls/ask?domain=<host>'` | platform API up? tenant active? domain verified? |
| "Operation not permitted" to Stripe/Amadeus/SMTP/bucket | `journalctl -k -g VELEXIS-EGRESS-DENY --since -1h` | allow-list PR + `--steps egress`; emergency opening for an outage |
| Backup alert | `journalctl -u velexis-backup -n 50` | fix credentials/space; `systemctl start velexis-backup` |
| No admin SSH login works | backup key or TOTP scratch code; provider console | `repo:docs/mvp/runbooks/ssh-access.md` §4–§5 |
| `apt-signing-key.sh: refused the key of https://packages.redis.io/keys/deb` or `could not download …` (provision-vm.sh's step `packages`, the `dev-setup` job, box B2) | a refusal names the expected and the found fingerprints, a failed download the address; either way the keyring was not changed | Stop and do not install Redis from that source (box B2 says the same); the expected fingerprint is the one Redis's APT page names. A failed download is a network question: on the VM packages.redis.io is on the outbound allow-list. 2026-12-24: since FIX-W93-DEPLOY-KEYS the same refusal can name NodeSource's, PGDG's or Caddy's key address too (the step `packages`; PGDG's also in the `dev-setup` job and box B2): stop there, and compare the key with that vendor's own page before the fingerprint at its calls changes (`repo:docs/mvp/deployment-single-vm.md`, the table of the four keys). 2026-12-25: since FIX-W94-KEYRINGS the line that `check-vm.sh` names for NodeSource's, PGDG's or Caddy's keyring, run by hand, can print the same refusal for that vendor's key: stop there too, and compare the key with the vendor's own page before the fingerprint changes at its calls and in `check-vm.sh` |
| `apt-get update` refuses Redis's repository with `NO_PUBKEY 1DAFBC586C45B649` | the machine installed Redis from packages.redis.io before 2026-12-16 and holds the revoked key (`54318FA4052D1E61A6B6F7BB5F4349D6BF53AA0C`) | Redis's APT page says how to find and remove every file that holds the old key (the loop is quoted in `repo:docs/mvp/local-development.md` §1), then to proceed with the installation, which that runbook reads, for a development machine, as the install step of the `dev-setup` job (box B2 of the demo page). On a VM the step `packages` stops at its first `apt-get update`, before it writes the new key, and what such a VM must do beyond Redis's page is not settled yet (`repo:docs/mvp/deployment-single-vm.md`, Redis). 2026-12-24: settled by the owner's "(i) One-off runbook line (Recommended)" and built in FIX-W93-DEPLOY-KEYS: before its next run of the step `packages` such a VM runs the runbook's one-off `apt-signing-key.sh` line once, as root (§ Redis 7.4); it worked when it prints that the keyring now holds the key and exits 0; then the step `packages`, then `check-vm.sh --only system` from a `deploy/` folder of FIX-W93-DEPLOY-KEYS or later, which names any other file that still holds the revoked key. 2026-12-25: the same case can arise for NodeSource's, PGDG's and Caddy's repositories, and since FIX-W94-KEYRINGS `check-vm.sh` names its way out: while such a keyring does not hold its vendor's key, the step `packages` stops at its first `apt-get update`, and `check-vm.sh --only system` reports `FAIL` naming the keys found, or the missing file, and the runbook's line for that vendor's key (§ Redis 7.4), which you run once, as root, from a `deploy/` folder that holds `apt-signing-key.sh`, then `check-vm.sh --only system`; no VM has shown it yet (the task's runs had no apt) |
| `NodeSource's key /etc/apt/keyrings/nodesource.gpg is missing or empty` (`provision-vm.sh`'s step `node`, since FIX-W95-KEYRING-NITS, 2026-12-26) | whether `/var/lib/velexis/provision/steps/` records the step `packages` (each step that completes records it there); `check-vm.sh --only system` reports the same keyring | On a new VM run the step `packages` first. On a provisioned VM that lost the keyring the step `packages` stops at its first `apt-get update`, so run, once, as root, the line the message gives, the runbook's line for a vendor's key (§ Redis 7.4) with NodeSource's address and fingerprint, from a `deploy/` folder that holds `apt-signing-key.sh`, then `check-vm.sh --only system`; no VM has shown it yet (the task's runs had no apt) |
| `dev-setup.sh` summary shows `FAILED` and ends `ERROR: a check failed (see FAILED above)` | the row names the role, or `password required FAILED` for Redis | another PostgreSQL on 5432, or a role password changed by hand: re-run the script (it resets the four role passwords); Redis with another password shows `other` and needs `REDIS_URL` in `.env.local` |
