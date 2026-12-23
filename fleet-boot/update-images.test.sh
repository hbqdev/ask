#!/usr/bin/env bash
# Tests for update-images.sh's rollback of the public search stacks. Runs a
# copy of the script against fake `docker`/`curl` commands that keep their
# state in files; touches no real container. Run: ./update-images.test.sh
set -uo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
T="$(mktemp -d)"
trap 'rm -rf "$T"' EXIT
mkdir -p "$T/bin" "$T/boot" "$T/degoog"
cp "$HERE/update-images.sh" "$T/boot/"
printf '#!/usr/bin/env bash\necho reclaimed\n' >"$T/boot/reclaim-space.sh"

# State: $T/s/tag.<ref> = image id a tag points at; $T/s/run.<svc> = image id
# the container runs; $T/s/app = whether the stack has an `ask` service.
cat >"$T/bin/docker" <<'STUB'
#!/usr/bin/env bash
S="$FAKE/s"; key() { echo "${1//[\/:]/_}"; }
ref_of() { case "$1" in degoog) echo ghcr.io/x/degoog:latest ;; gluetun) echo qmcgaw/gluetun:latest ;; ask) echo ask:local ;; esac; }
svcs() { echo degoog; echo gluetun; [[ -f "$S/app" ]] && echo ask; }
echo "docker $*" >>"$FAKE/calls"
case "$1" in
  compose)
    a=" $* "
    case "$a" in
      *" pull "*) for s in degoog gluetun; do [[ -f "$S/new.$s" ]] && cp "$S/new.$s" "$S/tag.$(key "$(ref_of $s)")"; done ;;
      *" up -d "*) for s in degoog gluetun; do cp "$S/tag.$(key "$(ref_of $s)")" "$S/run.$s"; done; [[ -f "$S/up_fails" && "$(cat "$S/run.degoog")" == sha256:new* ]] && exit 1 ;;
      *" ps -q ask "*) [[ -f "$S/app" ]] && echo c-ask ;;
      *" ps -q gluetun "*) echo c-gluetun ;;
      *" ps -q "*) svcs | sed 's/^/c-/' ;;
    esac ;;
  inspect)
    fmt="$3"; shift 3
    for c in "$@"; do s="${c#c-}"
      case "$fmt" in
        *Config.Image*) echo "$s $(ref_of "$s") $(cat "$S/run.$s" 2>/dev/null)" ;;
        *Health*) echo healthy ;;
        *Name*) echo "/$c" ;;
        *) echo "$s $c started" ;;
      esac
    done ;;
  image) cat "$S/tag.$(key "$3")" 2>/dev/null ;; # image inspect <ref> --format
  tag) if [[ "$2" == sha256:* ]]; then echo "$2" >"$S/tag.$(key "$3")"; else cp "$S/tag.$(key "$2")" "$S/tag.$(key "$3")"; fi ;;
  exec)
    [[ "$*" == *ipinfo* ]] && exit 1 # ipinfo 403s many Mullvad exits
    [[ "$*" == *wget* ]] && { [[ -f "$S/home_ip_on_new" && "$(cat "$S/run.gluetun")" == sha256:new* ]] && echo ip=73.162.193.80 || echo ip=9.9.9.9; }
    [[ "$*" == *" node "* ]] && echo "200 ok" ;;
esac
exit 0
STUB
cat >"$T/bin/curl" <<'STUB'
#!/usr/bin/env bash
[[ -f "$FAKE/s/always_down" ]] && { printf 502; exit; }
[[ -f "$FAKE/s/new_is_bad" && "$(cat "$FAKE/s/run.degoog")" == sha256:new* ]] && printf 502 || printf 200
STUB
chmod +x "$T/bin/"* "$T/boot/"*

pass=0 fail=0
ok() { if eval "$2"; then pass=$((pass + 1)); else fail=$((fail + 1)); echo "FAIL: $1"; sed 's/^/    /' "$T/out"; fi; }
# run <state files to create...>: a fresh stack on old images, new ones upstream
run() {
  rm -rf "$T/s"; mkdir -p "$T/s"; : >"$T/calls"
  for s in degoog gluetun; do echo "sha256:old$s" >"$T/s/run.$s"; done
  echo sha256:olddegoog >"$T/s/tag.ghcr.io_x_degoog_latest"
  echo sha256:oldgluetun >"$T/s/tag.qmcgaw_gluetun_latest"
  if [[ " $* " != *" nothing_new "* ]]; then
    echo sha256:newdegoog >"$T/s/new.degoog"; echo sha256:newgluetun >"$T/s/new.gluetun"
  fi
  local f; for f in "$@"; do : >"$T/s/$f"; done
  FAKE="$T" PATH="$T/bin:$PATH" DEGOOG="$T/degoog" VERIFY_SETTLE=0 VERIFY_RETRY_WAIT=0 \
    bash "$T/boot/update-images.sh" degoog >"$T/out" 2>&1
  rc=$?
}
running() { cat "$T/s/run.$1"; }
saved() { cat "$T/s/tag.fleet-rollback_degoog-$1_previous" 2>/dev/null; }

run
ok "good update: exits 0" '[[ $rc == 0 ]]'
ok "good update: keeps the new image" '[[ $(running degoog) == sha256:newdegoog ]]'
ok "each service gets its own previous copy" '[[ $(saved degoog) == sha256:olddegoog && $(saved gluetun) == sha256:oldgluetun ]]'
ok "tunnel check does not depend on ipinfo" 'grep -q "ok   tunnel egress 9.9.9.9" "$T/out"'

run new_is_bad
ok "bad image: old images run again" '[[ $(running degoog) == sha256:olddegoog && $(running gluetun) == sha256:oldgluetun ]]'
ok "bad image: reported and non-zero" '[[ $rc == 1 ]] && grep -q "FAILED:.*degoog:rolled-back" "$T/out"'

run home_ip_on_new
ok "residential egress: rolled back" '[[ $(running gluetun) == sha256:oldgluetun ]] && [[ $rc == 1 ]]'

run up_fails
ok "failed recreate: rolled back" '[[ $(running degoog) == sha256:olddegoog ]] && grep -q "degoog:rolled-back" "$T/out"'

run always_down
ok "still down on the old images: says so" '[[ $rc == 1 ]] && grep -q "degoog:rollback-failed" "$T/out"'

run nothing_new always_down
ok "nothing changed: nothing to roll back" '[[ $rc == 1 ]] && ! grep -q -i "rolling back" "$T/out"'
ok "nothing changed: previous copy is left alone" '[[ -z $(saved degoog) ]]'

run app new_is_bad
ok "a stack with the Ask app is never rolled back here" '[[ $(running degoog) == sha256:newdegoog ]] && ! grep -q -i "rolling back" "$T/out"'

echo "$pass passed, $fail failed"
((fail == 0))
