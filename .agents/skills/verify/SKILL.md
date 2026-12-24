---
name: verify
description: Verify garmin-mcp by running the Worker locally and driving its MCP tools with the MCP Inspector CLI. Use before shipping a change to tools, auth, push delivery or MCP Apps views; skip for docs-only or test-only changes.
---

# Verify garmin-mcp

`pnpm check` covers the suites. This drives the running Worker the way an MCP client does, with fake credentials: a loopback issuer signs the token, and `e2e/verify/worker.ts` stubs Garmin's API and Auth's token broker. Run everything from the repository root in one shell.

## Launch

Ports 5173 and 8790 must be free; two runs cannot share them.

```sh
OUT=$(mktemp -d)
pnpm run build:apps
node e2e/verify/local-issuer.ts 8790 /api/auth http://127.0.0.1:5173/mcp garmin:access > $OUT/token & ISSUER=$!
pnpm exec vite -c e2e/verify/vite.config.ts > $OUT/vite.log 2>&1 & VITE=$!
curl -s --retry 40 --retry-delay 1 --retry-connrefused http://127.0.0.1:5173/health
AUTH="Authorization: Bearer $(cat $OUT/token)"
inspect() { npx -y @modelcontextprotocol/inspector@2.20.0 --cli --server-url http://127.0.0.1:5173/mcp --stored-auth-only --format json "$@"; }
```

Ready when `/health` returns `{"status":"ok","service":"garmin-mcp"}`. The token lasts an hour.

## Drive

1. Auth is enforced: `inspect --method tools/list` exits **3**.
2. Tools are discoverable and portable: `inspect --header "$AUTH" --method tools/list --strict` exits **0**.
3. Seed a record through the real push route, then read it back. The result must contain `4321`.

   ```sh
   curl -s -w '%{http_code}\n' -H 'content-type: application/json' \
     -d '{"dailies":[{"userId":"verify-user","summaryId":"d1","calendarDate":"2026-12-20","steps":4321}]}' \
     http://127.0.0.1:5173/webhook/garmin/verify-only-push-credential-0123456789
   inspect --header "$AUTH" --method tools/call --tool-name list_garmin_summaries \
     --tool-arg type=dailies startDate=2026-12-20 endDate=2026-12-20
   ```

4. Call the tool you changed, with real arguments. Then try to break it: a malformed date (exits **5**), an empty range, the same delivery twice, a `userId` that is not `verify-user` (its records must stay invisible).
5. For a view change, `inspect --header "$AUTH" --method tools/call --tool-name get_garmin_day --app-info` reports the `ui://` resource without calling the tool. `pnpm test:apps` renders the views in Chromium.

Exit codes: 0 success, 3 auth, 4 unreachable, 5 the tool returned an error, 6 `--strict` found an unportable schema.

Any Garmin endpoint without a fixture answers 502 from the stub. To exercise a workout tool, add its response to `e2e/verify/worker.ts`. Create nothing in a real Garmin account: deleted workouts leave broken cards in Garmin Connect.

## Clean up

```sh
kill $VITE $ISSUER; rm -rf .wrangler/verify
```

## Report

Give each command you ran, its exit code and the part of the output that proves the change. If launch failed, quote the error from `$OUT/vite.log`. State that Garmin and Auth were stubbed; `pnpm smoke` and `pnpm inspector` reach the deployed service and need the user's go-ahead.
