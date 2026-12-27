import { oauthProviderResourceClient } from "@better-auth/oauth-provider/resource-client";
import { isAPIError } from "better-auth/api";
import { createAuthClient } from "better-auth/client";
import { encodeBasicCredentials, parseAccessTokenAuthorization } from "better-auth/oauth2";
import { env as workerEnv } from "cloudflare:workers";
import { z } from "zod";

export const GARMIN_SCOPE = "garmin:access";

/** Auth's Better Auth resource client: cached JWKS with key-rotation refetch and scope checks. */
const authClient = createAuthClient({
  baseURL: workerEnv.AUTH_ISSUER,
  fetchOptions: { redirect: "manual", retry: 0 },
  plugins: [oauthProviderResourceClient()],
});

const claims = z.object({ sub: z.string().min(1).max(255) });

export const customOrigin = "https://garmin.lucasarango.space";
export const productionOrigin = "https://garmin-mcp.aranlucas.workers.dev";

export function resourceOrigin(request: Request, env: Env) {
  return env.PUBLIC_URL === productionOrigin && new URL(request.url).origin === customOrigin
    ? customOrigin
    : env.PUBLIC_URL;
}

function bearerChallenge(origin: string, invalidToken = false) {
  const discovery = `Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource/mcp", scope="${GARMIN_SCOPE}"`;

  const challenge = invalidToken
    ? `${discovery}, error="invalid_token", error_description="The MCP access token is invalid or expired."`
    : discovery;

  return new Response(null, {
    status: 401,
    headers: { "WWW-Authenticate": challenge, "Cache-Control": "no-store" },
  });
}

/** Verify the MCP bearer token and retain the distinction between authentication and scope errors. */
export async function authenticate(request: Request, env: Env) {
  const origin = resourceOrigin(request, env);
  const authorization = parseAccessTokenAuthorization(request.headers.get("Authorization"));

  if (authorization?.scheme !== "Bearer") {
    return { response: bearerChallenge(origin) };
  }

  try {
    const payload = await authClient.verifyBearerToken(authorization.token, {
      jwksUrl: `${env.AUTH_ISSUER}/jwks`,
      verifyOptions: {
        issuer: env.AUTH_ISSUER,
        audience: new URL("/mcp", origin).href,
        algorithms: ["RS256"],
        requiredClaims: ["sub", "exp", "iat"],
      },
      requiredScopes: [GARMIN_SCOPE],
    });

    const subject = claims.safeParse(payload);

    return subject.success
      ? { userId: subject.data.sub }
      : { response: bearerChallenge(origin, true) };
  } catch (error) {
    if (isAPIError(error) && error.status === "FORBIDDEN") {
      const headers = new Headers(error.headers);
      headers.set("Cache-Control", "no-store");

      return { response: new Response(null, { status: 403, headers }) };
    }

    if (isAPIError(error) && error.status === "UNAUTHORIZED") {
      return { response: bearerChallenge(origin, true) };
    }

    return {
      response: Response.json(
        { error: "Auth could not verify the MCP access token. Retry shortly." },
        { status: 503, headers: { "Cache-Control": "no-store" } },
      ),
    };
  }
}

export const garminCredential = z.object({
  accessToken: z.string().min(1),
  expiresAt: z.number().positive(),
  garminUserId: z.string().min(1).max(255),
});

export type GarminCredential = z.infer<typeof garminCredential>;

/**
 * Auth's answer about one user's Garmin link. Only the exact replies below say anything about the
 * link; everything else is `unavailable`. None of them proves that consent was withdrawn, so no
 * status here may delete retained data.
 */
export type GarminLink =
  | { status: "linked"; credential: GarminCredential }
  | { status: "not_connected" | "reauth_required" | "unavailable" };

type CredentialAccess = GarminLink | { status: "mismatch" };

const linkProblem = z.object({ error: z.enum(["not_connected", "reauth_required"]) });

/** Auth refreshes the Garmin token inside this request, so allow for a slow provider. */
const TOKEN_TIMEOUT_MS = 20_000;

function unavailable(reason: number | "request_failed" | "invalid_reply"): GarminLink {
  // A steady 401 or 403 means this Worker's machine client is wrong, not that users unlinked.
  // oxlint-disable-next-line no-console -- Workers Logs receives only this fixed event and reason.
  console.warn(JSON.stringify({ event: "garmin_credential_unavailable", reason }));

  return { status: "unavailable" };
}

/** Ask Auth for the user's Garmin access token, as this Worker's own machine client. */
export async function garminLink(env: Env, userId: string): Promise<GarminLink> {
  try {
    const response = await fetch(`${env.AUTH_ISSUER}/garmin/gateway/token`, {
      method: "POST",
      headers: {
        Authorization: encodeBasicCredentials(
          env.GARMIN_GATEWAY_CLIENT_ID,
          env.GARMIN_GATEWAY_CLIENT_SECRET,
        ),
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ userId }),
      redirect: "manual",
      signal: AbortSignal.timeout(TOKEN_TIMEOUT_MS),
    });

    if (response.status !== 200 && response.status !== 409) {
      await response.body?.cancel();

      return unavailable(response.status);
    }

    const reply = await response.json();

    if (response.status === 409) {
      const problem = linkProblem.safeParse(reply);

      return problem.success ? { status: problem.data.error } : unavailable("invalid_reply");
    }

    const credential = garminCredential.safeParse(reply);

    return credential.success && credential.data.expiresAt > Date.now()
      ? { status: "linked", credential: credential.data }
      : unavailable("invalid_reply");
  } catch {
    return unavailable("request_failed");
  }
}

/** The link, but only when it is still the Garmin account whose data is stored. */
export async function garminAccess(
  env: Env,
  userId: string,
  garminUserId: string,
): Promise<CredentialAccess> {
  const link = await garminLink(env, userId);

  return link.status === "linked" && link.credential.garminUserId !== garminUserId
    ? { status: "mismatch" }
    : link;
}

export type AppBindings = { Bindings: Env; Variables: { parsedBody: unknown } };
