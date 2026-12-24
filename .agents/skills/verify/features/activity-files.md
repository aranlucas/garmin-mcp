# Get the full recording of an activity

After a workout, Garmin sends a one-use link to the recorded FIT file. The Worker downloads it with the user's Garmin token, decodes it and keeps the result.

## Sub-features

- Background download after a push
- Decoded sessions, laps and samples from the activity tool
- A link that redirects is refused, and the token goes nowhere else

## How to get to it (user POV)

Finish a workout and sync. Then ask the client for the details of that activity, such as heart rate or laps.

## Driving it with MCP Inspector and curl

Preconditions: the [baseline](README.md#baseline-preconditions).

Push two activities and their file links. The second link redirects:

```sh
fit() { push "{\"activities\":[{\"userId\":\"verify-user\",\"summaryId\":\"$1\",\"activityId\":$1,\"activityName\":\"Verify $1\",\"activityType\":\"RUNNING\",\"calendarDate\":\"2026-12-21\",\"durationInSeconds\":1800}]}"; push "{\"activityFiles\":[{\"userId\":\"verify-user\",\"activityId\":$1,\"summaryId\":\"f$1\",\"fileType\":\"FIT\",\"startTimeInSeconds\":1792807200,\"callbackURL\":\"https://apis.garmin.com/wellness-api/rest/activityFile?id=$1&token=$2\"}]}"; }
fit 501 ok; fit 502 redirect
```

Read the first one. It must be `available`, with recorded messages:

```sh
tool get_garmin_activity '{"activityId":"501"}' > $EVIDENCE/activity.json; echo "exit $?"
jq -c '.result.structuredContent.data.fit | [.availability, .fileSummaryId, (.messages | keys)]' $EVIDENCE/activity.json
```

Read its samples. There must be three heart-rate readings of 140:

```sh
tool get_garmin_samples '{"activityId":"501","metrics":["heartRate"]}' | jq -c '.result.structuredContent.data.series[] | [.metric, .recorded, .points]'
```

Read the second one twice. The first read says `unavailable` if it did the download itself, or `download_failed` if the background download came first. The second read must say `download_failed`. The summary is there both times:

```sh
for i in 1 2; do tool get_garmin_activity '{"activityId":"502"}' | tee $EVIDENCE/activity-redirect.json | jq -c '.result.structuredContent.data | [.summary.activityName, .fit.availability]'; done
```

Check what left the Worker. There must be two `/garmin/file` requests and no `/moved`:

```sh
received | grep -c '/garmin/file'; received | grep -c '/moved'
```

## Gotchas

- A link works once. Reading the activity again uses the stored result, so it adds no request.
- The file does not come from Garmin here. `test/support.ts` makes it.
