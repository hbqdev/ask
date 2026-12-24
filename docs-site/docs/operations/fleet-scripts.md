---
title: Fleet scripts
---

# Fleet scripts (`fleet-boot/`)

Every operational shell/Python script Ask ships lives in `fleet-boot/` at the repo root.
This page is the per-script reference: what each one does, **which host** it runs on,
**what triggers it**, its arguments and exit codes, and the traps it was written to avoid.

For *when to reach for* a script during an incident, see [Runbooks](/operations/runbooks)
(its "What automation already exists" table is the at-a-glance view). For the deploy flow
that wraps `rebuild-ask.sh`, see [Deploy](/operations/deploy). Hosts and IPs are described
in [Fleet](/infrastructure/fleet).

::: warning Three copies, one source of truth
`fleet-boot/` exists in all three worktrees (`ask-prod`, `ask`, `ask-flow`). **Cron and the
`.17` timers run the copy in `/home/nightfury/selfhosted/ask-prod/fleet-boot/`** (see
`crontab -l`), so a script change is not live on a schedule until it reaches the `dev`
branch checked out in `ask-prod`. The remote hosts run *deployed copies*
(`~/ask-fleet-boot.sh` everywhere, `~/fleet-boot/*` on `.231`) that only change when
`deploy.sh` is re-run. Scripts resolve siblings relative to their own path
(`fleet-boot/rotate-daily.sh:35`) precisely so a prod cron never reaches into a
development worktree.
:::

::: info All three copies match (checked 2026-09-30)
Every file in `fleet-boot/` is identical in `ask-prod`, `ask` and `ask-flow`, and the deployed
`~/ask-fleet-boot.sh` and `/etc/systemd/system/ask-fleet-boot.service` on all four hosts match
the repo. The lab stack reached `dev`'s `update-ask.sh` and
`update-images.sh` in `1ee2bca1` (2026-09-24 UTC), and the 2026-09-27 app restart and Redis probe in
`aeb6f4fa`. Check with
`diff -q /home/nightfury/selfhosted/{ask-flow,ask-prod}/fleet-boot/update-images.sh`.
:::

## Summary

| Script | Runs on | Trigger | Purpose |
|---|---|---|---|
| `ask-fleet-boot.sh` + `ask-fleet-boot.service` | .17, .160, .171, .231 (as `~/ask-fleet-boot.sh`) | systemd oneshot, once per boot: enabled at boot on .231; on the WSL hosts disabled and pulled in by `fleet-boot.timer` ~75 s after boot | Reconcile compose stacks onto fresh networks, warm resident models |
| `deploy.sh` | .17 (manual) | manual | Push the boot script + unit to all hosts (enable it on bare metal only); sync `~/fleet-boot` on .231 |
| `rebuild-ask.sh` | .17 | manual (every deploy) | Build + recreate one Ask app stack, health-check, reclaim |
| `reclaim-space.sh` | .17 (also .231 copy) | called by `rebuild-ask.sh` / `update-images.sh`; manual | Prune all unused build cache + dangling images |
| `docker-maintenance.sh` | .17 | cron `30 4 * * *` | Conservative daily prune, disk warning, btree `amcheck` |
| `memory-consolidate-nightly.sh` | .17 | cron `45 3 * * *` | Drive the memory consolidation sweep on the named app stacks |
| `expire-uploads-daily.sh` | .17 | cron `15 4 * * *` | Drive the upload TTL sweep on all three app stacks |
| `rotate-daily.sh` | .17 and .231 | cron `0 5 * * *` | Nightly Mullvad exit-IP rotation via `rotate-mullvad.sh` |
| `rotate-mullvad.sh` | .17 / .231 | manual; called by `rotate-daily.sh` | Inspect / rotate / repin gluetun exits; clear engine health |
| `update-images.sh` | .17 / .231 | called by `update-ask.sh` / `update-public-search.sh`; manual | Pull sidecar images, recreate with VPN overlay, restart the Ask app if a sidecar changed under it, verify (incl. the search-path Redis probe), reclaim |
| `update-ask.sh` + `fleet-update-ask.{service,timer}` | .17 | systemd timer, Sun 04:30 | Weekly sidecar image update for lab (canary), prod, staging |
| `update-public-search.sh` + `fleet-update-public-search.{service,timer}` | .231 (`~/fleet-boot`) | systemd timer, Sun 04:00 | Weekly update of public SearXNG + degoog |
| `check-crawl4ai-version.sh` | .231 (`~/fleet-boot`) | second `ExecStart` of the public-search service | Notify-only check for a newer crawl4ai release |
| `update-ollama-fleet.sh` / `update-ollama.sh` | driver on .17; worker on every host | cron `30 3 * * 0` on .17 | Weekly native-Ollama upgrade + re-pin resident models |
| `create-app-user.sh` | .17 | manual (once per stack) | Create the restricted `app_user` Postgres role for RLS |
| `keep-warm.sh` | .231 unit `ask-keep-warm.service` | **disabled** | Ping GPU services every 8 s to hold P0 clocks |
| `gpu-idle-log.sh` | anywhere with ssh to the GPU boxes | manual | Sample GPU power state every 5 min |
| `degoog-engine-watchdog.py` | .231 unit `degoog-engine-watchdog.service` | **disabled** | Suspend/restore degoog engines upstream is blocking |

Not in `fleet-boot/` but part of the same automation: the crawl4ai RAM watchdog
`~/selfhosted/crawl4ai/memory-watchdog.sh` (.231 cron `*/15`, see
[Runbooks → crawl4ai](/operations/runbooks#crawl4ai-memory-saturation-slow-retrieval)) and the
`lan_automation` units on every host (`fleet-boot.service`, started by `fleet-boot.timer` on the
WSL hosts and enabled at boot on .231; `fleet-sentinel.timer`; `fleet-update.timer`), which live
in a separate directory (`/home/nightfury/selfhosted/lan_automation`, not a git repository on .17).

### Nightly / weekly schedule

```mermaid
flowchart LR
  subgraph daily [".17 daily (crontab)"]
    M["03:45 memory-consolidate-nightly.sh<br/>prod staging lab"] --> A["04:15 expire-uploads-daily.sh"] --> B["04:30 docker-maintenance.sh"] --> C["05:00 rotate-daily.sh<br/>ask-prod ask-staging ask-lab"]
  end
  subgraph d231 [".231 daily (crontab)"]
    D["04:30 ~/docker-maintenance.sh (host-local copy)"] --> E["05:00 ~/fleet-boot/rotate-daily.sh<br/>public-searxng degoog"]
    W["*/15 crawl4ai memory-watchdog.sh"]
  end
  subgraph weekly ["Sunday"]
    F[".17 03:30 update-ollama-fleet.sh"] --> G[".231 04:00 fleet-update-public-search.timer"] --> H[".17 04:30 fleet-update-ask.timer"]
  end
```

The times are staggered on purpose: the memory sweep runs first, in quiet hours; the upload
sweep runs before the prune; and the Mullvad rotation runs after both (`fleet-boot/rotate-daily.sh:17`,
`fleet-boot/expire-uploads-daily.sh:11`).

---

## `ask-fleet-boot.sh` and `ask-fleet-boot.service`

**Purpose.** Reboot hardening. On the WSL2 hosts a reboot or Docker restart leaves two
things that `restart: unless-stopped` cannot fix (`fleet-boot/ask-fleet-boot.sh:5`):

1. a container pinned to a Docker network ID that no longer exists, so it never starts;
2. Ollama with no model resident (`OLLAMA_KEEP_ALIVE=-1` pins a model only *after* its
   first load), so the first real request pays a cold load.

**Where / trigger.** Deployed as `/home/nightfury/ask-fleet-boot.sh` on .17, .160, .171 and
.231 and run once per boot by the systemd oneshot `ask-fleet-boot.service`
(`fleet-boot/ask-fleet-boot.service`: `Type=oneshot`, `RemainAfterExit=yes`,
`User=nightfury`, `After=docker.service ollama.service network-online.target`,
`WantedBy=multi-user.target`). How it is started depends on the platform:

| Host | Unit state | Started by |
|---|---|---|
| .231 (bare metal, real `docker.service`) | `enabled` | `multi-user.target` at boot (and `fleet-boot.service`) |
| .17, .160, .171 (WSL2 + Docker Desktop) | **`disabled`** | `fleet-boot.timer` (`OnBootSec=75s`) → `fleet-boot.service`, which `Wants=` and `After=` `ask-fleet-boot.service` |
| .171 only (additionally) | — | a host-local `ask-fleet-boot.timer` (`OnBootSec=45s`, enabled, not in this repo and not deployed by `deploy.sh`) also starts the unit after boot. Verified 2026-09-30; the other three hosts have no such timer. A timer is not on the boot path, so it does not break the WSL rule. |

**Why not at boot on WSL.** Docker Desktop attaches its WSL integration only after systemd
reports boot finished, so a unit in `multi-user.target` that waits for Docker deadlocks the
boot. It hung Serenity for about 8 minutes on 2026-09-29, after `deploy.sh` had enabled the unit
everywhere on 2026-09-23. Never enable it (or anything that waits for Docker) at boot on a WSL
host ([D41](/history/decisions#d41-on-wsl-hosts-nothing-that-waits-for-docker-is-enabled-at-boot),
[runbook](/operations/runbooks#wsl-host-hangs-at-boot)). The `lan_automation`
`fleet-boot.service` defers Ask recovery to this unit: its `Wants=` pulls the unit into the same
transaction, so `After=` really orders the two, and on a WSL host that `Wants=` is also what
starts the disabled unit at all. Check with `systemctl is-enabled ask-fleet-boot.service`
(`disabled` on .17/.160/.171, `enabled` on .231) and
`systemctl show ask-fleet-boot.service -p WantedBy` (only `fleet-boot.service` on a WSL host).

**Args / exit code.** None. Always exits `0` (`fleet-boot/ask-fleet-boot.sh:286`) — failures are
reported only as log lines (`needs a human`, `STILL UNHEALTHY`, `warm FAILED`). Read them with
`journalctl -u ask-fleet-boot.service -b -o cat`.

**Behaviour.** Host-aware: it branches on `hostname` (`fleet-boot/ask-fleet-boot.sh:220`).

| Host | Actions |
|---|---|
| `NightFuryX` (.17) | `reconcile` reranker-qwen, the three ingestors (prod / `docker-compose.staging.yaml` / `docker-compose.lab.yaml`), ask-whisper; `warm qwen3-vl:4b`; `warm_whisper`; then `reconcile_app_stack` for prod/staging/lab, `ensure_vpn_search` for each env's gluetun+searxng, and `reconcile` model-manager (`:221-261`). |
| `NightFuryS` (.160) | `reconcile` embedder (it preloads its own model). |
| `Serenity` (.171) | `warm gemma4:12b` (`:267`). |
| `MiniNightFury` (.231) | `reconcile` crawl4ai and flaresolverr only — **never** the retired Ask stacks (`:269-280`). |

The helper functions, each escalating only when something is actually broken, so a healthy
service is never reloaded:

- `wait_docker` (`:24`) — polls `docker info` for up to 120 s. On .17 the oneshot can fire
  before Docker Desktop's engine and `/dev/net/tun` are ready.
- `reconcile <dir> <container> [file]` (`:39`) — `up -d`; if the container is not running
  3 s later, `down && up -d` onto a fresh network.
- `reconcile_app_stack` (`:79`) — gates on the app's **health**, not just running: `up -d` →
  (180 s) `up -d --force-recreate ask` → (180 s) full `down && up -d` → (240 s) log
  "needs a human". Step 2 is the automated fix for
  [prod crash-looping on ENOTFOUND after a reboot](/operations/runbooks#host-reboot-strands-prod-on-the-wrong-network).
- `ensure_vpn_search` (`:118`) — up to 6 attempts, 10 s apart, of `up -d gluetun searxng`.
  Needed because the app comes up healthy *without* gluetun, so `reconcile_app_stack` never
  notices a gluetun that lost the `/dev/net/tun` race (exit 127) and took searxng with it.
- `ensure_degoog` (`:151`) — same pattern for the per-env degoog stacks; its calls are
  commented out because degoog is disabled in every env (`:253-259`).
- `warm <model>` (`:178`) — waits for Ollama, then a `keep_alive=-1` generate.
- `warm_whisper` (`:201`) — `POST /v1/models/<model>` on `:8788`; speaches does not
  auto-download on a transcription request and ignores `PRELOAD_MODELS`.

**Gotchas.**
- A stale `~/ask-fleet-boot.sh` on .231 resurrected the retired Ask stacks at the
  2026-09-16 boot because `deploy.sh` did not target .231 then. After editing the script,
  **always run `deploy.sh`** — the repo copy is not what the hosts execute.
- The Serenity branch warms `gemma4:12b` (`granite4.2:8b` until 2026-10-17). `README.md` and
  `keep-warm.sh` agree with the script.
- Re-run by hand: `sudo systemctl start ask-fleet-boot.service` (or `~/ask-fleet-boot.sh`).
  Starting a disabled unit by hand is fine; only enabling it at boot is not.

## `deploy.sh`

**Purpose.** Push `ask-fleet-boot.sh` and `ask-fleet-boot.service` to every host and set the
unit's boot state **per platform**: enabled on bare metal, left disabled on WSL. Also syncs the
.231-only job scripts.

**Where / trigger.** Manual, from any worktree on .17. `HOSTS` is
`192.168.50.17 .160 .171 .231` (`fleet-boot/deploy.sh:26`). A host whose IP appears in
`hostname -I` is handled locally (`bash -c`) because .17 has no ssh key to itself
(`:30-37`); the rest go over ssh as `nightfury` with passwordless sudo.

**Enablement by platform** (`:44-53`, since 2026-09-29). After installing the unit and
`daemon-reload`, it runs `systemd-detect-virt --container` **on the host**: `wsl` → `systemctl
disable` and prints `script + unit deployed, left disabled (WSL)`; anything else → `systemctl
enable` and prints `script + unit deployed, enabled`. The decision is by platform, not IP, so a
new WSL host is safe by default. Before this change the script enabled the unit on every host,
which deadlocked Serenity's boot ([D41](/history/decisions#d41-on-wsl-hosts-nothing-that-waits-for-docker-is-enabled-at-boot)).
A copy of `deploy.sh` older than prod `e76c0d4d` (lab `21ecddf8`, staging `47d5b6d0`) still
enables it everywhere: don't run one.

**Args.** `./deploy.sh` pushes (and enables on bare metal); `./deploy.sh run` also starts the
service on each host and prints its last 10 journal lines (`:70-74`).

**Exit code.** `set -euo pipefail` — the first failing host aborts the loop non-zero; later
hosts are not updated.

**The .231 `~/fleet-boot` sync** (`:54-69`). .231 has no Ask worktree any more (the old
checkouts were deleted 2026-09-23), yet it still runs jobs for the public SearXNG and
degoog stacks. `deploy.sh` tars `rotate-daily.sh rotate-mullvad.sh update-public-search.sh
update-images.sh reclaim-space.sh check-crawl4ai-version.sh` plus
`fleet-update-public-search.{service,timer}` into `/home/nightfury/fleet-boot/`, copies the
two units into `/etc/systemd/system/`, and `enable --now`s the timer. .231's crontab
(`0 5 * * * /home/nightfury/fleet-boot/rotate-daily.sh public-searxng degoog`) points at
that copy. Editing any of those scripts therefore needs a `deploy.sh` re-run to reach .231.

## `rebuild-ask.sh`

**Purpose.** The only sanctioned way to rebuild an Ask app stack: build, recreate `ask`,
health-check, and **always** reclaim afterwards. Full walkthrough in
[Deploy → Rebuild](/operations/deploy#_3-rebuild-with-rebuild-ask-sh).

**Where / trigger.** .17, manual. `./rebuild-ask.sh {prod|staging|lab}`.

| Arg | Directory | Project | Port | Compose files |
|---|---|---|---|---|
| `prod` | `ask-prod` | `ask-stack` | 3738 | base + `vpn` |
| `staging` | `ask` | `ask-stack-admin-feature` | 3739 | base + `admin-feature` + `vpn` + `vpn.admin-feature` |
| `lab` | `ask-flow` | `ask-stack-lab` | 3742 | base + `lab` + `vpn.lab` |

(`fleet-boot/rebuild-ask.sh:13-39`)

**Exit codes.** `2` bad/missing arg; `1` build/`up` failed (no reclaim — keep the cache for a
retry, `:42-45`); `1` the port never returned 200 within ~6 min (72 × 5 s) — prints
`== FAILED ==` and skips reclaim so the previous (now dangling) image survives as the
fastest rollback (`:59-68`); `0` on `== done ==`.

**Gotchas.** Run it in the foreground, one env at a time. It builds only the `ask` service;
env-only changes need no rebuild (see [Deploy](/operations/deploy)).

## `reclaim-space.sh`

**Purpose.** After a rebuild, remove what the build left behind: `docker builder prune -f`
(**all** unused build cache) and `docker image prune -f` (dangling images only — never
`-a`, so tagged rollback images survive). Never touches containers, volumes or networks
(`fleet-boot/reclaim-space.sh:8-13`). Prints `df -h /` before and after.

**Where / trigger.** Called at the end of `rebuild-ask.sh` and `update-images.sh`; manual
otherwise. No args. Exit code is always that of the last `grep … || true`, i.e. `0`.

**Gotcha.** Because it deletes the previous dangling image, a deploy followed by reclaim has
no ready-made rollback image. Tag the running image before a risky prod deploy
([Deploy → Rollback](/operations/deploy)).

## `docker-maintenance.sh`

**Purpose.** Conservative daily hygiene for .17 (`fleet-boot/docker-maintenance.sh:6-11`):
dangling-image prune, build cache unused for 7+ days (`--filter until=168h`), a
`logger -t docker-maintenance` warning when `/` is ≥ 85 % after pruning, and a read-only
`bt_index_check` (amcheck) over every public btree index in `ask-postgres`,
`ask-postgres-admin-feature` and `ask-postgres-lab`.

**Why amcheck.** Postgres normally warns when the glibc collation version changes, but
`pg_database.datcollversion` is NULL on staging and cannot be set, so that alarm cannot fire;
`bt_index_check` detects the actual damage instead (`:40-51`). A hit logs
`WARNING: corrupt btree index in <container> — REINDEX required` to the journal.

**Trigger.** .17 cron `30 4 * * *`. .231 runs its own host-local `~/docker-maintenance.sh`
at the same time *(its contents are not in this repo; unverified whether it matches)*.
**Log:** `/home/nightfury/logs/docker-maintenance.log`, trimmed to 5000 lines. No args;
exits with the trim's status.

## `memory-consolidate-nightly.sh`

**Purpose.** There is **no in-app scheduler** for memory consolidation, so this cron is what runs
it (`fleet-boot/memory-consolidate-nightly.sh:2-10`). For each env it `POST`s
`/api/memory/consolidate`, which drops exact-duplicate confirmed memories and re-applies the
per-user cap (`MEMORY_MAX_PER_USER`). It makes no LLM calls; it is a cheap DB sweep. See
[memory & recall](/knowledge/memory-recall#how-to-schedule-memory-consolidation).

**Args.** `memory-consolidate-nightly.sh <prod|staging|lab>...` (at least one; no args → usage,
exit 2). Each name maps to its worktree and port (`:27-42`): prod → `ask-prod` / `:3738`,
staging → `ask` / `:3739`, lab → `ask-flow` / `:3742`. An unknown name is logged and skipped.

**Trigger.** .17 cron at 03:45. Once the script is on `dev` the line is
`45 3 * * * /home/nightfury/selfhosted/ask-prod/fleet-boot/memory-consolidate-nightly.sh prod staging lab`.

**Secret handling.** `MEMORY_CRON_SECRET` is read at run time from **that env's own** `.env`
(`:54`), never from another env's file, because the envs are meant to have distinct secrets.
The `Authorization` header is piped to `curl -H @-` on stdin (`:60-62`), so the value never
appears in `argv`, `ps` output, the crontab or the log. An env with no secret is logged as
"skipping".

**Log.** `~/.local/state/fleet-boot/memory-consolidate.log`, last 2000 lines: one
`===== <time> memory-consolidate (<envs>) =====` header per run and one
`<env> :<port> -> <code> <body>` line per env. **200** with `{"users":N,"merged":M}` is success;
**503** means the env has no `MEMORY_CRON_SECRET` (the route fails closed, `lib/auth/cron-auth.ts`);
**401** means the secret in `.env` does not match the running container's. The script's own exit
code is that of the log trim, so read the log rather than the exit status.

## `expire-uploads-daily.sh`

**Purpose.** There is **no in-app scheduler** for the upload TTL — this cron is what
actually expires idle uploads (`fleet-boot/expire-uploads-daily.sh:4-9`). It `POST`s
`/api/maintenance/expire-uploads` on `:3738`, `:3739` and `:3742` with a bearer token; the
route (gated by `checkIngestAuth`) unlinks bytes + `.chunks.json` of uploads whose chat has
been idle past `UPLOAD_TTL_DAYS` and tombstones the row `status='expired'`. See
[RAG & uploads](/knowledge/rag-uploads) and [Ingestor](/knowledge/ingestor).

**Trigger.** .17 cron `15 4 * * *`. **Log:**
`~/.local/state/fleet-boot/expire-uploads-daily.log` (last 2000 lines), one line per port
with the HTTP code and response body.

**Gotchas.** The token (`INGEST_API_TOKEN`) is read at runtime from
`/home/nightfury/selfhosted/ingestor/.env` (`:17`); if absent, the run logs "skipping" and
nothing expires. The same token must therefore be valid on all three stacks. The job was lost
once in the .231 → .17 migration (crontabs do not migrate), so check `crontab -l` after any
host move.

## `rotate-daily.sh`

**Purpose.** Unattended nightly Mullvad rotation: for each named stack, run
`rotate-mullvad.sh rotate <stack> --clear-health`.

**Why a fixed cadence rather than on a signal** (`fleet-boot/rotate-daily.sh:4-10`): SearXNG
logs per-engine CAPTCHA/suspension lines while search as a whole still works, so a
log-driven trigger would fire constantly; and many IPs from one ASN in quick succession is a
*stronger* bot signal than steady traffic from one address. `--clear-health` is mandatory
because Ask suspends engines by name for 30 minutes (`lib/search/engine-health.ts`); without
it the fresh IP inherits the old IP's suspensions.

**Trigger / args.** `rotate-daily.sh [stack ...]` (default `all`). Each host passes only the
stacks it runs, otherwise the others log "not running" and the job exits 1 nightly:

- .17: `0 5 * * * …/ask-prod/fleet-boot/rotate-daily.sh ask-prod ask-staging ask-lab`
- .231: `0 5 * * * /home/nightfury/fleet-boot/rotate-daily.sh public-searxng degoog`

**Exit / log.** A `flock` on `/tmp/fleet-boot-rotate.lock` makes a concurrent run log
"skipped" and exit 0. The script's own exit is that of the log trim; the rotation status is
written as `--- exit status: N ---` in `~/.local/state/fleet-boot/rotate-daily.log` (last
2000 lines). Logs live outside the repo so `git add -A` cannot commit them (`:44-45`).

## `rotate-mullvad.sh`

**Purpose.** Inspect and change the Mullvad exit of every gluetun-fronted stack.

**Targets** (`fleet-boot/rotate-mullvad.sh:78-93`): `ask-prod`, `ask-staging`, `ask-lab`,
`degoog`, `degoog-prod`, `degoog-staging`, `degoog-lab`, `public-searxng`, or `all`. Each row
names the gluetun container, the Redis holding engine health (Ask stacks only), the stack's
own directory and compose files, the dependent service and the env var that feeds
`SERVER_HOSTNAMES`.

| Verb | Effect |
|---|---|
| `status` (default) | Print the current exit IP of every target (`:208`). |
| `health <stack>` | List `enginehealth:*` keys (breaches, remaining suspension) — read-only (`:224`). |
| `servers [city]` | List Mullvad US cities / hostnames and hosting provider (`:251`). |
| `rotate <stack\|all>` | Stop/start the tunnel through gluetun's **control server** (`PUT /v1/vpn/status`), wait for a new non-residential egress (`:292`). |
| `pin <stack> <hostname>` / `city <stack> <prefix>` | Recreate gluetun with a new server env var, then force-recreate the dependent service (`:320`). |

Flags: `--clear-health` (drop `enginehealth:*` for that stack), `--dry-run`, `--isp NAME`
(pick a hosting provider within a city), `--count N` (pool size, default 6).

**Exit codes.** `2` unknown flag / stack / missing value; `1` any egress check failed or the
hostname is not in Mullvad's list; `0` otherwise.

**Gotchas.**
- **Never `docker restart gluetun`.** SearXNG/degoog use `network_mode: service:gluetun`;
  restarting gluetun leaves them "running" in a dead namespace (LAN UI returns 000) until
  force-recreated (`:4-12`). `rotate` avoids this by reconnecting in place; `pin`/`city`
  force-recreate the dependent for you.
- `pin`/`city` pass the new value only on that command line. To survive the next
  `up -d`, write it to the stack's `.env` or the compose default (`:354`).
- A rotate prints `control server refused (is gluetun-auth.toml mounted?)` if the control
  server auth file is missing from the gluetun container.
- The egress check treats the residential IP as failure; a 200 from the app alone does not
  prove the tunnel is up.

## `update-images.sh`

**Purpose.** Pull newer images for the *sidecars* of a stack, recreate with the VPN overlay,
restart the Ask app if a sidecar changed under it, verify, then reclaim. `--ignore-buildable`
skips Ask's own image (built from source), so this never updates the app code
(`fleet-boot/update-images.sh:218-252`).

**Args.** `./update-images.sh [--dry-run] [ask-prod|ask-staging|ask-lab|degoog|public-searxng|all]`.
The `ask-lab` entry (added 2026-09-24, `fleet-boot/update-images.sh:52,64,74`) recreates the lab
from its own `ask-flow` worktree with project `ask-stack-lab` and the lab VPN overlay. It exists
so that lab experiments run on the same sidecar versions they will later be ported onto.

**App restart after a sidecar recreate** (since 2026-09-27, `:81-132`, `:268-296`). `up -d`
recreates any sidecar whose image changed (redis, postgres, searxng, gluetun, kokoro) but leaves
the running `ask` container alone, and the app keeps long-lived connections to those sidecars.
On 2026-09-27 a recreated redis wedged the app's Redis clients and every balanced/quality first
search hung for hours while this script reported success
([runbook](/operations/runbooks#search-hangs-after-a-redis-restart)). So for an Ask stack the
script records every non-app container's id and start time before `up -d` and compares after:

- a sidecar changed and the app was not itself restarted → `docker restart <app>`, then wait up
  to 180 s for `healthy` (`-- sidecars changed under the running app; restarting ask`,
  `ok   ask healthy after restart`);
- the app was (re)started by `up -d` too → nothing more (`… no restart needed`);
- nothing changed → `-- no sidecar changed; ask left running`.

It uses `docker restart`, never a recreate: restart keeps the container and its network
attachments, while a recreate is what can strand prod off `ask-stack_default`
([runbook](/operations/runbooks#host-reboot-strands-prod-on-the-wrong-network)). The restart
drops any in-flight turn, which at 04:30 on a Sunday is acceptable. Postgres is a sidecar too,
so a new `pgvector` image also restarts the app.

**Verification** (`:196`, `:297-322`): after a 20 s wait, each stack's URLs must return 200 (prod
`:3738` + its SearXNG UI `:3741`; staging `:3739` + `:3740`; lab `:3742` + `:3743`; degoog
`:4444` + `nogoog.hbqnexus.win`; public SearXNG `:8127` + `search.hbqnexus.win`). For an Ask
stack it then runs the **search-path Redis probe**: `docker exec <app> node -e …` fetches
`GET http://127.0.0.1:3000/api/advanced-search` with the bearer read from the container's own
`INGEST_API_TOKEN` (`PROBE_JS`, `:127-132`), so the token never leaves the container or appears
in the log. It tries up to 3 times, 5 s apart, because the route's client connects lazily:
`200` → `ok   search redis probe …`; `405` (an app build older than the probe) → `WARN … not
verified`; anything else → `FAIL` and `<stack>:search-redis`. Finally, if the stack has a
gluetun, its egress must not be the residential IP (asked of Cloudflare, then icanhazip and
ifconfig.co; not ipinfo.io, which refuses many Mullvad exits). The homepage alone proves nothing about
search: on 2026-09-27 it answered 200 while every first search hung.

**A failed pull** (since 2026-09-29, `:239-256`). The pull runs as
`docker compose … pull --ignore-buildable | grep … | sed …`, and the script reads compose's own
exit status from `PIPESTATUS[0]` right after it (the pipeline's status would be `grep`'s, which
is 1 on empty output). A non-zero status prints
`   FAIL pull (docker compose pull exited N) — continuing with the images already present` and
records `<stack>:pull`. The stack still goes through recreate and verification: images that did
pull are applied, a failed one leaves the old image in place, and the checks confirm the stack
still serves. Later stacks still run. Before this fix the status was never checked, so the lab's
pull failure on 2026-09-27 ended with `All stacks updated and verified.`
([known issue](/history/known-issues#image-pull-failures-are-swallowed-by-update-images-sh)).

**Rollback** (since 2026-12-23, `:135`, `:322-333`), for `degoog` and `public-searxng` only. They
follow upstream `:latest` unattended, so before recreating, each changed image is tagged
`fleet-rollback/<stack>-<service>:previous` (one tag per service, safe from the nightly prune).
If the recreate, a URL or the tunnel check then fails, those images are put back, the stack is
recreated and checked again, and the run reports `<stack>:rolled-back`, or
`<stack>:rollback-failed` when the old images fail too. Ask's own stacks are never rolled back
by the script: undoing a database or Redis upgrade under a running app needs a person. Tests:
`fleet-boot/update-images.test.sh`.

**Exit codes.** `0` all verified (or dry run); `1` any `nodir` / `pull` / `up` / `app-restart` /
`app-health` / URL / `search-redis` / `tunnel` failure, listed as `FAILED: …` (`:349-352`). A rolled-back update also exits `1`.

**Does updating lose settings?** No — everything authored is on a bind mount or named
volume; only anonymous volumes holding regenerated config/cache are discarded
(`:5-27`).

**Gotcha.** `ask-prod` must be recreated from the `ask-prod` directory and `ask-staging` from
`ask`. The base compose is `name: ask-stack`, so running prod from the staging worktree
would bring prod up on **staging's `.env`** while still passing the :3738 health check
(`:39-44`).

## `update-ask.sh` + `fleet-update-ask.{service,timer}`

Weekly wrapper that runs `update-images.sh` for **`ask-lab`, then `ask-prod`, then
`ask-staging`** (`fleet-boot/update-ask.sh:32-34`), logging to
`/home/nightfury/selfhosted/logs/update-ask.log`. Driven on .17 by `fleet-update-ask.timer`
(`OnCalendar=Sun *-*-* 04:30:00`, `Persistent=true`, `RandomizedDelaySec=300`), whose service
`ExecStart`s `/home/nightfury/selfhosted/ask-prod/fleet-boot/update-ask.sh`. It refreshes
postgres/redis/searxng/gluetun/kokoro images only, never the app build; since 2026-09-27 it
restarts the app container when one of those changed under it (see above). Accepts `--dry-run`.

- **Lab first, as a canary.** A sidecar image that breaks shows up on the experimentation stack,
  earlier in the log than prod's result.
- **A failure does not stop the later stacks.** Each `update-images.sh` call is independent. The
  exit code is that of the `tee` pipeline, so a failed stack shows up only in the log (`FAILED: …`).
- **The weekly lab recreate drops any `FLOW_VARIANT` set from a shell** for an experiment. Re-set
  it after Sunday 04:30 if an A/B spans the weekend (see [evaluation](/operations/evaluation)).
- `update-images.sh` runs a local `docker compose`, which is why each host has its own wrapper.
- **Read the log after each run.** Per stack, expect `ok` for both URLs, for
  `search redis probe` and for the tunnel, and either `restarting ask…` + `healthy after
  restart` or `no sidecar changed`. A failed pull shows as `FAIL pull (docker compose pull
  exited N)` and `FAILED: <stack>:pull` (since 2026-09-29; before that a failed pull, such as
  the lab's `failed commit on ref` on 2026-09-27, was not flagged).

## `update-public-search.sh` + `fleet-update-public-search.{service,timer}`

**Purpose.** Weekly pull + recreate of the **public** search stacks on .231: degoog
(`:4444`, `nogoog.hbqnexus.win`) and public SearXNG (`search.hbqnexus.win`) via
`update-images.sh`. Both run upstream `:latest`. Both are attempted even if the first fails
(no `set -e`). Accepts `--dry-run`. Log:
`/home/nightfury/selfhosted/logs/update-public-search.log`.

**Trigger.** .231 `fleet-update-public-search.timer` (`OnCalendar=Sun *-*-* 04:00:00`,
`Persistent=true`, `RandomizedDelaySec=300`). The service runs as `nightfury` with two
`ExecStart`s: `update-public-search.sh`, then `-check-crawl4ai-version.sh` (the leading `-`
means a failure of the check does not fail the unit). Both point at
`/home/nightfury/fleet-boot/` — the copy synced by `deploy.sh`.

**Gotcha.** The public degoog on `:4444` has human users; it is not orphaned even though no
Ask env references it ([Runbooks → degoog](/operations/runbooks#degoog)).

## `check-crawl4ai-version.sh`

**Purpose.** **Notify-only** check for a newer `unclecode/crawl4ai` tag. crawl4ai is pinned,
not `:latest`, because minor/major bumps have broken the API before (0.9.0 required auth
tokens and removed request fields); patch bumps are low risk
(`fleet-boot/check-crawl4ai-version.sh:4-11`).

It reads the pin from `/home/nightfury/selfhosted/crawl4ai/docker-compose.yaml`, lists Docker
Hub tags, and appends one line to `update-public-search.log`: up to date, `PATCH (bug-fix,
low risk)`, or `MINOR/MAJOR (BREAKING RISK …)`. It never changes anything; applying a bump
is a reviewed manual edit of `crawl4ai/docker-compose*.yaml` followed by
`docker compose -p crawl4ai pull && up -d`. Exit code is that of `tee` (normally 0).

## `update-ollama-fleet.sh` and `update-ollama.sh`

**Purpose.** Weekly upgrade of the **native** Ollama (a systemd service, not a container) on
every host. `update-ollama.sh` is the per-host worker, deployed as `~/update-ollama.sh`: it
records resident models (`/api/ps`), runs the official `install.sh` (updates the binary and
restarts the service — needs passwordless sudo), waits for `/api/tags`, then re-pins each
previously resident model with a `keep_alive=-1` generate so the GPU is not left cold
(`fleet-boot/update-ollama.sh:13-31`). It prints `host: ollama A -> B | re-pinned: …`.

`update-ollama-fleet.sh` is the driver: runs `~/update-ollama.sh` locally on .17 and over ssh
(`BatchMode`) on .160, .171 and .231, printing `update FAILED` / `unreachable` per host but
continuing. **Trigger:** .17 cron `30 3 * * 0`. **Log:**
`~/.local/state/fleet-boot/update-ollama.log` (last 2000 lines).

**Gotchas.** `deploy.sh` does **not** distribute `update-ollama.sh`; a changed worker must be
copied to each host's home by hand *(the current per-host copies were not compared with the
repo; unverified)*. On .17 the restart briefly interrupts the Ollama cloud proxy and vision
model, which is why it runs at 03:30 on Sunday.

## `create-app-user.sh`

**Purpose.** Create (or re-create) the restricted `app_user` Postgres role for one stack and
print the `DATABASE_RESTRICTED_URL=` line to put in that stack's `.env`. RLS policies only
apply when the runtime connects as a non-superuser, non-`BYPASSRLS` role; connecting as the
owner silently disables every policy (`fleet-boot/create-app-user.sh:5-9`). See
[Data layer](/infrastructure/data-layer) and [Security](/infrastructure/security).

**Usage.** `./create-app-user.sh <postgres-container>` — `ask-postgres` (prod),
`ask-postgres-admin-feature` (staging), `ask-postgres-lab` (lab). Honours `POSTGRES_DB` /
`POSTGRES_USER` (default `morphic`).

**Exit codes.** Non-zero if `openssl` is missing, `psql` fails, or the created role's
`rolsuper/rolbypassrls/rolcanlogin` is not exactly `f f t` (`:41`).

**Gotcha.** It drops and re-creates the role with a **fresh random password** every run, so
the running app loses its DB connection until the printed URL is written to `.env` and the
app container is recreated. The printed line contains a secret — do not paste it anywhere
but the gitignored `.env`.

## `keep-warm.sh` (disabled)

**Purpose.** WSL2 cannot lock GPU clocks, so an idle GPU drops to P8 and the first request
runs slowly (measured: classify 7 s cold vs 1.6 s warm). The script sends a tiny request to
the local LLM (`LOCAL_LLM_BASE_URL`, model `MEMORY_EXTRACTOR_MODEL_ID`), the reranker and the
embedder every `KEEP_WARM_INTERVAL` seconds (default 8) (`fleet-boot/keep-warm.sh:4-15`).
URLs and tokens come from the `.env` next to the worktree, or `KEEP_WARM_ENV_FILE`.

**Status.** The unit `ask-keep-warm.service` on .231 is **disabled and inactive** — the fleet
now runs demand-warm only. Its `ExecStart` points at
`/home/nightfury/selfhosted/fleet-boot/keep-warm.sh`, a path that no longer exists on .231
after the worktrees there were removed *(verified the unit text; the missing path is
unverified)*, so re-enabling it needs a new unit on the right host. It deliberately never
pings `:cloud` models (billed calls with no GPU to wake).

## `gpu-idle-log.sh`

Measurement aid written when keep-warm was disabled: every 300 s it ssh's to .171, .160 and
.17 and appends `nvidia-smi` name / pstate / SM clock / power to
`/home/nightfury/logs/gpu-idle.log` (or `$1`), trimmed to 5000 lines. Sampling is sparse on
purpose — polling `nvidia-smi` often can itself keep a GPU out of P8. Manual, runs until
killed; no scheduled instance was found.

## `degoog-engine-watchdog.py` (disabled)

**Purpose.** degoog (a third-party image) has no per-engine backoff, so every search re-hits
engines that are already refusing it; on 2026-07-25, 23 searches produced 46 Brave 429s and
burnt the shared egress IP. The watchdog drives degoog's own settings API instead of patching
it (`fleet-boot/degoog-engine-watchdog.py:1-25`):

1. Read `DEGOOG_SETTINGS_PASSWORDS` from `/home/nightfury/selfhosted/degoog/.env`, log in.
2. Restore any engine *it* suspended whose cooldown expired.
3. Count breaches in `docker logs --since <LOOKBACK>m <container>`; suspend an engine with
   ≥ `DEGOOG_FAIL_THRESHOLD` (5) in `DEGOOG_LOOKBACK_MINUTES` (10) for
   `DEGOOG_COOLDOWN_MINUTES` (30).

Safety rules: only re-enable what it disabled (state in `DEGOOG_WATCHDOG_STATE`, default
`/home/nightfury/logs/degoog-watchdog.json`); never suspend the last healthy core engine
(`CORE_ENGINES`, `:55`); do nothing on any error. Other env: `DEGOOG_URL` (default
`http://localhost:4444`), `DEGOOG_CONTAINER` (default `degoog-degoog-1`).

**Args / exit.** `--dry-run`; `--loop SECONDS` to run forever. Single-shot exits `1` on error
or failed login, `0` otherwise.

**Status.** `degoog-engine-watchdog.service` on .231 (`--loop 300`, `Restart=always`) is
**disabled and inactive**, and like keep-warm its `ExecStart` points at the removed
`/home/nightfury/selfhosted/fleet-boot/` path.

---

## Changing a fleet script

1. Edit in the lab worktree, commit, and port to `dev` like any other change
   ([Deploy](/operations/deploy)); `fleet-boot/*` is expected to be identical in all worktrees.
2. Scheduled jobs on .17 pick up the change once `ask-prod` is on the new `dev` — no rebuild.
3. If you changed `ask-fleet-boot.sh`, its unit, or any file in the .231 sync list, run
   `./deploy.sh` (optionally `run`) so the hosts get the new copy.
4. Never add a systemd unit that waits for Docker to `multi-user.target` on a WSL host (.17,
   .160, .171): it deadlocks the boot. Start it from a timer after boot, or pull it in from
   `fleet-boot.service` ([D41](/history/decisions#d41-on-wsl-hosts-nothing-that-waits-for-docker-is-enabled-at-boot)).
5. New cron entries: keep them pointing at `…/ask-prod/fleet-boot/`, export a full `PATH`
   (cron's is near-empty — see `fleet-boot/rotate-daily.sh:28`), log under
   `~/.local/state/fleet-boot/`, and bound the log with a `tail -n` trim.
