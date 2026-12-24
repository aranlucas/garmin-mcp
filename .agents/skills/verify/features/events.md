# Get told when a workout finishes

A client can subscribe to events such as a finished workout. The Worker checks the callback with a signed challenge, then sends each matching event to it.

## Sub-features

- Event list
- Callback check before a subscription starts
- Signed delivery to every matching subscription
- Redirects count as undelivered
- Filters, repeats and unsubscribe

## How to get to it (user POV)

In a client that supports MCP Events, ask to be told when a run finishes. The client subscribes with its own callback URL and signing secret.

## Driving it with curl

Preconditions: the [baseline](README.md#baseline-preconditions).

Inspector has no events commands, so call the protocol directly:

```sh
META='"_meta":{"io.modelcontextprotocol/protocolVersion":"2026-07-28","io.modelcontextprotocol/clientInfo":{"name":"verify","version":"1"},"io.modelcontextprotocol/clientCapabilities":{}}'
SECRET=whsec_$(openssl rand -base64 32); EVENT=garmin.activity.completed
events() { curl -s $WEB/mcp -H "$AUTH" -H 'Content-Type: application/json' -H 'Accept: application/json, text/event-stream' -H 'MCP-Protocol-Version: 2026-07-28' -H "Mcp-Method: events/$1" -H "Mcp-Name: $EVENT" -d "{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"events/$1\",\"params\":{$META,\"name\":\"$EVENT\",\"arguments\":{\"activityTypes\":[\"RUNNING\"]},\"delivery\":{\"mode\":\"webhook\",\"url\":\"https://receiver.example.com/$2\",\"secret\":\"$SECRET\"}}}" | jq -c '.result.id // .result // .error'; }
```

Subscribe three receivers. The first two return an ID. The one that redirects is refused with `-32015`:

```sh
events subscribe ok; events subscribe moves-later; events subscribe redirect
```

Push a run twice and a ride. Then wait for the delivery alarm:

```sh
run() { push "{\"activities\":[{\"userId\":\"verify-user\",\"summaryId\":\"$1\",\"activityId\":$1,\"activityName\":\"Verify $1\",\"activityType\":\"$2\",\"calendarDate\":\"2026-12-22\",\"durationInSeconds\":1800}]}"; }
run 601 RUNNING; run 601 RUNNING; run 602 CYCLING; sleep 4; received | grep receiver
```

Every line must be signed (`true`). After the three checks there is one event for `601` at `/receiver/ok`, one at `/receiver/moves-later`, and none for `602`.

Check the outcomes. `ok` is `delivered`; `moves-later` ended after one attempt with status 307 and is not `delivered`:

```sh
grep -o '{"event":"mcp_event_\(webhook\|delivery\).*' $EVIDENCE/vite.log | jq -c '[.event, .attempt, .status, .outcome]'
received | grep -c /moved
```

Unsubscribe, then push another run. Nothing new may reach `/receiver/ok`:

```sh
events unsubscribe ok; run 603 RUNNING; sleep 4; received | grep '/receiver/ok'
```

## Gotchas

- The callback is checked once per five minutes for the same URL and secret. A new `SECRET` forces a new check.
- There is a limit of 10 checks per minute for an account.
- The log names a 3xx outcome `http_4xx`. Read `status` for the real code.
