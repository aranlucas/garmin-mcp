// Loopback OAuth issuer for local MCP verification: serves a JWKS and prints one signed token.
// Usage: node local-issuer.ts <port> <issuer-path> <audience> <scope>
import { createServer } from "node:http";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { z } from "zod";

const [port, path, audience, scope] = z
  .tuple([z.string(), z.string(), z.string(), z.string()])
  .parse(process.argv.slice(2));

const { publicKey, privateKey } = await generateKeyPair("RS256");
const jwk = { ...(await exportJWK(publicKey)), kid: "verify", alg: "RS256", use: "sig" };

const token = await new SignJWT({ scope })
  .setProtectedHeader({ alg: "RS256", kid: "verify", typ: "JWT" })
  .setIssuer(`http://127.0.0.1:${port}${path}`)
  .setAudience(audience)
  .setSubject("verify-user")
  .setIssuedAt()
  .setExpirationTime("1h")
  .sign(privateKey);

const server = createServer((request, response) => {
  const found = request.url === `${path}/jwks`;

  response.writeHead(found ? 200 : 404, { "content-type": "application/json" });
  response.end(JSON.stringify(found ? { keys: [jwk] } : {}));
});

server.listen(Number(port), "127.0.0.1", () => {
  process.stdout.write(token);
});
