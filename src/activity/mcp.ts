import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import type { GarminUserData } from "../push/store";
import { decodeClaimedActivityFile, garminActivityId } from "./files";
import { GarminError } from "../garmin-error";
import { readFailure, storedJson, toolError, toolResult, type StoredRecord } from "../tool-result";
import { registerAppTool } from "@modelcontextprotocol/ext-apps/server";
import { overview, SAMPLES_ELSEWHERE } from "../samples";
import { appMeta } from "../mcp-apps/resources";

export type ActivityAccess = {
  store: DurableObjectStub<GarminUserData>;
  accessToken: string;
  fetcher: typeof fetch;
  permitted: (signal: AbortSignal) => Promise<void>;
};

export async function activityFit(access: ActivityAccess, activityId: string, signal: AbortSignal) {
  const { store, accessToken, fetcher, permitted } = access;
  const file = await store.claimActivityFile(activityId);

  if (file.data) {
    return storedJson(file.data);
  }

  if (!file.callback || !file.version || !file.summaryId) {
    return { availability: file.state, sets: [] };
  }

  const decoded = await decodeClaimedActivityFile(
    file.callback,
    accessToken,
    signal,
    fetcher,
    activityId,
    file.summaryId,
  );

  await permitted(signal);
  const saved = await store.finishActivityFile(activityId, file.version, decoded);

  return saved ? storedJson(saved) : { availability: "unavailable", sets: [] };
}

/** One activity with every stored sample, or null when nothing was received for it. */
export async function readActivity(
  access: ActivityAccess,
  activityId: string,
  signal: AbortSignal,
) {
  await access.permitted(signal);

  if (!(await access.store.hasActivity(activityId))) {
    return null;
  }

  const fit: StoredRecord = await activityFit(access, activityId, signal);
  // Read after the download: deletion or withdrawal during I/O must not return old summaries.
  const current = await access.store.getActivity(activityId);

  return current
    ? {
        activityId,
        summary: current.summary ? storedJson(current.summary) : null,
        details: current.details ? storedJson(current.details) : null,
        fit,
      }
    : null;
}

export function registerActivityTools(server: McpServer, access: ActivityAccess) {
  registerAppTool(
    server,
    "get_garmin_activity",
    {
      _meta: appMeta("activity"),
      title: "Get Garmin activity",
      description:
        "Get a stored Garmin activity by activityId from list_garmin_summaries, including its summary, JSON details, and the SDK-decoded FIT messages other than sample series. Includes sessions, laps, events, device metadata, developer fields, and strength sets when recorded. Uses cached FIT data or downloads a pending received file. Garmin file links expire after 24 hours. Missing data means unavailable, not no activity. Does not fetch historical activities. Source: Garmin Connect." +
        SAMPLES_ELSEWHERE,
      inputSchema: z.strictObject({ activityId: garminActivityId }),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    async ({ activityId }, ctx) => {
      try {
        const data = await readActivity(access, activityId, ctx.mcpReq.signal);

        return toolResult({ source: "Garmin Connect", data: data && overview(data) });
      } catch (error) {
        return toolError(readFailure(error instanceof GarminError ? error.status : undefined));
      }
    },
  );
}
