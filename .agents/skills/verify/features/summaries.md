# Read Garmin summaries

Garmin pushes daily data to the Worker, which keeps it per account. An MCP client then asks for it through read tools. Nobody else's data may show up.

## Sub-features

- Access only with a valid token
- Portable tool schemas
- Push delivery, including repeats
- Listing by type and date
- Day view for MCP Apps hosts

## How to get to it (user POV)

Connect the MCP server in a client, sync a Garmin device, then ask about a day, such as "How many steps did I take on Sunday?".

## Driving it with MCP Inspector and curl

Preconditions: the [baseline](README.md#baseline-preconditions).

List tools without a token, then with one. Expect exit 3, then 0:

```sh
inspect --method tools/list; echo "exit $?"
inspect --header "$AUTH" --method tools/list --strict > $EVIDENCE/tools.json; echo "exit $?"; jq -r '.result.tools[].name' $EVIDENCE/tools.json
```

Push a day twice, and one day for another account. Each answers 200:

```sh
for i in 1 2; do push '{"dailies":[{"userId":"verify-user","summaryId":"d1","calendarDate":"2026-12-20","steps":4321}]}'; done
push '{"dailies":[{"userId":"someone-else","summaryId":"d2","calendarDate":"2026-12-20","steps":9999}]}'
```

Read it back. There must be one record, with 4321 steps, and no 9999:

```sh
tool list_garmin_summaries '{"type":"dailies","startDate":"2026-12-20","endDate":"2026-12-20"}' | jq -c '.result.structuredContent.data.records[].summary'
```

Try a bad date (exit 5, `Invalid ISO date`), an empty day (no records) and a wrong push credential (404):

```sh
tool list_garmin_summaries '{"type":"dailies","startDate":"20-12-2026","endDate":"2026-12-20"}'; echo "exit $?"
tool list_garmin_summaries '{"type":"dailies","startDate":"2026-12-01","endDate":"2026-12-01"}' | jq -c '.result.structuredContent.data.records'
curl -s -o /dev/null -w '%{http_code}\n' -H 'Content-Type: application/json' -d '{"dailies":[]}' $WEB/webhook/garmin/wrong
```

Check that the day tool offers its view. `hasApp` must be true, with a `ui://` resource:

```sh
inspect --header "$AUTH" --method tools/call --tool-name get_garmin_day --app-info
```

## Gotchas

- `--app-info` does not render anything. For a view change, also run `pnpm test:apps`, which renders the views in Chromium.
- A 200 from the push route does not mean that a record was valid. Always read it back.
