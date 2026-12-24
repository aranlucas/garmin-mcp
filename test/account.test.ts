import { stubFetch } from "./auth-gateway";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { env } from "cloudflare:workers";
import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import { createServer } from "../src/mcp";
import type { EventOwner } from "../src/events/protocol";
import { userStore } from "../src/push/store";

const owner: EventOwner = { subject: "auth-subject", garminUserId: "linked-garmin-user-id" };

async function connect(eventOwner?: EventOwner) {
  const fetcher = vi
    .fn<typeof fetch>()
    .mockRejectedValue(new Error("Account resources must not make upstream requests"));

  stubFetch(fetcher);

  const server = createServer(
    "fixture-access",
    userStore(env, owner.garminUserId),
    fetcher,
    eventOwner,
  );

  const client = new Client({ name: "account-protocol-test", version: "1.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  onTestFinished(async () => {
    await client.close();
    await server.close();
  });
  await server.connect(serverTransport);
  await client.connect(clientTransport);

  return { client, fetcher };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

it.each([
  "garmin://account?userId=other-linked-garmin-user-id",
  "garmin://account/other-linked-garmin-user-id",
  "garmin://account#other-linked-garmin-user-id",
])("rejects caller-selected account URI %s", async (uri) => {
  const { client, fetcher } = await connect(owner);

  await expect(client.readResource({ uri })).rejects.toMatchObject({ code: -32602 });
  expect(fetcher).not.toHaveBeenCalled();
});

it("returns a safe MCP error when the account resource has no request owner", async () => {
  const { client, fetcher } = await connect();

  await expect(client.readResource({ uri: "garmin://account" })).rejects.toMatchObject({
    name: "ProtocolError",
    message: "Linked Garmin account is unavailable. Reconnect Garmin in Auth and try again.",
  });
  expect(fetcher).not.toHaveBeenCalled();
});
