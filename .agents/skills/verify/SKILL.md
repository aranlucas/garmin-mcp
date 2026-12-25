---
name: verify
description: Verify garmin-mcp by running the Worker locally, driving its MCP tools with the MCP Inspector CLI, and receiving its event webhooks. Use before shipping a change to tools, auth, push delivery, activity files, events or MCP Apps views; skip for docs-only or test-only changes.
---

# Verify garmin-mcp

`pnpm check` covers the suites. This drives the running Worker the way an MCP client and Garmin do, with fake credentials. `e2e/verify/local-issuer.ts` stands in for Auth, including its Garmin token endpoint, receives webhooks and serves activity files on loopback. `e2e/verify/worker.ts` stubs the rest of Garmin's API. Run everything from the repository root, in one shell.

Create nothing in a real Garmin account: deleted workouts leave broken cards in Garmin Connect.

## Launch

Each run has its own state folder, portless proxy and names, so two runs can share a machine. Give each its own checkout: they would share `build/`. Set all four `PORTLESS_*` variables, or this uses the proxy of the person whose machine it is.

```sh
RUN=$(mktemp -d) && : > "$RUN/.verify-run" || RUN=; EVIDENCE=${VERIFY_EVIDENCE:-$(mktemp -d)}; mkdir -p $EVIDENCE; echo "evidence: $EVIDENCE"
export PORTLESS_STATE_DIR=$RUN/portless PORTLESS_HTTPS=0 PORTLESS_SYNC_HOSTS=0 VERIFY_STATE=$RUN/state
export PORTLESS_PORT=$(node -e 'const s=require("net").createServer().listen(0,"127.0.0.1",()=>{console.log(s.address().port);s.close()})')
HUSKY=0 pnpm install --frozen-lockfile
pnpm run build:apps
portless() { node_modules/.bin/portless "$@"; }
export WEB=$(portless get verify.garmin-mcp --no-worktree) LOOPBACK=$(portless get loopback.verify.garmin-mcp --no-worktree)
loopback() { exec node_modules/.bin/portless run --no-worktree --name loopback.verify.garmin-mcp node e2e/verify/local-issuer.ts /api/auth $WEB/mcp garmin:access; }
web() { exec node_modules/.bin/portless run --no-worktree --name verify.garmin-mcp vite -c e2e/verify/vite.config.ts; }
ready() { curl -sf -m 5 --retry 60 --retry-delay 1 --retry-all-errors "$1"; }
loopback > $EVIDENCE/loopback.log 2>&1 < /dev/null & LOOPBACK_PID=$!
AUTH="Authorization: Bearer $(ready $LOOPBACK/token)"
web > $EVIDENCE/vite.log 2>&1 < /dev/null & WEB_PID=$!
ready $WEB/health; echo
inspect() { npx -y @modelcontextprotocol/inspector@2.20.0 --cli --server-url $WEB/mcp --stored-auth-only --format json "$@"; }
```

The first server starts the proxy, so wait for it before you start the second. `pnpm dev` also runs Vite through portless, but with the real issuer.

Ready when `doctor` passes. The token lasts an hour.

## Doctor

Read-only. Run it after launch, and again when a result looks odd.

```sh
VIEW=build/mcp-apps/garmin-app.html
route() { portless list --json | jq -e --arg h $1.localhost --argjson p $2 'any(.routes[]; .hostname == $h and .pid == $p)' > /dev/null && echo "ok: $1 is ours" || echo "FAIL: $1, read $3"; }
doctor() {
  portless doctor > $EVIDENCE/portless.txt && echo "ok: proxy is ours" || echo "FAIL: proxy, read $EVIDENCE/portless.txt"
  route verify.garmin-mcp $WEB_PID $EVIDENCE/vite.log
  route loopback.verify.garmin-mcp $LOOPBACK_PID $EVIDENCE/loopback.log
  [ -f $VIEW ] && [ -z "$(find src/mcp-apps vite.apps.config.ts -newer $VIEW)" ] && echo "ok: views are built" || echo "FAIL: views are older than their source, run pnpm run build:apps"
  curl -s -m 10 $WEB/health | grep -q '"service":"garmin-mcp"' && echo "ok: health" || echo "FAIL: health"
  inspect --header "$AUTH" --method tools/list > /dev/null && echo "ok: token accepted" || echo "FAIL: token"
  echo "source: $(git rev-parse --short HEAD), $(git status --short | wc -l | tr -d ' ') uncommitted files"
}
doctor
```

Vite serves the Worker code from the working tree, so the source line says which Worker is under test. The views are different: the Worker serves the last `build:apps` output. Stop at the first `FAIL`. If the proxy fails, another process has the port: clean up and launch again.

## Drive

Define these helpers, then follow the [feature files](features/README.md). Run the ones your change touches, or all of them before a release.

```sh
# tool <name> <json arguments>: one tool call as the signed-in user
tool() { inspect --header "$AUTH" --method tools/call --tool-name $1 --tool-args-json "$2"; }
# push <json>: a delivery from Garmin; prints the status
push() { curl -s -w '%{http_code}\n' -H 'Content-Type: application/json' -d "$1" $WEB/webhook/garmin/verify-only-push-credential-0123456789; }
# received: every webhook and file request that left the Worker
received() { curl -s $LOOPBACK/requests | tee $EVIDENCE/requests.json | jq -c '.[] | [.path, .signed, .body.type // .body.name, .body.data.summaryId]'; }
```

Inspector exit codes: 0 success, 3 auth, 4 unreachable, 5 the tool returned an error, 6 `--strict` found an unportable schema.

Any other Garmin endpoint answers 502 from the stub. To exercise a workout tool, add its response to `e2e/verify/worker.ts`.

To see a failed Garmin link, set Auth's answer to `not_connected`, `reauth_required` or `unavailable`, then back to `linked`: `curl -s "$LOOPBACK/garmin-link?state=unavailable"`. `/mcp` must answer 409, 409 and 503, never 401.

## Evidence

Everything goes to `$EVIDENCE`, outside the repository. Keep each command's output, `vite.log`, which has the `mcp_event_*` lines, and `requests.json`, which lists what really left the Worker.

## Clean up

```sh
kill $WEB_PID; wait $WEB_PID   # one at a time: servers that stop together can leave a route entry behind
kill $LOOPBACK_PID; wait $LOOPBACK_PID
portless list --json   # expect no routes
[ -s "$PORTLESS_STATE_DIR/proxy.pid" ] && portless proxy stop
[ -f "${RUN:?}/.verify-run" ] && rm -rf "$RUN"
ls $EVIDENCE; echo "evidence kept: $EVIDENCE"
```

## Report

Give each command you ran, its exit code and the output that proves the change. If launch failed, quote `vite.log`. Say that Garmin, Auth and the event receiver were stand-ins. `pnpm smoke` and `pnpm inspector` reach the deployed service and need the user's go-ahead.
