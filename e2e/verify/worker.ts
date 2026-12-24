// The real Worker with its two external boundaries stubbed: Garmin's API and Auth's token broker.
import { env, WorkerEntrypoint } from "cloudflare:workers";

export * from "../../src/index";

export { default } from "../../src/index";

const realFetch = globalThis.fetch;

const loopback = new URL(env.AUTH_ISSUER).origin;

/** Event callbacks and file downloads leave through the runtime's fetch, to local-issuer.ts. */
function loopbackUrl(url: URL) {
  if (url.hostname === "receiver.example.com") {
    return `${loopback}/receiver${url.pathname}`;
  }

  return url.pathname === "/wellness-api/rest/activityFile"
    ? `${loopback}/garmin/file${url.search}`
    : null;
}

globalThis.fetch = (input, init) => {
  const url = new URL(input instanceof Request ? input.url : input);

  if (url.hostname === "127.0.0.1") {
    return realFetch(input, init);
  }

  const local = loopbackUrl(url);

  if (local) {
    return realFetch(new Request(local, new Request(input, init)));
  }

  if (url.pathname.endsWith("/user/permissions")) {
    return Promise.resolve(
      Response.json({ permissions: ["HEALTH_EXPORT", "ACTIVITY_EXPORT", "WORKOUT_IMPORT"] }),
    );
  }

  return Promise.resolve(
    Response.json({ error: `verify stub: no fixture for ${url.pathname}` }, { status: 502 }),
  );
};

export class GarminTokens extends WorkerEntrypoint {
  accessToken(subject: string) {
    return { accessToken: "fixture", expiresAt: Date.now() + 3_600_000, garminUserId: subject };
  }
}
