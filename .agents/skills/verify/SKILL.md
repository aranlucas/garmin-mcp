---
name: verify
description: Verify garmin-mcp by running the Worker locally, driving its MCP tools with the MCP Inspector CLI, and receiving its event webhooks. Use before shipping a change to tools, auth, push delivery, activity files, events or MCP Apps views; skip for docs-only or test-only changes.
---

# Verify garmin-mcp

`pnpm check` covers the suites. This drives the running Worker the way an MCP client and Garmin do, with fake credentials. `e2e/verify/local-issuer.ts` stands in for Auth, including its Garmin token endpoint, receives webhooks and serves activity files on loopback. `e2e/verify/worker.ts` stubs the rest of Garmin's API. Run everything from the repository root, in one shell.

Create nothing in a real Garmin account: deleted workouts leave broken cards in Garmin Connect.

## Launch

Use bash or zsh with `ps`, `lsof` and `jq`. Keep the shell open. Logs go in a private session under `VERIFY_EVIDENCE` or a temporary directory.

Each run has its own state folder, portless proxy and names, so two runs can share a machine. Give each its own checkout: they would share `build/`. Set all four `PORTLESS_*` variables, or this uses the proxy of the person whose machine it is.

```sh
stamp() { printf '%s\0' "${PROXY-unset}" "$RUN" "$EVIDENCE" "$PWD" "$PORTLESS_STATE_DIR" "$PORTLESS_HTTPS" "$PORTLESS_SYNC_HOSTS" "${WEB_PID-unset}" "${WEB_SERVER-unset}" "${LOOPBACK_PID-unset}" "${LOCAL_SERVER-unset}" "${PORTLESS_PORT-unset}" "${APP_PORT-unset}" "${WEB-unset}" "${LOOPBACK-unset}" "${LOCAL_PORT-unset}"; }
save_run() { stamp > "$RUN/.verify-run"; }
valid_run() {
  [ -n "$RUN" ] && [ "$RUN" = "$ROOT_DIR" ] && [ -d "$EVIDENCE" ] && [ ! -L "$PORTLESS_STATE_DIR" ] && [ "$PORTLESS_STATE_DIR" = "$RUN/portless" ] &&
  [ ! -L "$RUN/.verify-run" ] && [ -f "$RUN/.verify-run" ] && stamp | cmp -s - "$RUN/.verify-run" &&
  [ "$(cd "$RUN" && pwd -P)" = "$RUN" ] && [ "$(cd "$EVIDENCE" && pwd -P)" = "$EVIDENCE" ]
}
setup_run() {
  RUN= ROOT_DIR= PROXY= EVIDENCE= WEB_PID= WEB_SERVER= LOOPBACK_PID= LOCAL_SERVER= PORTLESS_PORT= APP_PORT= WEB= LOOPBACK= LOCAL_PORT=
  RUN=$(mktemp -d "${TMPDIR:-/tmp}/verify.XXXXXXXX") && [ -n "$RUN" ] && RUN=$(cd "$RUN" && pwd -P) || return 1
  ROOT_DIR=$RUN
  EVIDENCE=${VERIFY_EVIDENCE:-$(mktemp -d "${TMPDIR:-/tmp}/verify.XXXXXXXX")} && [ -n "$EVIDENCE" ] && mkdir -p "$EVIDENCE" &&
  EVIDENCE=$(cd "$EVIDENCE" && pwd -P) && EVIDENCE=$(mktemp -d "$EVIDENCE/session.XXXXXXXX") || return 1
  case "$EVIDENCE/" in "$RUN/"*|"$PWD/"*) return 1;; esac
  export PORTLESS_STATE_DIR="$RUN/portless" PORTLESS_HTTPS=0 PORTLESS_SYNC_HOSTS=0 PORTLESS_PORT VERIFY_STATE="$RUN/state" CLOUDFLARE_DEV_REGISTRY_PATH="$RUN/registry"
  mkdir "$RUN/home" && save_run && echo "run $RUN evidence $EVIDENCE"
}
snapshot() {
  local uid
  valid_run && uid=$(id -u) && [ -n "$uid" ] || return 1
  procs=$(ps -axo pid=,ppid=,comm=) && awk -v p="$$" 'NF>=3 {seen[$1]=1; if ($1==p) parent=$2} END{exit !seen[parent]}' <<< "$procs" || return 1
  { handles=$(lsof -nP -a -u "$uid" -d cwd,1,2,9 -Fpfan); } 9< "$RUN/.verify-run" &&
  awk -v p="$$" -v dir="$PWD" -v mark="$RUN/.verify-run" '/^p/{pid=substr($0,2)} /^f/{fd=$0} pid==p && fd=="fcwd" && $0=="n"dir {cwd=1} pid==p && fd=="f9" && $0=="n"mark {ok=1} END{exit !(ok && cwd)}' <<< "$handles"
}
owns() {
  awk -v p="$1" '$1==p && $0 ~ /(^|[[:space:]\/])node$/ {ok=1} END{exit !ok}' <<< "$procs" &&
  awk -v p="$1" -v dir="$PWD" -v file="$2" '
    /^p/{pid=substr($0,2)} /^f/{fd=$0; mode=""} /^a/{mode=$0}
    pid==p && fd=="fcwd" && $0=="n"dir {cwd=1}
    pid==p && fd=="f2" && mode=="aw" && $0=="n"file {logfile=1}
    END{exit !(cwd && logfile)}' <<< "$handles"
}
proxy_ok() { local report; report=$(portless doctor) && grep -q 'PID file points to the responding proxy' <<< "$report"; }
remember_proxy() { proxy_ok && PROXY=$(cat "$PORTLESS_STATE_DIR/proxy.pid") && [ -n "$PROXY" ] && save_run; }
listener() { lsof -nP -t -a -iTCP:"$1" -sTCP:LISTEN; }
each_server() { "$1" "$WEB_PID" "$EVIDENCE/vite.log" && "$1" "$WEB_SERVER" "$EVIDENCE/vite.log" && "$1" "$LOOPBACK_PID" "$EVIDENCE/loopback.log" && "$1" "$LOCAL_SERVER" "$EVIDENCE/loopback.log"; }
live_run() { snapshot && each_server owns && [ "$(cat "$PORTLESS_STATE_DIR/proxy.pid")" = "$PROXY" ] && owns "$PROXY" "$PORTLESS_STATE_DIR/proxy.log" && proxy_ok; }
free_port() { node -e 'const s=require("net").createServer().listen(0,"127.0.0.1",()=>{console.log(s.address().port);s.close()})'; }
portless() { [ -n "$PORTLESS_PORT" ] && HOME="$RUN/home" node_modules/.bin/portless "$@"; }
loopback() { exec env HOME="$RUN/home" node_modules/.bin/portless run --no-worktree --name loopback.verify.garmin-mcp node e2e/verify/local-issuer.ts /api/auth "$WEB/mcp" garmin:access; }
web() { exec env HOME="$RUN/home" node_modules/.bin/portless run --no-worktree --name verify.garmin-mcp vite -c e2e/verify/vite.config.ts; }
ready() { curl -sf -m 5 --retry 60 --retry-delay 1 --retry-all-errors "$1"; }
route_port() { local data; data=$(portless list --json) && jq -er --argjson p "$1" '.routes[] | select(.pid==$p) | .port' <<< "$data"; }
launch() {
  setup_run && HOME="$RUN/home" CI=1 HUSKY=0 pnpm install --frozen-lockfile && HOME="$RUN/home" pnpm run build:apps || return 1
  PORTLESS_PORT=$(free_port) && [ -n "$PORTLESS_PORT" ] && save_run || return 1
  export WEB LOOPBACK
  WEB=$(portless get verify.garmin-mcp --no-worktree) && LOOPBACK=$(portless get loopback.verify.garmin-mcp --no-worktree) && save_run || return 1
  loopback > "$EVIDENCE/loopback.log" 2>&1 < /dev/null & LOOPBACK_PID=$!
  save_run && AUTH="Authorization: Bearer $(ready "$LOOPBACK/token")" && remember_proxy || return 1
  LOCAL_PORT=$(route_port "$LOOPBACK_PID") && save_run && LOCAL_SERVER=$(listener "$LOCAL_PORT") && save_run || return 1
  web > "$EVIDENCE/vite.log" 2>&1 < /dev/null & WEB_PID=$!
  save_run && ready "$WEB/health" && APP_PORT=$(route_port "$WEB_PID") && save_run && WEB_SERVER=$(listener "$APP_PORT") && save_run && live_run
}
inspect() { valid_run && HOME="$RUN/home" npx -y @modelcontextprotocol/inspector@2.20.0 --cli --server-url "$WEB/mcp" --stored-auth-only --format json "$@"; }
launch
```

The first server starts the proxy, so wait for it before you start the second. `pnpm dev` also runs Vite through portless, but with the real issuer.

Ready when `doctor` passes. The token lasts an hour.

## Doctor

Read-only. Run it after launch, and again when a result looks odd.

```sh
VIEW=build/mcp-apps/garmin-app.html
route() { local data; data=$(portless list --json) && jq -e --arg h "$1.localhost" --argjson p "$2" 'any(.routes[]; .hostname == $h and .pid == $p)' <<< "$data"; }
doctor() {
  live_run && route verify.garmin-mcp "$WEB_PID" && route loopback.verify.garmin-mcp "$LOOPBACK_PID" &&
  [ -s "$VIEW" ] && [ -z "$(find src/mcp-apps vite.apps.config.ts -newer "$VIEW" 2>&1)" ] &&
  curl -sf -m 10 "$WEB/health" | grep -q '"service":"garmin-mcp"' &&
  inspect --header "$AUTH" --method tools/list > /dev/null &&
  git rev-parse --short HEAD && git status --short && echo 'ok: views, health and token'
}
doctor || { echo 'FAIL: check launch and logs'; false; }
```

Vite serves the Worker code from the working tree, so the source line says which Worker is under test. The views are different: the Worker serves the last `build:apps` output. Stop at the first `FAIL`. If the proxy check fails, inspect the logs before retrying.

## Drive

Define these helpers, then follow the [feature files](features/README.md). Run the ones your change touches, or all of them before a release.

```sh
# tool <name> <json arguments>: one tool call as the signed-in user
tool() { inspect --header "$AUTH" --method tools/call --tool-name "$1" --tool-args-json "$2"; }
# push <json>: a delivery from Garmin; prints the status
push() { curl -s -w '%{http_code}\n' -H 'Content-Type: application/json' -d "$1" "$WEB/webhook/garmin/verify-only-push-credential-0123456789"; }
# received: every webhook and file request that left the Worker
received() { curl -s "$LOOPBACK/requests" | tee "$EVIDENCE/requests.json" | jq -c '.[] | [.path, .signed, .body.type // .body.name, .body.data.summaryId]'; }
```

Inspector exit codes: 0 success, 3 auth, 4 unreachable, 5 the tool returned an error, 6 `--strict` found an unportable schema.

Any other Garmin endpoint answers 502 from the stub. To exercise a workout tool, add its response to `e2e/verify/worker.ts`.

To see a failed Garmin link, set Auth's answer to `not_connected`, `reauth_required` or `unavailable`, then back to `linked`: `curl -s "$LOOPBACK/garmin-link?state=unavailable"`. `/mcp` must answer 409, 409 and 503, never 401.

## Evidence

Everything goes to `$EVIDENCE`, outside the repository. Keep each command's output, `vite.log`, which has the `mcp_event_*` lines, and `requests.json`, which lists what really left the Worker.

## Clean up

Use the same shell even after a failed launch. A stopped server is fine. On any error keep the run and evidence for inspection. Each live PID must be running Node in the checkout with this session’s log open for writing.

```sh
safe_pid() {
  [ -z "$1" ] && return 0
  [[ "$1" =~ ^[1-9][0-9]*$ ]] && [ "$1" -gt 1 ] || return 1
  if kill -0 "$1" 2>/dev/null; then owns "$1" "$2"; else ! awk -v p="$1" '$1==p {found=1} END{exit !found}' <<< "$procs"; fi
}
stop_pid() {
  [ -n "$1" ] && kill -0 "$1" 2>/dev/null || return 0
  snapshot && owns "$1" "$2" && kill "$1" || return 1
  for i in $(seq 50); do kill -0 "$1" 2>/dev/null || return 0; sleep .2; done; return 1
}
clean_up() {
  local proxy= log i routes
  snapshot || return 1
  log=$PORTLESS_STATE_DIR/proxy.log
  if [ -n "$PROXY" ] || [ -e "$PORTLESS_STATE_DIR/proxy.pid" ]; then
    proxy=$(cat "$PORTLESS_STATE_DIR/proxy.pid") && [ -n "$proxy" ] && [ "$proxy" = "${PROXY:-$proxy}" ] && owns "$proxy" "$log" && proxy_ok || return 1
  fi
  each_server safe_pid || return 1
  each_server stop_pid || return 1
  if [ -n "$proxy" ]; then
    routes=$(portless list --json) && jq -e '.routes == []' <<< "$routes" && snapshot && owns "$proxy" "$log" &&
    [ "$(cat "$PORTLESS_STATE_DIR/proxy.pid")" = "$proxy" ] && portless proxy stop || return 1
  fi
  snapshot && awk -v e="n$EVIDENCE/" -v l="n$log" '/^f/{fd=$0} fd=="f2" && (index($0,e)==1 || $0==l) {busy=1} END{exit busy}' <<< "$handles" &&
  node -e 'for(const p of process.argv.slice(1).filter(Boolean)) {const s=require("net").createServer();s.listen(+p,"127.0.0.1",()=>s.close())}' "$PORTLESS_PORT" "$APP_PORT" "$LOCAL_PORT" &&
  valid_run && rm -rf "${RUN:?}" && [ -d "$EVIDENCE" ] && git status --short && echo "ports free; evidence: $EVIDENCE"
}
clean_up
```

## Report

Give each command you ran, its exit code and the output that proves the change. If launch failed, quote `vite.log`. Say that Garmin, Auth and the event receiver were stand-ins. `pnpm smoke` and `pnpm inspector` reach the deployed service and need the user's go-ahead.
