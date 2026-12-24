#!/usr/bin/env bash
# Pull newer images for every stack we run, recreate the containers, then
# reclaim the space the old layers left behind.
#
# DOES UPDATING AN IMAGE LOSE OUR SETTINGS?  No.
#
# An image update replaces the container's own filesystem layers. Anything on a
# bind mount or a named volume lives OUTSIDE those layers and is untouched.
# Everything we configure is on one or the other:
#
#   bind mounts (files in git / on disk — always survive)
#     ask/searxng-settings.yml                -> prod ask searxng  /etc/searxng/settings.yml
#     ask/searxng-settings.admin-feature.yml  -> staging  "        /etc/searxng/settings.yml
#     ask-flow/searxng-settings.yml           -> lab      "        /etc/searxng/settings.yml
#     <worktree>/searxng-limiter.toml         -> every ask searxng instance
#     searxng/settings.yml                    -> public searxng
#     degoog/data                             -> degoog plugin + server settings
#     degoog/valkey-data                      -> degoog cache
#
#   named volumes (survive recreate; only `docker compose down -v` removes them)
#     ask-searxng-data, ask-searxng-data-admin-feature, ask-searxng-data-lab,
#     searxng_searxng-valkey-data
#     postgres + redis data volumes
#
# The only things discarded are ANONYMOUS volumes (/etc/searxng, /var/cache/
# searxng), which hold generated config and cache that the image regenerates on
# boot. Nothing we authored lives there.
#
# The VPN overlays matter here: without them a stack comes back on the
# residential IP, silently losing Google. Every invocation below passes them.
#
# Usage:
#   ./update-images.sh            # all stacks
#   ./update-images.sh degoog     # one stack by name
#   ./update-images.sh --dry-run  # show what would be pulled, change nothing

set -uo pipefail

# PROD runs from the ask-prod worktree; STAGING runs from the ask worktree.
# These MUST NOT be conflated: base docker-compose.yaml is `name: ask-stack`
# (= prod), so recreating the ask-prod stack from $ASK (staging) would rebuild
# prod on STAGING's .env — wrong DATABASE_RESTRICTED_URL and OLLAMA_MODELS —
# while still reporting a green :3738 health check. Same class as the
# model-manager mis-wiring fixed 2026-08-09.
ASK_PROD=/home/nightfury/selfhosted/ask-prod
ASK=/home/nightfury/selfhosted/ask
# LAB runs from its own ask-flow worktree (same rule: never recreate a stack
# from another stack's worktree — compose reads that worktree's .env). Lab is
# included so its sidecars (postgres/redis/searxng/gluetun/tts) track prod's
# instead of silently drifting; experiments there should run on the same
# sidecar versions they'll be ported onto.
ASK_LAB=/home/nightfury/selfhosted/ask-flow
DEGOOG=${DEGOOG:-/home/nightfury/selfhosted/degoog}
PUBLIC_SEARXNG=/home/nightfury/selfhosted/searxng

DRY_RUN=false
[[ "${1:-}" == "--dry-run" ]] && { DRY_RUN=true; shift; }
ONLY="${1:-all}"

# name | dir | project | compose file args
STACKS=(
  "ask-prod|$ASK_PROD|ask-stack|-f docker-compose.yaml -f docker-compose.vpn.yaml"
  "ask-staging|$ASK|ask-stack-admin-feature|-f docker-compose.yaml -f docker-compose.admin-feature.yaml -f docker-compose.vpn.yaml -f docker-compose.vpn.admin-feature.yaml"
  "ask-lab|$ASK_LAB|ask-stack-lab|-f docker-compose.yaml -f docker-compose.lab.yaml -f docker-compose.vpn.lab.yaml"
  "degoog|$DEGOOG|degoog|-f docker-compose.yaml -f docker-compose.vpn.yaml"
  "public-searxng|$PUBLIC_SEARXNG|searxng|-f docker-compose.yaml -f docker-compose.vpn.yaml"
)

# Endpoint to prove each stack still serves after the update. A pull that
# leaves a stack down is worse than not pulling at all.
declare -A HEALTH=(
  [ask-prod]="http://localhost:3738/ http://localhost:3741/"
  [ask-staging]="http://localhost:3739/ http://localhost:3740/"
  [ask-lab]="http://localhost:3742/ http://localhost:3743/"
  [degoog]="http://192.168.50.231:4444/ https://nogoog.hbqnexus.win/"
  [public-searxng]="http://192.168.50.231:8127/ https://search.hbqnexus.win/"
)

failed=()

# ---------------------------------------------------------------------------
# Ask app restart after sidecar recreates (incident 2026-09-27).
#
# `up -d` recreates any sidecar whose image changed (redis, postgres, searxng,
# gluetun) but leaves the running `ask` app alone. The app holds long-lived
# connections to those sidecars; on 2026-09-27 a recreated redis left the
# app's module-level Redis clients wedged, and every balanced/quality first
# search hung for 300s while the homepage kept answering 200 — so the old
# homepage-only check reported "verified". Two fixes live here:
#
#   1. If any sidecar container changed (new id or new start time) and the
#      app itself was not recreated, `docker restart` the app. restart keeps
#      the container and its network attachments (never recreate here: a
#      recreate is what can strand prod off ask-stack_default).
#   2. Verify the SEARCH path's Redis dependency, not just the homepage: the
#      token-gated GET /api/advanced-search probe PINGs Redis through the
#      route's own client and fires no web search. It runs inside the app
#      container so the internal token never leaves it.
# ---------------------------------------------------------------------------

# "<service> <container-id> <started-at>" for every running non-app container.
sidecar_state() { # <files> <project>
  docker compose $1 -p "$2" ps -q 2>/dev/null |
    xargs -r docker inspect -f '{{index .Config.Labels "com.docker.compose.service"}} {{.Id}} {{.State.StartedAt}}' 2>/dev/null |
    grep -v '^ask ' | sort
}

# The stack's app container id, or empty for non-Ask stacks (degoog/searxng).
app_container() { # <files> <project>
  docker compose $1 -p "$2" ps -q ask 2>/dev/null | head -1
}

app_started() { # <container>
  docker inspect -f '{{.Id}} {{.State.StartedAt}}' "$1" 2>/dev/null
}

# Wait until the app reports healthy (its healthcheck: 30s interval).
wait_app_healthy() { # <container> <max-seconds>
  local i
  for i in $(seq 1 "$2"); do
    [[ "$(docker inspect -f '{{if .State.Health}}{{.State.Health.Status}}{{else}}{{.State.Status}}{{end}}' "$1" 2>/dev/null)" == healthy ]] && return 0
    sleep 1
  done
  return 1
}

# Redis probe through the advanced-search route (see app/api/advanced-search/
# route.ts GET). Prints "<status> <body>"; 405 = an app build that predates it.
PROBE_JS="const t=setTimeout(()=>{console.log('000 probe timed out');process.exit(0)},15000);fetch('http://127.0.0.1:3000/api/advanced-search',{headers:{authorization:'Bearer '+(process.env.INGEST_API_TOKEN||'')}}).then(async r=>{console.log(r.status+' '+(await r.text()).slice(0,200));process.exit(0)}).catch(e=>{console.log('000 '+e.message);process.exit(0)})"
search_redis_probe() { # <container>
  timeout 30 docker exec "$1" node -e "$PROBE_JS" 2>/dev/null || echo "000 docker exec failed"
}

# ---------------------------------------------------------------------------
# Rollback, for the stacks without the Ask app (degoog, public searxng).
#
# They follow upstream :latest unattended, so a bad release would otherwise
# stay up until someone noticed. Before pulling, every running image is noted
# and tagged fleet-rollback/<stack>-<service>:previous (one tag per service:
# a shared one ends up on whichever image came last, and an untagged image is
# pruned). If the update then fails its checks, those images are put back.
# Ask's own stacks are left alone: their app is built here, not pulled, and
# rolling back a database or redis under it is a decision for a person.
# ---------------------------------------------------------------------------
VERIFY_SETTLE=${VERIFY_SETTLE:-20}
VERIFY_RETRY_WAIT=${VERIFY_RETRY_WAIT:-5}
HOME_IP=73.162.193.80

# "<service> <image ref> <image id>" for every container of the stack.
running_images() { # <files> <project>
  docker compose $1 -p "$2" ps -q 2>/dev/null |
    xargs -r docker inspect -f '{{index .Config.Labels "com.docker.compose.service"}} {{.Config.Image}} {{.Image}}' 2>/dev/null
}

# The lines of <running_images output> whose ref now points at another image.
changed_images() { # <running_images output>
  local svc ref id
  while read -r svc ref id; do
    [[ -n "$id" && "$(docker image inspect "$ref" --format '{{.Id}}' 2>/dev/null)" != "$id" ]] && echo "$svc $ref $id"
  done <<<"$1"
}

# Keep each outgoing image under its own tag, safe from image prunes.
keep_previous() { # <stack> <changed_images output>
  local svc ref id
  while read -r svc ref id; do
    [[ -n "$id" ]] && docker tag "$id" "fleet-rollback/$1-$svc:previous"
  done <<<"$2"
}

# Point the refs back at the outgoing images and recreate.
restore_previous() { # <files> <project> <changed_images output>
  local svc ref id
  while read -r svc ref id; do
    [[ -n "$id" ]] && docker tag "$id" "$ref"
  done <<<"$3"
  docker compose $1 -p "$2" up -d 2>&1 | tail -6 | sed 's/^/  /'
}

# The address a gluetun container leaves from. Not ipinfo.io: it refuses many
# Mullvad exits, which would read as a dead tunnel (and roll back a good
# update).
exit_ip() { # <gluetun container>
  local u ip
  for u in https://www.cloudflare.com/cdn-cgi/trace https://icanhazip.com https://ifconfig.co/ip; do
    ip=$(docker exec "$1" wget -qO- --timeout=5 "$u" 2>/dev/null |
      grep -oE '([0-9]{1,3}\.){3}[0-9]{1,3}' | head -1)
    [[ -n "$ip" ]] && { echo "$ip"; return 0; }
  done
  return 1
}

# Every HEALTH url answers 200, and a stack behind a VPN still leaves through
# it: one that comes back on the residential IP still "works", so a 200 alone
# does not prove the tunnel survived. Failures are added to `failed`.
verify_stack() { # <name> <files> <project>
  local url code gluetun ip
  for url in ${HEALTH[$1]}; do
    code=$(curl -s -o /dev/null -w '%{http_code}' --max-time 30 "$url" 2>/dev/null)
    if [[ "$code" == "200" ]]; then
      printf '   ok   %-42s %s\n' "$url" "$code"
    else
      printf '   FAIL %-42s %s\n' "$url" "${code:-timeout}"
      failed+=("$1:$url")
    fi
  done
  gluetun="$(docker compose $2 -p "$3" ps -q gluetun 2>/dev/null)"
  [[ -z "$gluetun" ]] && return
  ip="$(exit_ip "$gluetun")"
  if [[ "$ip" == "$HOME_IP" || -z "$ip" ]]; then
    echo "   FAIL tunnel not up — egress is '${ip:-unknown}'"
    failed+=("$1:tunnel")
  else
    echo "   ok   tunnel egress $ip"
  fi
}

for entry in "${STACKS[@]}"; do
  IFS='|' read -r name dir project files <<<"$entry"
  [[ "$ONLY" != "all" && "$ONLY" != "$name" ]] && continue

  echo
  echo "=============================================================="
  echo "  $name  ($project)"
  echo "=============================================================="

  cd "$dir" || { echo "  !! $dir missing"; failed+=("$name:nodir"); continue; }

  # --ignore-buildable: Ask's own image is built from source, not pulled.
  # Without this the pull errors out and takes the whole stack with it.
  if $DRY_RUN; then
    echo "  [dry-run] would pull:"
    docker compose $files -p "$project" config --images 2>/dev/null | sed 's/^/    /'
    continue
  fi

  images_before="$(running_images "$files" "$project")"

  echo "-- pulling"
  # Judge the pull by compose's OWN exit status (PIPESTATUS[0]), read right
  # after the pipeline: nothing checked it before, so a failed pull scrolled
  # past and the run still ended "All stacks updated and verified" (lab,
  # 2026-09-27: containerd "failed commit on ref … no such file or
  # directory"). The pipeline status is no substitute — grep exits 1 on an
  # empty output. A failed pull is recorded as this stack's failure, but the
  # stack still goes through recreate + verify below: images that did pull
  # get applied, a failed one leaves the old image in place, and the checks
  # confirm the stack still serves either way.
  docker compose $files -p "$project" pull --ignore-buildable 2>&1 | grep -viE '^$' | sed 's/^/  /'
  pull_rc=${PIPESTATUS[0]}
  if ((pull_rc != 0)); then
    echo "   FAIL pull (docker compose pull exited $pull_rc) — continuing with the images already present"
    failed+=("$name:pull")
  fi

  app="$(app_container "$files" "$project")"
  sidecars_before="$(sidecar_state "$files" "$project")"
  app_before="$( [[ -n "$app" ]] && app_started "$app")"

  # What a rollback would put back; empty for an Ask stack (see above).
  outgoing=""
  if [[ -z "$app" ]]; then
    outgoing="$(changed_images "$images_before")"
    keep_previous "$name" "$outgoing"
  fi
  failures_before=${#failed[@]}

  echo "-- recreating"
  if ! docker compose $files -p "$project" up -d 2>&1 | tail -6 | sed 's/^/  /'; then
    failed+=("$name:up")
    [[ -z "$outgoing" ]] && continue
  fi

  # An Ask stack whose sidecars changed under a running app: restart the app
  # so it reconnects to them (see the note above the loop).
  app="$(app_container "$files" "$project")"
  if [[ -n "$app" ]]; then
    app_name="$(docker inspect -f '{{.Name}}' "$app" 2>/dev/null | sed 's#^/##')"
    if [[ "$(sidecar_state "$files" "$project")" != "$sidecars_before" ]]; then
      if [[ "$(app_started "$app")" != "$app_before" ]]; then
        echo "-- sidecars changed; $app_name was itself (re)started by up -d — no restart needed"
      else
        echo "-- sidecars changed under the running app; restarting $app_name"
        docker restart "$app" >/dev/null 2>&1 || failed+=("$name:app-restart")
        if wait_app_healthy "$app" 180; then
          echo "   ok   $app_name healthy after restart"
        else
          echo "   FAIL $app_name not healthy 180s after restart"
          failed+=("$name:app-health")
        fi
      fi
    else
      echo "-- no sidecar changed; $app_name left running"
    fi
  fi

  echo "-- verifying"
  sleep "$VERIFY_SETTLE"
  verify_stack "$name" "$files" "$project"

  # The homepage answering 200 does not prove search works (2026-09-27: it
  # did, while every first search hung on a wedged Redis client). Probe the
  # search route's Redis path from inside the app; retried briefly because
  # the route's client connects lazily on first use.
  if [[ -n "$app" ]]; then
    probe=""
    for attempt in 1 2 3; do
      probe="$(search_redis_probe "$app")"
      [[ "$probe" == 200* || "$probe" == 405* ]] && break
      sleep "$VERIFY_RETRY_WAIT"
    done
    case "$probe" in
      200*) printf '   ok   %-42s %s\n' "search redis probe" "$probe" ;;
      405*) printf '   WARN %-42s %s\n' "search redis probe" "app build predates the probe (405) — not verified" ;;
      *)
        printf '   FAIL %-42s %s\n' "search redis probe" "$probe"
        failed+=("$name:search-redis")
        ;;
    esac
  fi

  if [[ -n "$outgoing" ]] && ((${#failed[@]} > failures_before)); then
    echo "-- the update failed its checks; rolling back"
    restore_previous "$files" "$project" "$outgoing"
    sleep "$VERIFY_SETTLE"
    failures_before=${#failed[@]}
    verify_stack "$name" "$files" "$project"
    if ((${#failed[@]} > failures_before)); then
      failed+=("$name:rollback-failed")
    else
      failed+=("$name:rolled-back")
    fi
  fi
done

if ! $DRY_RUN; then
  echo
  echo "-- reclaiming space"
  # Sibling script, resolved relative to this one rather than pinned to the
  # development worktree — see the note in rotate-daily.sh.
  bash "$(cd -- "$(dirname -- "$(readlink -f -- "$0")")" && pwd)/reclaim-space.sh" 2>&1 | tail -6 | sed 's/^/  /'
fi

echo
if $DRY_RUN; then
  echo "Dry run — nothing pulled, nothing recreated."
  exit 0
fi
if ((${#failed[@]})); then
  echo "FAILED: ${failed[*]}"
  exit 1
fi
echo "All stacks updated and verified."
