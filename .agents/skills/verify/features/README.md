# Feature map

| File | Covers |
| --- | --- |
| [summaries.md](summaries.md) | Sign-in check, tool list, Garmin push, reading summaries, day view |
| [activity-files.md](activity-files.md) | FIT download after a push, and a link that redirects |
| [events.md](events.md) | Subscribe, signed delivery, redirects, unsubscribe |

## Baseline preconditions

- `SKILL.md` Launch has run, `doctor` shows no `FAIL`, and its Drive helpers are defined in this shell.
- The signed-in user and their Garmin account are both `verify-user`.
- Files can run in any order. Each uses its own record IDs.

## Proof rules

- A push that answers 200 was only accepted. Read the record back with a tool.
- For anything that leaves the Worker, check `received`. A tool or log can claim a request that was never sent.
- `/moved` must never be in `received`: it means a redirect was followed.
- For a refusal, also check that nothing was stored or sent.
