---
name: verify
description: Verify garmin-mcp by running the Worker locally, driving its MCP tools with the MCP Inspector CLI, and receiving its event webhooks. Use before shipping a change to tools, auth, push delivery, activity files, events or MCP Apps views; skip for docs-only or test-only changes.
---

# Verify garmin-mcp

`pnpm check` covers the suites. This drives the running Worker the way an MCP client and Garmin do, with fake credentials. `e2e/verify/local-issuer.ts` signs the token, receives webhooks and serves activity files on loopback. `e2e/verify/worker.ts` stubs the rest of Garmin's API and Auth's token broker. Run everything from the repository root, in one shell.

Create nothing in a real Garmin account: deleted workouts leave broken cards in Garmin Connect.

## Launch

Each run has its own empty state folder. Two runs can share a machine if each sets its own `WEB` and `LOOPBACK` ports first. In one checkout, launch them one after the other: the view build allows one at a time.

```sh
export WEB=${WEB:-http://127.0.0.1:5173} LOOPBACK=${LOOPBACK:-http://127.0.0.1:8790} VERIFY_STATE=$(mktemp -d)
EVIDENCE=${VERIFY_EVIDENCE:-$(mktemp -d)}; mkdir -p $EVIDENCE; echo "evidence: $EVIDENCE"
pnpm install --frozen-lockfile
pnpm run build:apps
loopback() { exec node e2e/verify/local-issuer.ts ${LOOPBACK##*:} /api/auth $WEB/mcp garmin:access; }
web() { exec node_modules/.bin/vite -c e2e/verify/vite.config.ts; }
loopback > $VERIFY_STATE/token 2> $EVIDENCE/loopback.log & LOOPBACK_PID=$!
web > $EVIDENCE/vite.log 2>&1 & WEB_PID=$!
curl -s --retry 40 --retry-delay 1 --retry-connrefused $WEB/health; echo
AUTH="Authorization: Bearer $(cat $VERIFY_STATE/token)"
inspect() { npx -y @modelcontextprotocol/inspector@2.20.0 --cli --server-url $WEB/mcp --stored-auth-only --format json "$@"; }
```

Ready when `doctor` passes. The token lasts an hour.

## Doctor

Read-only. Run it after launch, and again when a result looks odd.

```sh
doctor() {
  [ "$(lsof -nP -t -iTCP:${WEB##*:} -sTCP:LISTEN)" = "$WEB_PID" ] && echo "ok: Worker port is ours" || echo "FAIL: Worker port, read $EVIDENCE/vite.log"
  [ "$(lsof -nP -t -iTCP:${LOOPBACK##*:} -sTCP:LISTEN)" = "$LOOPBACK_PID" ] && echo "ok: loopback port is ours" || echo "FAIL: loopback port, read $EVIDENCE/loopback.log"
  curl -s $WEB/health | grep -q '"service":"garmin-mcp"' && echo "ok: health" || echo "FAIL: health"
  inspect --header "$AUTH" --method tools/list > /dev/null && echo "ok: token accepted" || echo "FAIL: token"
  echo "source: $(git rev-parse --short HEAD), $(git status --short | wc -l | tr -d ' ') uncommitted files"
}
doctor
```

Vite serves the working tree, so the source line is the build under test. Stop at the first `FAIL`.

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

## Evidence

Everything goes to `$EVIDENCE`, outside the repository. Keep each command's output, `vite.log`, which has the `mcp_event_*` lines, and `requests.json`, which lists what really left the Worker.

## Clean up

```sh
kill $WEB_PID $LOOPBACK_PID; wait $WEB_PID $LOOPBACK_PID
rm -rf "${VERIFY_STATE:?}"
lsof -nP -iTCP:${WEB##*:} -iTCP:${LOOPBACK##*:} -sTCP:LISTEN || echo "ports free"
ls $EVIDENCE; echo "evidence kept: $EVIDENCE"
```

## Report

Give each command you ran, its exit code and the output that proves the change. If launch failed, quote `vite.log`. Say that Garmin, Auth and the event receiver were stand-ins. `pnpm smoke` and `pnpm inspector` reach the deployed service and need the user's go-ahead.
