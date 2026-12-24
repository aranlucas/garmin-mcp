# Agent notes

- Before finishing, run `pnpm check` (about a minute) after `pnpm install --frozen-lockfile` and `pnpm run install:chromium`. It skips live services, real accounts, host integration and deployment.
- Never create workouts or calendar entries in a real Garmin account for testing: deleted fixtures left broken cards in Garmin Connect. Test mutations with mocked responses.
- A null or failed credential or permission lookup is an outage, not a withdrawal: deny access, but never delete retained data. Only an explicit disconnect, deregistration or permission change deletes.
- Activity file links work once. Claim the link durably before downloading, and never download again after an ambiguous failure.
- Never return or log Garmin tokens, the push URL or callback URLs; log only fixed operational event names.
- Before adding a script file, try a tool's own flag, its config, a maintained plugin, a one-line package script, then a Vitest test. A custom script needs a first comment naming the native option it couldn't use and why (quoted in the PR), and a test.
- Use a maintained library for general-purpose code, first one already installed. The PR says why a dependency was added, or why no library fit.

## Tests

- Before adding a test, name the behavior, a credible mistake it catches, and an independently justified expected result.
- Prefer small, fast tests; use integration/E2E tests for interactions isolated tests cannot establish.
- Assert contracts, not internals. Do not copy implementation logic into assertions or mocks.
- Never delete or weaken a failing test to make the suite pass.
