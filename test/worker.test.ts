/* oxlint-disable no-await-in-loop -- Each invalid token is verified separately to identify the failing policy. */
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { z } from "zod";
import type { GarminCredential } from "../src/auth";
import { env } from "cloudflare:workers";
import {
  createExecutionContext,
  waitOnExecutionContext,
  runInDurableObject,
  runDurableObjectAlarm,
} from "cloudflare:test";
import { generateKeyPair, exportJWK, SignJWT } from "jose";
import { assert, beforeAll, afterEach, expect, it, onTestFinished, vi } from "vitest";
import { Webhook } from "standardwebhooks";
import { userStore } from "../src/push/store";
import worker from "../src/index";
import { authReply, replies, stubFetch } from "./auth-gateway";
import { requestUrl } from "./support";
import { receivePush } from "../src/push/handler";

const base = env.PUBLIC_URL;

const rejectionLog = z.strictObject({
  event: z.literal("garmin_push_rejected"),
  reason: z.literal("too_large"),
});

let privateKey: CryptoKey;

let jwk: object;

beforeAll(async () => {
  const pair = await generateKeyPair("RS256");
  privateKey = pair.privateKey;
  jwk = await exportJWK(pair.publicKey);
});

afterEach(() => vi.unstubAllGlobals());

const jwt = (subject = "auth-alice") =>
  new SignJWT({ scope: "garmin:access" })
    .setProtectedHeader({ alg: "RS256", kid: "fixture" })
    .setSubject(subject)
    .setIssuer(env.AUTH_ISSUER)
    .setAudience(`${base}/mcp`)
    .setIssuedAt()
    .setExpirationTime("15m")
    .sign(privateKey);

/** Link every caller to one Garmin credential. */
function link(credential: GarminCredential) {
  authReply.mockImplementation(replies.linked(credential));
}

function send(path: string, init?: RequestInit) {
  return dispatch(new Request(base + path, init));
}

async function dispatch(request: Request) {
  const ctx = createExecutionContext();
  const response = await worker.fetch(request, env, ctx);
  await waitOnExecutionContext(ctx);

  return response;
}

async function connectClient(handle: (request: Request) => Promise<Response>) {
  const client = new Client(
    { name: "event-client", version: "1.0.0" },
    { versionNegotiation: { mode: { pin: "2026-07-28" } } },
  );

  onTestFinished(() => client.close());
  await client.connect(
    new StreamableHTTPClientTransport(new URL("/mcp", base), {
      requestInit: { headers: { Authorization: `Bearer ${await jwt()}` } },
      fetch: (input, init) => handle(new Request(input, init)),
    }),
  );

  return client;
}

function accountRequest(method: "resources/list" | "resources/read", authorization?: string) {
  const headers = new Headers({
    "Content-Type": "application/json",
    Accept: "application/json, text/event-stream",
    "MCP-Protocol-Version": "2026-07-28",
    "Mcp-Method": method,
  });

  const meta = {
    "io.modelcontextprotocol/protocolVersion": "2026-07-28",
    "io.modelcontextprotocol/clientInfo": { name: "account-test", version: "1.0.0" },
    "io.modelcontextprotocol/clientCapabilities": {},
  };

  const params =
    method === "resources/read" ? { uri: "garmin://account", _meta: meta } : { _meta: meta };

  if (authorization) {
    headers.set("Authorization", `Bearer ${authorization}`);
  }

  if (method === "resources/read") {
    headers.set("Mcp-Name", "garmin://account");
  }

  return send("/mcp", {
    method: "POST",
    headers,
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method,
      params,
    }),
  });
}

// Run before any test warms the Worker's signing-key cache.
it("returns a service error when Auth signing keys cannot be fetched", async () => {
  const fetcher = vi.fn<typeof fetch>().mockResolvedValue(new Response(null, { status: 503 }));
  stubFetch(fetcher);

  const response = await accountRequest("resources/list", await jwt());

  expect(fetcher.mock.calls.map(([input]) => requestUrl(input))).toEqual([
    `${env.AUTH_ISSUER}/jwks`,
  ]);
  expect(response.status).toBe(503);
  expect(response.headers.get("WWW-Authenticate")).toBeNull();
  expect(authReply).not.toHaveBeenCalled();
});

it("lists and reads the authenticated Garmin account without another upstream lookup", async () => {
  const fetcher = vi.fn<typeof fetch>().mockImplementation((input) => {
    expect(requestUrl(input)).toBe(`${env.AUTH_ISSUER}/jwks`);

    return Promise.resolve(Response.json({ keys: [{ ...jwk, kid: "fixture", alg: "RS256" }] }));
  });

  stubFetch(fetcher);

  link({
    accessToken: "private-account-resource-token",
    expiresAt: Date.now() + 60_000,
    garminUserId: "garmin-http-account",
  });

  const token = await jwt();
  const listed = await accountRequest("resources/list", token);
  expect(listed.status).toBe(200);
  expect(await listed.json()).toMatchObject({
    result: {
      resources: [
        { name: "garmin-account", uri: "garmin://account", mimeType: "application/json" },
        { name: "garmin-day", uri: "ui://garmin/day.html" },
        { name: "garmin-activity", uri: "ui://garmin/activity.html" },
        { name: "garmin-workout", uri: "ui://garmin/workout.html" },
      ],
    },
  });
  const read = await accountRequest("resources/read", token);
  const text = await read.text();
  expect(read.status, text).toBe(200);
  expect(JSON.parse(text)).toMatchObject({
    result: {
      ttlMs: 0,
      cacheScope: "private",
      contents: [
        {
          uri: "garmin://account",
          mimeType: "application/json",
          text: '{"userId":"garmin-http-account"}',
        },
      ],
    },
  });
  expect(text).not.toContain("private-account-resource-token");
  expect(text).not.toContain("auth-alice");
  expect(text).not.toContain(token);
  expect(authReply.mock.calls).toEqual([["auth-alice"], ["auth-alice"]]);
  expect(
    fetcher.mock.calls.every(([input]) => requestUrl(input) === `${env.AUTH_ISSUER}/jwks`),
  ).toBe(true);
});

it.each(["resources/list", "resources/read"] as const)(
  "requires authentication before %s can expose account metadata",
  async (method) => {
    link({
      accessToken: "private-account-resource-token",
      expiresAt: Date.now() + 60_000,
      garminUserId: "garmin-http-account",
    });

    for (const token of [undefined, "invalid-token"]) {
      const response = await accountRequest(method, token);
      expect(response.status).toBe(401);
      expect(response.headers.get("Cache-Control")).toBe("no-store");
      expect(await response.text()).toBe("");
    }

    expect(authReply).not.toHaveBeenCalled();
  },
);

const outage = {
  status: 503,
  code: "unavailable",
  error: "Garmin access could not be checked. Your Garmin link is unchanged. Retry shortly.",
};

it.each([
  {
    name: "a missing link",
    reply: replies.notConnected,
    status: 409,
    code: "not_connected",
    error: "Garmin is not linked. Link Garmin in Auth, then try again.",
  },
  {
    name: "a link that needs reconnecting",
    reply: replies.reauthRequired,
    status: 409,
    code: "reauth_required",
    error: "Garmin needs to be reconnected. Reconnect Garmin in Auth, then try again.",
  },
  { name: "an outage", reply: replies.outage, ...outage },
  { name: "a refused machine client", reply: replies.status(401), ...outage },
  { name: "a failed connection", reply: replies.networkError, ...outage },
  {
    name: "an expired token",
    reply: replies.linked({ accessToken: "private-token", expiresAt: 1, garminUserId: "old" }),
    ...outage,
  },
  {
    name: "a missing account ID",
    reply: replies.linked({ accessToken: "private-token", expiresAt: 9e12 }),
    ...outage,
  },
  {
    name: "an empty account ID",
    reply: replies.linked({ accessToken: "private-token", expiresAt: 9e12, garminUserId: "" }),
    ...outage,
  },
])("tells the MCP client about $name without challenging its token", async (expected) => {
  stubFetch(
    vi.fn(() =>
      Promise.resolve(Response.json({ keys: [{ ...jwk, kid: "fixture", alg: "RS256" }] })),
    ),
  );
  authReply.mockImplementation(expected.reply);

  const response = await accountRequest("resources/read", await jwt());

  expect(authReply).toHaveBeenCalledWith("auth-alice");
  expect(response.status).toBe(expected.status);
  // A challenge would send the client to sign in again, which cannot fix any of these.
  expect(response.headers.get("WWW-Authenticate")).toBeNull();
  expect(response.headers.get("Cache-Control")).toBe("no-store");
  expect(await response.json()).toEqual({ code: expected.code, error: expected.error });
});

it("isolates account resources across HTTP callers and rechecks a disconnected link", async () => {
  stubFetch(
    vi.fn(() =>
      Promise.resolve(Response.json({ keys: [{ ...jwk, kid: "fixture", alg: "RS256" }] })),
    ),
  );
  authReply.mockImplementation((subject: string) =>
    Response.json({
      accessToken: `private-${subject}`,
      expiresAt: Date.now() + 60_000,
      garminUserId: subject === "auth-alice" ? "garmin-alice" : "garmin-bob",
    }),
  );
  const aliceToken = await jwt();
  const bobToken = await jwt("auth-bob");

  const [alice, bob] = await Promise.all([
    accountRequest("resources/read", aliceToken),
    accountRequest("resources/read", bobToken),
  ]);

  const aliceText = await alice.text();
  const bobText = await bob.text();
  expect(alice.status, aliceText).toBe(200);
  expect(bob.status, bobText).toBe(200);
  expect(aliceText).toContain("garmin-alice");
  expect(aliceText).not.toContain("garmin-bob");
  expect(bobText).toContain("garmin-bob");
  expect(bobText).not.toContain("garmin-alice");
  expect(aliceText + bobText).not.toContain("private-");
  authReply.mockImplementation(replies.notConnected);
  const disconnected = await accountRequest("resources/read", aliceToken);
  expect(disconnected.status).toBe(409);
  expect(disconnected.headers.get("WWW-Authenticate")).toBeNull();
});

it("advertises shared Auth and rejects unauthenticated, legacy-key and retired issuer access", async () => {
  const resourceMetadataPath = "/.well-known/oauth-protected-resource/mcp";
  const metadata = await (await send(resourceMetadataPath)).json();
  expect(metadata).toMatchObject({
    resource: `${base}/mcp`,
    authorization_servers: [env.AUTH_ISSUER],
    scopes_supported: ["garmin:access"],
    bearer_methods_supported: ["header"],
  });
  expect(await (await send("/.well-known/oauth-protected-resource")).json()).toEqual(metadata);

  const challenge = `Bearer resource_metadata="${base}${resourceMetadataPath}", scope="garmin:access"`;
  const missing = await send("/mcp");
  expect(missing.status).toBe(401);
  expect(missing.headers.get("WWW-Authenticate")).toBe(challenge);

  const legacy = await send("/mcp", { headers: { Authorization: "Bearer old-personal-key" } });
  expect(legacy.status).toBe(401);
  expect(legacy.headers.get("WWW-Authenticate")).toContain(challenge);
  expect(legacy.headers.get("WWW-Authenticate")).toContain('error="invalid_token"');

  for (const path of [
    "/authorize",
    "/oauth/token",
    "/oauth/register",
    "/training/mcp",
    "/training/oauth/token",
  ]) {
    expect((await send(path)).status).toBe(404);
  }
});

it("verifies signed Auth tokens and serves the merged catalog over actual MCP HTTP", async () => {
  stubFetch(
    vi.fn((input: RequestInfo | URL) => {
      if (requestUrl(input) === "https://apis.garmin.com/partner-gateway/rest/user/permissions") {
        return Promise.resolve(
          Response.json({ permissions: ["ACTIVITY_EXPORT", "HEALTH_EXPORT"] }),
        );
      }

      expect(requestUrl(input)).toBe(`${env.AUTH_ISSUER}/jwks`);

      return Promise.resolve(
        Response.json({ keys: [{ ...jwk, kid: "fixture", alg: "RS256", use: "sig" }] }),
      );
    }),
  );

  link({
    accessToken: "private-garmin-token",
    expiresAt: Date.now() + 3600000,
    garminUserId: "garmin-alice",
  });

  let discovery: Response | undefined;

  const client = await connectClient(async (request) => {
    const response = await dispatch(request);

    // client.discover() omits resultType and the OpenAI events capability.
    if (request.headers.get("Mcp-Method") === "server/discover") {
      discovery = response.clone();
    }

    return response;
  });

  const text = JSON.stringify(await client.listTools());
  expect(text).toContain('"create_workout"');
  expect(text).toContain('"list_garmin_summaries"');
  expect(text).not.toContain("private-garmin-token");
  expect(text).not.toContain('"get_profile"');

  await client.discover();
  assert.isDefined(discovery);
  expect(discovery.status).toBe(200);

  const result = z.object({
    result: z.object({
      resultType: z.literal("complete"),
      supportedVersions: z.tuple([z.literal("2026-07-28")]),
      capabilities: z.object({ events: z.strictObject({}) }),
    }),
  });

  result.parse(await discovery.json());

  const catalog = await client.request(
    { method: "events/list", params: {} },
    z.looseObject({ events: z.array(z.looseObject({ name: z.string() })) }),
  );

  const catalogText = JSON.stringify(catalog);
  expect(catalogText).toContain("garmin.activity.completed");
  expect(catalogText).toContain("garmin.sleep.available");
  expect(catalogText).toContain("garmin.health_snapshot.available");
  expect(catalogText).not.toContain("private-garmin-token");
});

it.each([
  { name: "Garmin audience and scope", fields: {}, status: 200 },
  {
    name: "another Auth resource's audience",
    fields: { aud: "https://auth.aranlucas.workers.dev" },
    status: 401,
  },
  { name: "missing Garmin scope", fields: { scope: "email" }, status: 403 },
  { name: "wrong issuer", fields: { iss: "https://other.example" }, status: 401 },
  {
    name: "expired subject lifetime",
    fields: { iat: Math.floor(Date.now() / 1000) - 120, exp: Math.floor(Date.now() / 1000) - 60 },
    status: 401,
  },
  // A sender-constrained token must not be replayable as a plain bearer token.
  { name: "a DPoP key binding", fields: { cnf: { jkt: "fixture-thumbprint" } }, status: 401 },
  { name: "a malformed scope claim", fields: { scope: "garmin:access  email" }, status: 401 },
])("checks Auth exchange-shaped tokens with $name", async ({ fields, status }) => {
  stubFetch(
    vi.fn(() =>
      Promise.resolve(Response.json({ keys: [{ ...jwk, kid: "fixture", alg: "RS256" }] })),
    ),
  );

  link({
    accessToken: "private-garmin-token",
    expiresAt: Date.now() + 3600000,
    garminUserId: "garmin-alice",
  });

  // Match Auth's RFC 8693 output; the real exchange and its consent checks live in Auth.
  const token = await new SignJWT({
    sub: "auth-alice",
    iss: env.AUTH_ISSUER,
    aud: `${base}/mcp`,
    scope: "garmin:access",
    client_id: "exchange-service",
    sid: "subject-session",
    reference_id: "subject-reference",
    iat: Math.floor(Date.now() / 1000),
    exp: Math.floor(Date.now() / 1000) + 60,
    ...fields,
  })
    .setProtectedHeader({ alg: "RS256", kid: "fixture", typ: "at+jwt" })
    .sign(privateKey);

  const response = await send("/mcp", {
    method: "POST",
    headers: {
      Authorization: `bearer ${token}`,
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
  });

  const challenge = response.headers.get("WWW-Authenticate");

  const expectedParameters: unknown = expect.arrayContaining([
    expect.stringMatching(/^Bearer /),
    expect.stringContaining(`resource_metadata="${base}/.well-known/oauth-protected-resource/mcp"`),
    expect.stringContaining('scope="garmin:access"'),
    expect.stringContaining(
      status === 403 ? 'error="insufficient_scope"' : 'error="invalid_token"',
    ),
    expect.stringContaining("error_description="),
  ]);

  expect(response.status).toBe(status);
  expect(challenge?.split(", ") ?? []).toEqual(status === 200 ? [] : expectedParameters);
  expect(authReply.mock.calls).toEqual(status === 200 ? [["auth-alice"]] : []);
  expect((await response.text()).includes('"list_garmin_summaries"')).toBe(status === 200);
});

it.each([
  "/webhook/garmin",
  "/webhook/garmin/wrong",
  `/webhook/garmin?${new URLSearchParams({ token: env.GARMIN_PUSH_TOKEN })}`,
])("rejects Garmin delivery without a valid path credential at %s", async (path) => {
  const id = crypto.randomUUID();

  const response = await send(path, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "garmin-client-id": "public-client-id",
    },
    body: JSON.stringify({
      dailies: [{ userId: id, summaryId: "rejected-push", calendarDate: "2026-10-23" }],
    }),
  });

  expect(response.status).toBe(404);
  expect(await userStore(env, id).get("dailies", "rejected-push")).toBeNull();
});

it("has one keyless setup with honest retention and AI consent details", async () => {
  const home = await (await send("/")).text();
  expect(home).toContain("Sign in with Auth");
  expect(home).not.toContain("Create your Garmin key");
  const privacy = await (await send("/privacy")).text();
  expect(privacy).toContain("retained until you delete them or disconnect Garmin");
  expect(privacy).not.toContain("90 days");
  expect(privacy).toContain("train, evaluate, or improve AI models");
  expect(privacy).toContain("Auth connected accounts");
});

it.each([`/webhook/garmin/${env.GARMIN_PUSH_TOKEN}`, `/garmin/push/${env.GARMIN_PUSH_TOKEN}`])(
  "accepts and durably stores Garmin delivery at %s",
  async (path) => {
    const id = crypto.randomUUID();

    const response = await send(path, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        dailies: [{ userId: id, summaryId: "http-push", calendarDate: "2026-10-23", steps: 321 }],
      }),
    });

    expect(response.status).toBe(200);
    expect(await userStore(env, id).get("dailies", "http-push")).toContain('"steps":321');
  },
);

it("rejects an /mcp body over 64 KiB", async () => {
  stubFetch(
    vi.fn(() =>
      Promise.resolve(Response.json({ keys: [{ ...jwk, kid: "fixture", alg: "RS256" }] })),
    ),
  );

  link({
    accessToken: "private-garmin-token",
    expiresAt: Date.now() + 3600000,
    garminUserId: "garmin-alice",
  });

  const response = await send("/mcp", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${await jwt()}`,
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/list",
      params: { padding: "x".repeat(100 * 1024) },
    }),
  });

  expect(response.status).toBe(413);
});

it("checks the Garmin delivery credential before reading the body", async () => {
  const response = await send("/webhook/garmin/wrong", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: "{not json",
  });

  expect(response.status).toBe(404);
});

it("accepts a Garmin delivery larger than 4 MiB and refuses one over the delivery limit", async () => {
  const id = crypto.randomUUID();
  const path = `/webhook/garmin/${env.GARMIN_PUSH_TOKEN}`;
  const headers = { "Content-Type": "application/json" };

  // 60 records of about 90 KiB each: a large delivery made of ordinary-sized rows.
  const dailies = Array.from({ length: 60 }, (_, index) => ({
    userId: id,
    summaryId: `large-${index}`,
    calendarDate: "2026-10-23",
    padding: "x".repeat(90 * 1024),
  }));

  const large = JSON.stringify({ dailies });
  expect(large.length).toBeGreaterThan(4 * 1024 * 1024);

  const accepted = await send(path, { method: "POST", headers, body: large });
  expect(accepted.status).toBe(200);
  expect(await userStore(env, id).get("dailies", "large-59")).not.toBeNull();

  const logs = vi.spyOn(console, "warn").mockImplementation(() => {});
  const tooLarge = JSON.stringify({ dailies: [{ padding: "x".repeat(8 * 1024 * 1024) }] });
  const refused = await send(path, { method: "POST", headers, body: tooLarge });
  const lines = logs.mock.calls.map(([line]) => String(line));
  logs.mockRestore();

  expect(refused.status).toBe(413);
  expect(lines.map((line) => rejectionLog.parse(JSON.parse(line)))).toEqual([
    { event: "garmin_push_rejected", reason: "too_large" },
  ]);
});

it("verifies the OpenAI Events HTTP subscribe, signed delivery, refresh, and unsubscribe lifecycle", async () => {
  const signingSecret = `whsec_${Buffer.alloc(32, 7).toString("base64")}`;
  const callback = "https://callback.example.com/http-events";
  const accountId = "auth-alice";
  const store = userStore(env, accountId);
  const delivered: object[] = [];
  let verifications = 0;

  link({
    accessToken: "private-http-token",
    expiresAt: Date.now() + 60000,
    garminUserId: accountId,
  });

  onTestFinished(() => store.clear());

  stubFetch(
    vi.fn<typeof fetch>().mockImplementation((input, init) => {
      const url = requestUrl(input);

      if (url === `${env.AUTH_ISSUER}/jwks`) {
        return Promise.resolve(Response.json({ keys: [{ ...jwk, kid: "fixture", alg: "RS256" }] }));
      }

      if (url === "https://apis.garmin.com/partner-gateway/rest/user/permissions") {
        return Promise.resolve(
          Response.json({ permissions: ["ACTIVITY_EXPORT", "HEALTH_EXPORT"] }),
        );
      }

      if (url !== callback) {
        throw new Error("Unexpected HTTP destination");
      }

      const headers = Object.fromEntries(new Headers(init?.headers));
      const body = z.string().parse(init?.body);
      const data = new Webhook(signingSecret).verify(body, headers);

      const verification = z
        .object({ type: z.literal("verification"), challenge: z.string() })
        .safeParse(data);

      if (verification.success) {
        verifications++;

        return Promise.resolve(Response.json({ challenge: verification.data.challenge }));
      }

      const event = z
        .object({
          eventId: z.string(),
          name: z.literal("garmin.activity.completed"),
          timestamp: z.iso.datetime(),
          data: z.object({ summaryId: z.string(), activityType: z.literal("RUNNING") }),
          cursor: z.null(),
        })
        .parse(data);

      delivered.push(event);

      return Promise.resolve(new Response(null, { status: 200 }));
    }),
  );

  let invalidName: string | null | undefined;

  const statuses: number[] = [];

  const client = await connectClient(async (request) => {
    const { headers } = request;

    if (invalidName === null) {
      headers.delete("Mcp-Name");
    } else if (invalidName !== undefined) {
      headers.set("Mcp-Name", invalidName);
    }

    const response = await dispatch(request);
    statuses.push(response.status);

    return response;
  });

  async function expectInvalidNames<T>(request: () => Promise<T>) {
    for (const name of [null, "garmin.sleep.available"]) {
      invalidName = name;
      await expect(request()).rejects.toBeInstanceOf(Error);
      expect(statuses.pop()).toBe(400);
    }

    invalidName = undefined;
  }

  const params = {
    name: "garmin.activity.completed",
    arguments: { activityTypes: ["RUNNING"], minDurationSeconds: 600 },
    delivery: { mode: "webhook", url: callback, secret: signingSecret },
    cursor: null,
  };

  const subscribe = () =>
    client.request(
      { method: "events/subscribe", params },
      z.object({
        id: z.string(),
        refreshBefore: z.iso.datetime(),
        cursor: z.null(),
        truncated: z.literal(false),
      }),
    );

  await expectInvalidNames(subscribe);
  expect(verifications).toBe(0);

  expect(
    await runInDurableObject(store, (_instance, context) =>
      context.storage.sql.exec("SELECT id FROM event_subscriptions").toArray(),
    ),
  ).toEqual([]);

  const subscription = await subscribe();
  expect(statuses.pop()).toBe(200);
  expect(verifications).toBe(1);
  expect((await subscribe()).id).toBe(subscription.id);
  expect(verifications).toBe(1);

  const push = (summaryId: string, activityType: string) =>
    receivePush(
      new Request("https://receiver.example.com", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          activities: [
            {
              userId: accountId,
              summaryId,
              calendarDate: "2026-10-24",
              activityType,
              durationInSeconds: 1800,
            },
          ],
        }),
      }),
      env,
      env.GARMIN_PUSH_TOKEN,
    );

  await push("http-run", "RUNNING");
  await push("http-ride", "CYCLING");

  const webhook = { mode: "webhook", url: callback };

  const unsubscribe = (delivery: typeof webhook | Pick<typeof webhook, "url">) =>
    client.request(
      {
        method: "events/unsubscribe",
        params: {
          name: params.name,
          arguments: params.arguments,
          delivery,
        },
      },
      z.object({}),
    );

  await expectInvalidNames(() => unsubscribe(webhook));

  await runInDurableObject(store, (_instance, context) =>
    context.storage.sql.exec("UPDATE event_deliveries SET next_at=0").toArray(),
  );
  await runDurableObjectAlarm(store);
  expect(delivered).toHaveLength(1);
  expect(delivered[0]).toMatchObject({ data: { summaryId: "http-run" } });

  await unsubscribe(webhook);
  await unsubscribe({ url: callback });
  await push("after-unsubscribe", "RUNNING");
  expect(await runDurableObjectAlarm(store)).toBe(false);
  expect(delivered).toHaveLength(1);
});

it("binds the production alias challenge and metadata to the same origin", async () => {
  const alias = "https://garmin.lucasarango.space";
  const bindings: Env = { ...env, PUBLIC_URL: "https://garmin-mcp.aranlucas.workers.dev" };
  const ctx = createExecutionContext();
  const path = "/.well-known/oauth-protected-resource/mcp";
  const response = await worker.fetch(new Request(alias + path), bindings, ctx);
  expect(await response.json()).toMatchObject({ resource: alias + "/mcp" });
  const challenge = await worker.fetch(new Request(alias + "/mcp"), bindings, ctx);
  expect(challenge.headers.get("WWW-Authenticate")).toContain(alias + path);
  await waitOnExecutionContext(ctx);
});
