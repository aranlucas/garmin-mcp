import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { env } from "cloudflare:workers";
import { expect, it, onTestFinished, vi } from "vitest";
import { createServer } from "../src/mcp";
import { receivePush } from "../src/push/handler";
import { userStore } from "../src/push/store";

async function connect(garminId: string, permissions = ["HEALTH_EXPORT"]) {
  const fetcher = vi
    .fn<typeof fetch>()
    .mockImplementation(() => Promise.resolve(Response.json({ permissions })));

  const store = userStore(env, garminId);
  const server = createServer("private-access", store, fetcher);
  const client = new Client({ name: "recovery-protocol-test", version: "1.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  onTestFinished(async () => {
    await client.close();
    await server.close();
  });
  await server.connect(serverTransport);
  await client.connect(clientTransport);

  const recovery = (startDate: string, endDate: string) =>
    client.callTool({ name: "get_garmin_recovery", arguments: { startDate, endDate } });

  return { recovery, store, fetcher };
}

/** Deliver through the real push receiver, so dates follow the same rules as Garmin's data. */
async function push(userId: string, payload: Record<string, object[]>) {
  const body = Object.fromEntries(
    Object.entries(payload).map(([type, records]) => [
      type,
      records.map((record, index) => ({ userId, summaryId: `${type}-${index}`, ...record })),
    ]),
  );

  const response = await receivePush(
    new Request("https://delivery.example/push", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    }),
    env,
    env.GARMIN_PUSH_TOKEN,
  );

  expect(response.status).toBe(200);
}

it("reports every date in the range and leaves nights that never arrived empty", async () => {
  const id = crypto.randomUUID();
  const { recovery, fetcher } = await connect(id);
  await push(id, {
    sleeps: [
      { calendarDate: "2026-10-20", durationInSeconds: 28_800, awakeDurationInSeconds: 1800 },
      { calendarDate: "2026-10-23", durationInSeconds: 25_200 },
    ],
    hrv: [{ calendarDate: "2026-10-20", lastNightAvg: 62 }],
    dailies: [
      { calendarDate: "2026-10-19", restingHeartRateInBeatsPerMinute: 99 },
      { calendarDate: "2026-10-22", restingHeartRateInBeatsPerMinute: 51 },
    ],
  });

  const result = await recovery("2026-10-20", "2026-10-23");
  const empty = { sleepSeconds: null, hrvMs: null, restingHeartRate: null };

  expect(result.structuredContent).toMatchObject({
    data: {
      availability: "available",
      days: [
        { date: "2026-10-20", sleepSeconds: 27_000, hrvMs: 62, restingHeartRate: null },
        { date: "2026-10-21", ...empty },
        { date: "2026-10-22", ...empty, restingHeartRate: 51 },
        { date: "2026-10-23", ...empty, sleepSeconds: 25_200 },
      ],
    },
  });
  // The connector is asked once per range, not once per day.
  expect(fetcher).toHaveBeenCalledTimes(1);
});

it("treats a zero or malformed measurement as not received", async () => {
  const id = crypto.randomUUID();
  const { recovery } = await connect(id);
  await push(id, {
    sleeps: [{ calendarDate: "2026-10-20", durationInSeconds: 0 }],
    hrv: [{ calendarDate: "2026-10-20", lastNightAvg: "62" }],
    dailies: [{ calendarDate: "2026-10-20", restingHeartRateInBeatsPerMinute: 0 }],
  });

  expect((await recovery("2026-10-20", "2026-10-20")).structuredContent).toMatchObject({
    data: {
      availability: "not_received",
      days: [{ date: "2026-10-20", sleepSeconds: null, hrvMs: null, restingHeartRate: null }],
    },
  });
});

it("keeps the night when a nap is recorded on the same date", async () => {
  const id = crypto.randomUUID();
  const { recovery } = await connect(id);
  const start = Date.parse("2026-10-20T05:00:00Z") / 1000;
  await push(id, {
    sleeps: [
      { calendarDate: "2026-10-20", startTimeInSeconds: start, durationInSeconds: 27_000 },
      { calendarDate: "2026-10-20", startTimeInSeconds: start + 36_000, durationInSeconds: 1800 },
    ],
  });

  expect((await recovery("2026-10-20", "2026-10-20")).structuredContent).toMatchObject({
    data: { days: [{ sleepSeconds: 27_000 }] },
  });
});

it("files a summary without a calendar date under the wearer's local day", async () => {
  const id = crypto.randomUUID();
  const { recovery } = await connect(id);
  // 01:00 UTC on the 24th is still the evening of the 23rd at UTC-7.
  await push(id, {
    dailies: [
      {
        startTimeInSeconds: Date.parse("2026-10-24T01:00:00Z") / 1000,
        startTimeOffsetInSeconds: -7 * 3600,
        restingHeartRateInBeatsPerMinute: 50,
      },
    ],
  });

  expect((await recovery("2026-10-23", "2026-10-24")).structuredContent).toMatchObject({
    data: {
      days: [
        { date: "2026-10-23", restingHeartRate: 50 },
        { date: "2026-10-24", restingHeartRate: null },
      ],
    },
  });
});

it("never returns another account's values", async () => {
  const other = crypto.randomUUID();
  const { recovery } = await connect(crypto.randomUUID());
  await push(other, { hrv: [{ calendarDate: "2026-10-20", lastNightAvg: 62 }] });

  expect((await recovery("2026-10-20", "2026-10-20")).structuredContent).toMatchObject({
    data: { availability: "not_received", days: [{ hrvMs: null }] },
  });
});

it("withholds stored values when health sharing is off or the account is disconnected", async () => {
  const id = crypto.randomUUID();
  const { recovery } = await connect(id, ["ACTIVITY_EXPORT"]);
  await push(id, { hrv: [{ calendarDate: "2026-10-20", lastNightAvg: 62 }] });
  const denied = { data: { availability: "permission_denied", days: [{ hrvMs: null }] } };

  expect((await recovery("2026-10-20", "2026-10-20")).structuredContent).toMatchObject(denied);

  const revoked = await connect(crypto.randomUUID());
  await revoked.store.revoke();

  expect((await revoked.recovery("2026-10-20", "2026-10-20")).structuredContent).toMatchObject(
    denied,
  );
});

it("fails instead of reporting an empty range when permissions cannot be checked", async () => {
  const { recovery, fetcher } = await connect(crypto.randomUUID());
  fetcher.mockRejectedValueOnce(new Error("private-upstream-error"));
  const failed = await recovery("2026-10-20", "2026-10-20");

  expect(failed.isError).toBe(true);
  expect(JSON.stringify(failed)).not.toContain("private-upstream-error");
});

it.each([
  { name: "31 days", start: "2026-10-01", end: "2026-10-31", accepted: true },
  { name: "32 days", start: "2026-10-01", end: "2026-11-01", accepted: false },
  { name: "reversed", start: "2026-10-02", end: "2026-10-01", accepted: false },
  { name: "not a date", start: "2026-02-30", end: "2026-03-01", accepted: false },
])("bounds the range: $name", async ({ start, end, accepted }) => {
  const { recovery } = await connect(crypto.randomUUID());

  expect((await recovery(start, end)).isError === true).toBe(!accepted);
});
