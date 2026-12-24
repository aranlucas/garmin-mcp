// The loopback side of a verify run. It signs one token, serves its JWKS and Auth's Garmin token
// endpoint (/garmin-link?state=unavailable changes its answer), stands in for an
// event receiver and Garmin's file download, and lists what it was sent at /requests. The token is
// at /token. Portless sets PORT, HOST and PORTLESS_URL.
// Usage: portless run node local-issuer.ts <issuer-path> <audience> <scope>
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { text } from "node:stream/consumers";
import { encodeBasicCredentials } from "better-auth/oauth2";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { z } from "zod";
import { recordedFitFixture } from "../../test/support.ts";

const [path, audience, scope] = z
  .tuple([z.string(), z.string(), z.string()])
  .parse(process.argv.slice(2));

const env = z
  .object({ PORT: z.coerce.number(), HOST: z.string().min(1), PORTLESS_URL: z.url() })
  .parse(process.env);

const { publicKey, privateKey } = await generateKeyPair("RS256");
const jwk = { ...(await exportJWK(publicKey)), kid: "verify", alg: "RS256", use: "sig" };

const token = await new SignJWT({ scope })
  .setProtectedHeader({ alg: "RS256", kid: "verify", typ: "JWT" })
  .setIssuer(`${env.PORTLESS_URL}${path}`)
  .setAudience(audience)
  .setSubject("verify-user")
  .setIssuedAt()
  .setExpirationTime("1h")
  .sign(privateKey);

const callback = z.object({ challenge: z.string().optional() }).loose();

type Received = { path: string; signed: boolean; body: z.infer<typeof callback> | null };

const requests: Received[] = [];

const linkState = z.enum(["linked", "not_connected", "reauth_required", "unavailable"]);

let link: z.infer<typeof linkState> = "linked";

const tokenRequest = z.strictObject({ userId: z.string().min(1) });

async function garminToken(request: IncomingMessage) {
  if (
    request.headers.authorization !==
    encodeBasicCredentials("garmin-gateway", "verify-only+client/secret=")
  ) {
    return new Response(null, { status: 401 });
  }

  const { userId } = tokenRequest.parse(JSON.parse(await text(request)));

  return link === "linked"
    ? Response.json({
        accessToken: "fixture",
        expiresAt: Date.now() + 3_600_000,
        garminUserId: userId,
      })
    : Response.json({ error: link }, { status: link === "unavailable" ? 503 : 409 });
}

async function answer(request: IncomingMessage): Promise<Response> {
  const url = new URL(request.url ?? "/", env.PORTLESS_URL);

  if (url.pathname === `${path}/jwks`) {
    return Response.json({ keys: [jwk] });
  }

  if (url.pathname === "/token") {
    return new Response(token);
  }

  if (url.pathname === `${path}/garmin/gateway/token`) {
    return garminToken(request);
  }

  if (url.pathname === "/garmin-link") {
    link = linkState.parse(url.searchParams.get("state"));

    return new Response(link);
  }

  if (url.pathname === "/requests") {
    return Response.json(requests);
  }

  const body = request.method === "POST" ? callback.parse(JSON.parse(await text(request))) : null;
  requests.push({
    path: url.pathname,
    signed: Boolean(request.headers["webhook-signature"]),
    body,
  });

  const moved = new Response(null, { status: 307, headers: { Location: "/moved" } });

  switch (url.pathname) {
    // "moves-later" passes verification, then redirects every event.
    case "/receiver/ok":
      return Response.json({ challenge: body?.challenge });
    case "/receiver/moves-later":
      return body?.challenge ? Response.json({ challenge: body.challenge }) : moved;
    case "/receiver/redirect":
      return moved;
    case "/garmin/file":
      return url.searchParams.get("token") === "redirect"
        ? moved
        : new Response(recordedFitFixture(3));
    // Following a redirect would be accepted, and would show in /requests.
    case "/moved":
      return body
        ? Response.json({ challenge: body.challenge })
        : new Response(recordedFitFixture(3));
    default:
      return new Response(null, { status: 404 });
  }
}

async function respond(request: IncomingMessage, response: ServerResponse) {
  try {
    const result = await answer(request);
    response.writeHead(result.status, Object.fromEntries(result.headers));
    response.end(new Uint8Array(await result.arrayBuffer()));
  } catch {
    response.writeHead(400).end();
  }
}

const server = createServer((request, response) => {
  respond(request, response).catch(() => response.destroy());
});

server.listen(env.PORT, env.HOST);
