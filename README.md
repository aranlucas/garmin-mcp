# Garmin MCP

[Setup guide](https://garmin.lucasarango.space/#connect) · [Privacy and data retention](https://garmin.lucasarango.space/privacy)

Ask your assistant about synced activities, sleep and workouts. Add the HTTP connector below to an MCP client, sign in to [Auth](https://auth.lucasarango.space/) and link Garmin. You don’t need an API key.

![A trail runner follows a ridge as an orange route becomes a pulse trace.](docs/images/training.jpg)

Use the endpoint advertised by the connector’s [OAuth metadata](https://garmin.lucasarango.space/.well-known/oauth-protected-resource/mcp).

```text
https://garmin-mcp.aranlucas.workers.dev/mcp
```

Tools read synced Health and Activity data (including decoded FIT files), manage Training workouts and calendar entries, and delete stored data. Results leave out sample series but name them in `samplesAvailable`; read those with `get_garmin_samples`. Some hosts also show interactive views, and event-capable clients can subscribe to new activities, sleep, body composition and Health Snapshots.

- **No historical backfill.** Data arrives after the user authorizes sharing and syncs their device. Empty results mean no received records, not zero activity.
- Stored records don't expire. Delete them with `delete_stored_garmin_data`, or disconnect Garmin or withdraw sharing in Garmin. Removing only the MCP client does not stop collection. Read [privacy and AI processing](https://garmin.lucasarango.space/privacy) before connecting an assistant.
- Workout changes require user approval of details and dates. Do not repeat an ambiguous write automatically. A successful schedule does not confirm watch delivery.
- `/mcp` answers `409` with `code` `not_connected` or `reauth_required` when the user must link or reconnect Garmin in Auth, and `503` `unavailable` when the link could not be checked: retry later.

## Development

```sh
pnpm install --frozen-lockfile
pnpm run typegen            # generate Worker types before the first pre-commit lint
pnpm run install:chromium   # once; may need root on Linux
pnpm dev
pnpm check                  # same checks as CI, with fake credentials
```

`pnpm dev` gets a development `GARMIN_PUSH_TOKEN` from Infisical, using a login in the maintainer's macOS Keychain ([`.env.schema`](.env.schema)). Without that login, use any random value of at least 32 characters: `NO_INFISICAL=true GARMIN_PUSH_TOKEN=... pnpm dev`. Never use the production token locally. A `.dev.vars` file replaces these values, so delete an old one.

`docs/garmin-*-openapi.json` are API-generation inputs. Run `pnpm generate:api` after changing them.

## Configuration and deployment

The [Auth service](https://auth.lucasarango.space/) needs `GARMIN_CLIENT_ID`, `GARMIN_CLIENT_SECRET`, `GARMIN_MCP_RESOURCE` and its `GARMIN_BROKER` binding. This Worker needs `AUTH_ISSUER=https://auth.aranlucas.workers.dev/api/auth`, `USER_DATA`, the private `GARMIN_PUSH_TOKEN`, and `GARMIN_GATEWAY_CLIENT_ID` with `GARMIN_GATEWAY_CLIENT_SECRET`.

That client ID and secret identify this Worker at Auth's `POST /garmin/gateway/token`; set the same secret in Auth. It is separate from `GARMIN_CLIENT_SECRET` and `GARMIN_PUSH_TOKEN`. If the log event `garmin_credential_unavailable` keeps giving reason 401 or 403, check the secret and the client's grants in Auth.

In Garmin's API Configuration Tool, enable Health, Activity and Training, and point the push categories, both common notifications and Activity Files at `https://garmin-mcp.aranlucas.workers.dev/webhook/garmin/<GARMIN_PUSH_TOKEN>`. Keep that whole URL private. The tool drops query parameters, so the token must stay in the path. After deploying, make one authenticated MCP request so file retrieval is bound to the account.

`pnpm run deploy` builds and deploys. For Workers Builds, use `pnpm run check:build`, then `pnpm exec cf deploy --prebuilt`.

## Live checks

These touch live services and are skipped unless their variable is set. Each `test/*-live.test.ts` defines its settings file. Keep those files outside the repository and credentials out of command arguments and logs.

- `pnpm smoke` checks the deployed service.
- `GARMIN_E2E_EXCHANGE_FILE=<file> pnpm exec vitest run --project exchange-live` checks token exchange and one read-only Garmin call.
- `GARMIN_E2E_PUSH_SECRET_FILE=<file> pnpm exec vitest run --project push-live` checks push delivery with a synthetic user.
- `GARMIN_BACKFILL_SETTINGS_FILE=<file> pnpm exec vitest run --project personal-backfill-live` validates a one-time import of your own activities; add `GARMIN_BACKFILL_COMMIT=1` to import them. Take `garminUserId` from the `garmin://account` resource, not the Personal API profile.
