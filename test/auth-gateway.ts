import { decodeBasicCredentials } from "better-auth/oauth2";
import { env } from "cloudflare:workers";
import { vi } from "vitest";
import { z } from "zod";
import type { GarminCredential } from "../src/auth";
import { requestUrl, required } from "./support";

type Reply = () => Response | Promise<Response>;

const TOKEN_URL = `${env.AUTH_ISSUER}/garmin/gateway/token`;

export const credential = (garminUserId: string): GarminCredential => ({
  accessToken: `fixture-${garminUserId}`,
  expiresAt: Date.now() + 60_000,
  garminUserId,
});

/** The replies of Auth's `POST /garmin/gateway/token`, by name. */
export const replies = {
  linked: (body: Partial<GarminCredential>) => () => Response.json(body),
  notConnected: () => Response.json({ error: "not_connected" }, { status: 409 }),
  reauthRequired: () => Response.json({ error: "reauth_required" }, { status: 409 }),
  outage: () => Response.json({ error: "unavailable" }, { status: 503 }),
  status: (status: number) => () => new Response(null, { status }),
  networkError: () => Promise.reject(new TypeError("private network failure")),
} satisfies Record<string, Reply | ((...input: never[]) => Reply)>;

const linkedByDefault = (subject: string) => replies.linked(credential(subject))();

/** Auth's answer for one user. By default everybody is linked to a Garmin ID equal to their own. */
export const authReply = vi.fn<(subject: string) => Response | Promise<Response>>(linkedByDefault);

export function resetAuth() {
  authReply.mockReset().mockImplementation(linkedByDefault);
}

/** Answer in order, then repeat the last reply. */
export function replyInOrder(...queue: Reply[]) {
  const last = required(queue.at(-1), "Auth reply");
  authReply.mockImplementation(last);

  for (const reply of queue.slice(0, -1)) {
    authReply.mockImplementationOnce(reply);
  }
}

const tokenRequest = z.strictObject({ userId: z.string().min(1).max(128) });

/** Like Auth, refuse a wrong client secret and any body but `{ userId }`. */
async function tokenEndpoint(request: Request) {
  const client = decodeBasicCredentials(request.headers.get("Authorization") ?? "");

  if (
    client.clientId !== env.GARMIN_GATEWAY_CLIENT_ID ||
    client.clientSecret !== env.GARMIN_GATEWAY_CLIENT_SECRET
  ) {
    return new Response(null, { status: 401 });
  }

  const body = tokenRequest.safeParse(await request.json());

  return request.method === "POST" && body.success
    ? authReply(body.data.userId)
    : new Response(null, { status: 400 });
}

/** Stub fetch. Auth's token endpoint answers here, so `fetcher` sees every other request only. */
export function stubFetch(fetcher: typeof fetch) {
  vi.stubGlobal("fetch", (input: RequestInfo | URL, init?: RequestInit) =>
    requestUrl(input) === TOKEN_URL
      ? tokenEndpoint(new Request(input, init))
      : fetcher(input, init),
  );
}
