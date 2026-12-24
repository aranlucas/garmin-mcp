import { env } from "cloudflare:workers";
import { afterEach, expect, it, vi } from "vitest";
import { garminAccess, garminLink } from "../src/auth";
import { authReply, credential, replies } from "./auth-gateway";
import { requestUrl } from "./support";

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it("asks Auth for one user's token with this Worker's own client credentials", async () => {
  const fetcher = vi
    .fn<typeof fetch>()
    .mockImplementation(() => Promise.resolve(Response.json(credential("garmin-alice"))));

  vi.stubGlobal("fetch", fetcher);

  // Generated secrets are base64; RFC 6749 form-encodes "+", "/" and "=" before the Basic encoding.
  const config = { ...env, GARMIN_GATEWAY_CLIENT_SECRET: "a+b/c=" };
  expect(await garminLink(config, "auth-alice")).toMatchObject({ status: "linked" });

  expect(fetcher).toHaveBeenCalledOnce();
  const [[input, init] = []] = fetcher.mock.calls;
  expect(input && requestUrl(input)).toBe(
    "https://auth.aranlucas.workers.dev/api/auth/garmin/gateway/token",
  );
  expect(init).toMatchObject({
    method: "POST",
    redirect: "manual",
    body: '{"userId":"auth-alice"}',
  });
  expect(new Headers(init?.headers).get("Authorization")).toBe(
    `Basic ${btoa("garmin-gateway:a%2Bb%2Fc%3D")}`,
  );
});

it("reports a missing link and a needed reconnect as different states", async () => {
  authReply.mockImplementation(replies.notConnected);
  expect(await garminLink(env, "auth-alice")).toEqual({ status: "not_connected" });
  authReply.mockImplementation(replies.reauthRequired);
  expect(await garminLink(env, "auth-alice")).toEqual({ status: "reauth_required" });
});

it.each([
  { name: "a provider outage", reply: replies.outage, reason: 503 },
  { name: "an Auth crash", reply: replies.status(500), reason: 500 },
  { name: "a wrong client secret", reply: replies.status(401), reason: 401 },
  { name: "a refused machine client", reply: replies.status(403), reason: 403 },
  { name: "a missing endpoint", reply: replies.status(404), reason: 404 },
  { name: "a redirect", reply: replies.status(302), reason: 302 },
  { name: "a failed connection", reply: replies.networkError, reason: "request_failed" },
  { name: "a 200 page", reply: () => new Response("<html>"), reason: "request_failed" },
  {
    name: "an unknown conflict",
    reply: () => Response.json({ error: "connection_superseded" }, { status: 409 }),
    reason: "invalid_reply",
  },
  {
    name: "an incomplete token",
    reply: replies.linked({ accessToken: "x" }),
    reason: "invalid_reply",
  },
])("never mistakes $name for a missing link", async ({ reply, reason }) => {
  const warn = vi.spyOn(console, "warn").mockReturnValue();
  authReply.mockImplementation(reply);
  expect(await garminLink(env, "auth-alice")).toEqual({ status: "unavailable" });
  // The whole line: no user, token or error text reaches the logs.
  expect(warn.mock.calls).toEqual([
    [JSON.stringify({ event: "garmin_credential_unavailable", reason })],
  ]);
});

it("refuses a token at its exact expiry, even for a different account", async () => {
  vi.useFakeTimers({ now: 1_000, toFake: ["Date"] });
  const valid = { ...credential("owner"), expiresAt: 1_001 };
  authReply.mockImplementation(replies.linked(valid));
  expect(await garminAccess(env, "auth-alice", "owner")).toEqual({
    status: "linked",
    credential: valid,
  });
  expect(await garminAccess(env, "auth-alice", "other-owner")).toEqual({ status: "mismatch" });

  // A mismatch deletes data, so only a usable token may establish one.
  vi.setSystemTime(1_001);
  expect(await garminAccess(env, "auth-alice", "owner")).toEqual({ status: "unavailable" });
  expect(await garminAccess(env, "auth-alice", "other-owner")).toEqual({ status: "unavailable" });
});
