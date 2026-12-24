import { env } from "cloudflare:workers";
import {
  abortAllDurableObjects,
  reset,
  runDurableObjectAlarm,
  runInDurableObject,
} from "cloudflare:test";
import { afterEach, expect, it, vi, type Mock } from "vitest";
import { z } from "zod";
import { userStore } from "../src/push/store";
import { purgeUser } from "../src/push/handler";
import { decodeActivityFile } from "../src/activity/fit";
import { credential, replies, replyInOrder, resetAuth, stubFetch } from "./auth-gateway";
import { recordedFitFixture, requestUrl, required } from "./support";

type Store = ReturnType<typeof userStore>;

type FetchMock = Mock<typeof fetch>;

type Counts = { summaries: number; subscriptions: number; deliveries: number; occurrences: number };

type FileState = { state: string; has_callback: number };

type FileExpiryRow = { expires_at: number };

type EventScheduleRow = { next_at: number };

type SettingsValueRow = { value: number };

/** Every answer that is not a usable token. None of them may cost the user stored data. */
const unusable = [
  { name: "not linked", reply: replies.notConnected },
  { name: "reconnect needed", reply: replies.reauthRequired },
  { name: "Auth outage", reply: replies.outage },
  { name: "refused machine client", reply: replies.status(403) },
  { name: "network failure", reply: replies.networkError },
  { name: "expired token", reply: () => Response.json({ ...credential("any"), expiresAt: 1 }) },
  { name: "malformed token", reply: replies.linked({ accessToken: "" }) },
];

const notification = (id: string, activityId: string) => ({
  userId: id,
  activityId,
  summaryId: `${activityId}-file`,
  fileType: "FIT" as const,
  startTimeInSeconds: 1792807200,
  callbackURL: `https://apis.garmin.com/wellness-api/rest/activityFile?id=${activityId}&token=fixture-only`,
});

const decodedFile = (activityId: string) => ({
  ...decodeActivityFile(recordedFitFixture()),
  activityId,
  fileSummaryId: `${activityId}-file`,
});

afterEach(async () => {
  // A leftover store's real alarm would otherwise call the next test's stubbed fetch.
  await reset();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

async function fixture() {
  const id = crypto.randomUUID();
  const store = userStore(env, id);
  const authState = { permissionStatus: 200 };

  const fetcher = vi.fn<typeof fetch>().mockImplementation((input, init) => {
    const url = requestUrl(input);

    if (url.endsWith("/user/permissions")) {
      return Promise.resolve(
        authState.permissionStatus === 200
          ? Response.json({ permissions: ["ACTIVITY_EXPORT", "HEALTH_EXPORT"] })
          : new Response(null, { status: authState.permissionStatus }),
      );
    }

    if (url.includes("/activityFile?")) {
      return Promise.resolve(new Response(recordedFitFixture()));
    }

    expect(url).toBe("https://callback.example.com/retention");

    const body = z
      .object({ challenge: z.string().optional() })
      .parse(JSON.parse(z.string().parse(init?.body)));

    return Promise.resolve(Response.json({ challenge: body.challenge }));
  });

  stubFetch(fetcher);

  const subscribed = await store.subscribeEvent(
    { subject: id, garminUserId: id },
    {
      name: "garmin.activity.completed",
      arguments: {},
      delivery: {
        mode: "webhook",
        url: "https://callback.example.com/retention",
        secret: `whsec_${Buffer.alloc(32, 2).toString("base64")}`,
      },
    },
  );

  expect(subscribed.ok).toBe(true);
  await store.ingest([
    {
      type: "dailies",
      summaryId: "health",
      date: "2026-10-26",
      receivedAt: Date.now(),
      data: '{"steps":42}',
    },
    {
      type: "activities",
      summaryId: "123",
      date: "2026-10-26",
      receivedAt: Date.now(),
      data: '{"activityId":123}',
    },
  ]);
  await store.ingestActivityFiles([notification(id, "222")]);
  const cached = await store.claimActivityFile("222");
  await store.finishActivityFile(
    "222",
    required(cached.version, "cached version"),
    decodedFile("222"),
  );
  await store.ingestActivityFiles([notification(id, "123")]);
  await store.bindActivityOwner(id, id);
  await runInDurableObject(store, async (_instance, state) => {
    state.storage.sql.exec("UPDATE event_deliveries SET next_at=?", Date.now() + 600_000);
    // Tests run the alarm themselves; workerd must not also fire it on the real clock.
    await state.storage.setAlarm(Date.now() + 600_000);
  });
  fetcher.mockClear();

  return { id, store, fetcher, state: authState };
}

async function retained(store: Store) {
  const counts = await runInDurableObject(store, (_instance, state) =>
    state.storage.sql
      .exec<Counts>(`SELECT
      (SELECT count(*) FROM summaries) AS summaries,
      (SELECT count(*) FROM event_subscriptions) AS subscriptions,
      (SELECT count(*) FROM event_deliveries) AS deliveries,
      (SELECT count(*) FROM event_occurrences) AS occurrences`)
      .one(),
  );

  return {
    counts,
    health: await store.get("dailies", "health"),
    cached: await store.claimActivityFile("222"),
  };
}

function fileState(store: Store) {
  return runInDurableObject(store, (_instance, state) =>
    state.storage.sql
      .exec<FileState>(
        "SELECT state,callback IS NOT NULL AS has_callback FROM activity_files WHERE activity_id='123'",
      )
      .one(),
  );
}

function makeFileDue(store: Store) {
  return runInDurableObject(store, (_instance, state) => {
    state.storage.sql.exec("UPDATE settings SET value=0 WHERE key='fileNextAttempt'");
  });
}

function makeEventDue(store: Store) {
  return runInDurableObject(store, (_instance, state) => {
    state.storage.sql.exec(
      "INSERT OR REPLACE INTO settings VALUES ('fileNextAttempt',?)",
      Date.now() + 600_000,
    );
    state.storage.sql.exec("UPDATE event_deliveries SET next_at=0");
  });
}

function fileDownloads(fetcher: FetchMock) {
  return fetcher.mock.calls.filter(([input]) => requestUrl(input).includes("/activityFile?"));
}

/** Runs an action while the alarm waits for one Garmin reply, then lets that reply through. */
function duringReply(
  fetcher: FetchMock,
  path: string,
  occurrence: number,
  action: () => Promise<void>,
) {
  const reply = required(fetcher.getMockImplementation(), "fixture fetch");
  let seen = 0;

  fetcher.mockImplementation(async (input, init) => {
    if (requestUrl(input).includes(path) && ++seen === occurrence) {
      await action();
    }

    return reply(input, init);
  });
}

it.each(unusable)(
  "preserves all retained state and retries an unclaimed file after: $name",
  async ({ reply }) => {
    const f = await fixture();
    const before = await retained(f.store);
    expect(before.counts).toEqual({
      summaries: 2,
      subscriptions: 1,
      deliveries: 1,
      occurrences: 1,
    });
    replyInOrder(reply);
    const started = Date.now();
    expect(await runDurableObjectAlarm(f.store)).toBe(true);
    expect(await f.store.isRevoked()).toBe(false);
    expect(await retained(f.store)).toEqual(before);
    expect(await fileState(f.store)).toEqual({ state: "pending", has_callback: 1 });
    expect(f.fetcher).not.toHaveBeenCalled();
    const alarm = await runInDurableObject(f.store, (_instance, state) => state.storage.getAlarm());
    expect(alarm).toBeGreaterThanOrEqual(started + 60_000);
    expect(alarm).toBeLessThanOrEqual(Date.now() + 60_000);

    resetAuth();
    await makeFileDue(f.store);
    // Simulate an abrupt restart; recovery must depend on durable state, not the old instance.
    await abortAllDurableObjects();
    f.store = userStore(env, f.id);
    await runDurableObjectAlarm(f.store);
    expect(await f.store.claimActivityFile("123")).toMatchObject({ state: "available" });
    expect(await retained(f.store)).toEqual(before);
  },
);

it("preserves unrelated state after a post-download broker outage and never retries the consumed URL", async () => {
  const f = await fixture();
  const before = await retained(f.store);
  replyInOrder(replies.linked(credential(f.id)), replies.outage);
  await runDurableObjectAlarm(f.store);
  expect(await f.store.isRevoked()).toBe(false);
  expect(await retained(f.store)).toEqual(before);
  expect(await fileState(f.store)).toEqual({ state: "download_failed", has_callback: 0 });
  expect(fileDownloads(f.fetcher)).toHaveLength(1);

  resetAuth();
  await makeFileDue(f.store);
  await f.store.ingestActivityFiles([notification(f.id, "123")]);
  await abortAllDurableObjects();
  f.store = userStore(env, f.id);
  await runDurableObjectAlarm(f.store);
  expect(await fileState(f.store)).toEqual({ state: "download_failed", has_callback: 0 });
  expect(fileDownloads(f.fetcher)).toHaveLength(1);
});

it.each(unusable)(
  "retries an event without deleting the subscription or sending data after: $name",
  async ({ reply }) => {
    const f = await fixture();
    await runInDurableObject(f.store, (_instance, state) => {
      state.storage.sql.exec(
        "INSERT OR REPLACE INTO settings VALUES ('fileNextAttempt',?)",
        Date.now() + 600_000,
      );
      state.storage.sql.exec("UPDATE event_deliveries SET next_at=0");
    });
    replyInOrder(reply);
    await runDurableObjectAlarm(f.store);
    expect((await retained(f.store)).counts).toEqual({
      summaries: 2,
      subscriptions: 1,
      deliveries: 1,
      occurrences: 1,
    });
    expect(f.fetcher).not.toHaveBeenCalled();
    resetAuth();
    await runInDurableObject(f.store, (_instance, state) => {
      state.storage.sql.exec("UPDATE event_deliveries SET next_at=0");
    });
    await runDurableObjectAlarm(f.store);
    expect((await retained(f.store)).counts).toEqual({
      summaries: 2,
      subscriptions: 1,
      deliveries: 0,
      occurrences: 0,
    });
    expect(
      f.fetcher.mock.calls.some(([input]) => requestUrl(input).includes("callback.example.com")),
    ).toBe(true);
  },
);

it.each([401, 403])(
  "retains event subscriptions when permission lookup returns HTTP %s",
  async (status) => {
    const f = await fixture();
    f.state.permissionStatus = status;
    await makeEventDue(f.store);
    await runDurableObjectAlarm(f.store);
    expect((await retained(f.store)).counts).toEqual({
      summaries: 2,
      subscriptions: 1,
      deliveries: 1,
      occurrences: 1,
    });
    expect(
      f.fetcher.mock.calls.every(([input]) => requestUrl(input).endsWith("/user/permissions")),
    ).toBe(true);
    f.state.permissionStatus = 200;
    await makeEventDue(f.store);
    await runDurableObjectAlarm(f.store);
    expect((await retained(f.store)).counts).toEqual({
      summaries: 2,
      subscriptions: 1,
      deliveries: 0,
      occurrences: 0,
    });
  },
);

it.each(["before", "after"])(
  "still revokes a verified account mismatch %s the download",
  async (stage) => {
    const f = await fixture();
    const mismatch = credential("different-account");
    replyInOrder(
      replies.linked(stage === "before" ? mismatch : credential(f.id)),
      replies.linked(mismatch),
    );
    await runDurableObjectAlarm(f.store);
    expect(await f.store.isRevoked()).toBe(true);
    expect((await retained(f.store)).counts).toEqual({
      summaries: 0,
      subscriptions: 0,
      deliveries: 0,
      occurrences: 0,
    });
    expect(await f.store.claimActivityFile("222")).toMatchObject({ state: "permission_denied" });
    expect(fileDownloads(f.fetcher)).toHaveLength(stage === "before" ? 0 : 1);
  },
);

it("authenticated explicit disconnect still purges all data and blocks late delivery", async () => {
  const f = await fixture();

  const response = await purgeUser(
    new Request("https://worker.example/garmin/disconnect", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${env.GARMIN_PUSH_TOKEN}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ userId: f.id, action: "disconnect" }),
    }),
    env,
  );

  expect(response.status).toBe(204);
  expect(await f.store.isRevoked()).toBe(true);
  await f.store.ingestActivityFiles([notification(f.id, "123")]);
  expect((await retained(f.store)).counts).toEqual({
    summaries: 0,
    subscriptions: 0,
    deliveries: 0,
    occurrences: 0,
  });
  expect(await f.store.claimActivityFile("123")).toMatchObject({ state: "permission_denied" });
});

it("rejects a malformed authenticated disconnect body without purging", async () => {
  const f = await fixture();

  const response = await purgeUser(
    new Request("https://worker.example/garmin/disconnect", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${env.GARMIN_PUSH_TOKEN}`,
        "Content-Type": "application/json",
      },
      body: "{not json",
    }),
    env,
  );

  expect(response.status).toBe(400);
  expect(await f.store.isRevoked()).toBe(false);
});

it.each([401, 403])(
  "post-claim HTTP %s expires the consumed claim without purging or downloading twice",
  async (status) => {
    const f = await fixture();
    const before = await retained(f.store);
    const original = required(f.fetcher.getMockImplementation(), "fixture fetch");
    f.fetcher.mockImplementation((input, init) => {
      if (requestUrl(input).includes("/activityFile?")) {
        f.state.permissionStatus = status;
      }

      return original(input, init);
    });
    await runDurableObjectAlarm(f.store);
    expect(await f.store.isRevoked()).toBe(false);
    expect(await retained(f.store)).toEqual(before);
    expect(await fileState(f.store)).toEqual({ state: "downloading", has_callback: 0 });

    const next = await runInDurableObject(f.store, async (_instance, state) => ({
      alarm: await state.storage.getAlarm(),
      expiry: state.storage.sql
        .exec<FileExpiryRow>("SELECT expires_at FROM activity_files WHERE activity_id='123'")
        .one().expires_at,
    }));

    expect(next.alarm).not.toBeNull();
    expect(next.alarm).toBeLessThanOrEqual(next.expiry + 1_000);
    f.state.permissionStatus = 200;
    await runInDurableObject(f.store, (_instance, state) => {
      state.storage.sql.exec("UPDATE activity_files SET expires_at=0 WHERE activity_id='123'");
    });
    await makeFileDue(f.store);
    await abortAllDurableObjects();
    f.store = userStore(env, f.id);
    await runDurableObjectAlarm(f.store);
    expect(await fileState(f.store)).toEqual({ state: "download_failed", has_callback: 0 });
    expect(await retained(f.store)).toEqual(before);
    expect(fileDownloads(f.fetcher)).toHaveLength(1);
  },
);

it.each([
  { stage: "before claim", path: "/user/permissions", occurrence: 1, downloads: 0 },
  { stage: "during file", path: "/activityFile?", occurrence: 1, downloads: 1 },
  { stage: "after file", path: "/user/permissions", occurrence: 2, downloads: 1 },
])(
  "explicit revocation $stage blocks background completion",
  async ({ path, occurrence, downloads }) => {
    const f = await fixture();

    const revoke = vi.fn(async () => {
      await userStore(env, f.id).revoke();
    });

    duringReply(f.fetcher, path, occurrence, revoke);

    await runDurableObjectAlarm(f.store);

    expect(revoke).toHaveBeenCalledOnce();
    expect(await f.store.isRevoked()).toBe(true);
    expect((await retained(f.store)).counts).toEqual({
      summaries: 0,
      subscriptions: 0,
      deliveries: 0,
      occurrences: 0,
    });
    expect(await f.store.claimActivityFile("123")).toMatchObject({ state: "permission_denied" });
    expect(fileDownloads(f.fetcher)).toHaveLength(downloads);
  },
);

it("a download started before a clear cannot finish into the file delivered after it", async () => {
  const f = await fixture();
  const decoded = decodedFile("123");
  const old = await f.store.claimActivityFile("123");

  await f.store.clear();
  await f.store.ingestActivityFiles([{ ...notification(f.id, "123"), summaryId: "new-delivery" }]);
  const replacement = await f.store.claimActivityFile("123");
  expect(replacement).toMatchObject({ state: "claimed", summaryId: "new-delivery" });

  expect(
    await f.store.finishActivityFile("123", required(old.version, "old version"), decoded),
  ).toBeNull();
  expect(await fileState(f.store)).toEqual({ state: "downloading", has_callback: 0 });

  await f.store.finishActivityFile(
    "123",
    required(replacement.version, "replacement version"),
    decoded,
  );
  expect(await f.store.claimActivityFile("123")).toMatchObject({ state: "available" });
});

it("an intervening foreground claim prevents the alarm from consuming the URL", async () => {
  const f = await fixture();

  const claim = vi.fn(async () => {
    expect(await userStore(env, f.id).claimActivityFile("123")).toMatchObject({ state: "claimed" });
  });

  duringReply(f.fetcher, "/user/permissions", 1, claim);

  await runDurableObjectAlarm(f.store);

  expect(claim).toHaveBeenCalledOnce();
  expect(await fileState(f.store)).toEqual({ state: "downloading", has_callback: 0 });
  expect(fileDownloads(f.fetcher)).toHaveLength(0);
});

it.each(unusable)(
  "exhausts only the event job and preserves the subscription after repeated: $name",
  async ({ reply }) => {
    const f = await fixture();
    replyInOrder(reply);

    /* oxlint-disable no-await-in-loop -- Each retry advances the durable attempt count before the next alarm. */
    for (let attempt = 0; attempt < 5; attempt++) {
      await makeEventDue(f.store);
      await runDurableObjectAlarm(f.store);
    }
    /* oxlint-enable no-await-in-loop */

    expect((await retained(f.store)).counts).toEqual({
      summaries: 2,
      subscriptions: 1,
      deliveries: 0,
      occurrences: 0,
    });
    expect(f.fetcher).not.toHaveBeenCalled();
    expect(await f.store.isRevoked()).toBe(false);
  },
);

it("the shared alarm schedules event backoff before the pending file retry and both recover", async () => {
  const f = await fixture();
  await runInDurableObject(f.store, (_instance, state) => {
    state.storage.sql.exec("UPDATE event_deliveries SET next_at=0");
    state.storage.sql.exec("DELETE FROM settings WHERE key='fileNextAttempt'");
  });
  replyInOrder(replies.outage);
  await runDurableObjectAlarm(f.store);

  const timing = await runInDurableObject(f.store, async (_instance, state) => ({
    alarm: await state.storage.getAlarm(),
    event: state.storage.sql.exec<EventScheduleRow>("SELECT next_at FROM event_deliveries").one()
      .next_at,
    file: state.storage.sql
      .exec<SettingsValueRow>("SELECT value FROM settings WHERE key='fileNextAttempt'")
      .one().value,
  }));

  expect(timing.event).toBeLessThan(timing.file);
  expect(timing.alarm).toBe(timing.event);
  expect(f.fetcher).not.toHaveBeenCalled();
  expect(await fileState(f.store)).toEqual({ state: "pending", has_callback: 1 });
  resetAuth();
  await runInDurableObject(f.store, (_instance, state) => {
    state.storage.sql.exec("UPDATE event_deliveries SET next_at=0");
  });
  await runDurableObjectAlarm(f.store);
  expect(await fileState(f.store)).toEqual({ state: "pending", has_callback: 1 });
  await makeFileDue(f.store);
  await runDurableObjectAlarm(f.store);
  expect(await f.store.claimActivityFile("123")).toMatchObject({ state: "available" });
  expect(fileDownloads(f.fetcher)).toHaveLength(1);
});
