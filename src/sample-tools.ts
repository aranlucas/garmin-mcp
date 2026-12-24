import type { McpServer } from "@modelcontextprotocol/server";
import { registerAppTool } from "@modelcontextprotocol/ext-apps/server";
import { z } from "zod";
import { readActivity, type ActivityAccess } from "./activity/mcp";
import { garminActivityId } from "./activity/files";
import { getGarminDay } from "./day";
import { GarminError } from "./garmin-error";
import { summaryPermission } from "./push/schemas";
import {
  activityPoints,
  dayMetric,
  isDayMetric,
  isMessageSeries,
  isRecord,
  offsetPoints,
  records,
  thin,
  type SamplePoint,
} from "./samples";
import { calendarDate } from "./tool-input";
import { readFailure, storedJson, toolError, toolResult, type StoredRecord } from "./tool-result";
import type { TrainingClient } from "./training/client";

const MAX_MESSAGES = 100;

const DAY_RECORDS = 100;

const ONE_SOURCE = "Pass exactly one of date or activityId.";

const source = { date: calendarDate.optional(), activityId: garminActivityId.optional() };

const samplesInput = z
  .strictObject({
    ...source,
    metrics: z
      .array(z.string().min(1).max(64))
      .min(1)
      .max(8)
      .describe(
        "For a date: heartRate, stress, bodyBattery, respiration, spo2, sleepSpo2, sleepRespiration, hrv, healthSnapshot. For an activity: heartRate, speed, elevation, distance, power, cadence, temperature, position, or any other name in samplesAvailable.",
      ),
    startSeconds: z
      .number()
      .nonnegative()
      .default(0)
      .describe(
        "Start of the range, in seconds from the start of the activity or series. All-day series start at local midnight; sleep series start when sleep began.",
      ),
    endSeconds: z.number().nonnegative().optional().describe("End of the range, inclusive."),
    maxPoints: z.number().int().min(2).max(500).default(200),
    offset: z
      .number()
      .int()
      .nonnegative()
      .default(0)
      .describe("First message to return, for FIT message groups such as hrvMesgs only."),
  })
  .refine(({ date, activityId }) => (date === undefined) !== (activityId === undefined), {
    message: ONE_SOURCE,
  });

const viewInput = z
  .strictObject(source)
  .refine(({ date, activityId }) => (date === undefined) !== (activityId === undefined), {
    message: ONE_SOURCE,
  });

type SamplesInput = z.infer<typeof samplesInput>;

type SampleSeries = StoredRecord & { metric: string };

type SampleAccess = { client: TrainingClient; activity: ActivityAccess };

const readOnly = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: true,
};

function series(metric: string, points: readonly SamplePoint[], input: SamplesInput): SampleSeries {
  const end = input.endSeconds ?? Infinity;
  const range = points.filter(([at]) => at >= input.startSeconds && at <= end);

  return { metric, recorded: range.length, points: thin(range, input.maxPoints) };
}

function answer(input: SamplesInput, found: SampleSeries[], extra: StoredRecord) {
  const names = new Set(found.map(({ metric }) => metric));

  return {
    ...extra,
    series: found,
    // Never recorded or not received; not a reading of zero.
    unavailable: input.metrics.filter((metric) => !names.has(metric)),
  };
}

async function daySamples(
  { client, activity }: SampleAccess,
  input: SamplesInput,
  date: string,
  signal: AbortSignal,
) {
  const permissions = await client.getPermissions(signal);
  const wanted = [...new Set(input.metrics)].filter(isDayMetric);
  const types = [...new Set(wanted.map((metric) => dayMetric(metric).type))];

  const day = types.every((type) => permissions.includes(summaryPermission(type)))
    ? await activity.store.day(types, date, DAY_RECORDS)
    : { revoked: true, sections: [] };

  if (day.revoked) {
    throw new GarminError("Garmin health permission is missing.", 403);
  }

  const found = wanted.flatMap((metric) => {
    const { type, field } = dayMetric(metric);
    const page = day.sections.find((section) => section.type === type);

    return (page?.records ?? []).flatMap(({ summaryId, json }) => {
      const summary = storedJson(json ?? "{}");

      const record = {
        summaryId,
        startTimeInSeconds: summary.startTimeInSeconds ?? null,
        startTimeOffsetInSeconds: summary.startTimeOffsetInSeconds ?? null,
      };

      // A Health Snapshot holds one series per measurement; every other record holds one.
      const parts = metric === "healthSnapshot" ? records(summary.summaries) : [summary];

      return parts.flatMap((part) => {
        const points = offsetPoints(part[field]);
        const kind = metric === "healthSnapshot" ? { summaryType: part.summaryType } : {};

        return points.length > 0 ? [{ ...record, ...kind, ...series(metric, points, input) }] : [];
      });
    });
  });

  return answer(input, found, { date });
}

async function activitySamples(
  access: ActivityAccess,
  input: SamplesInput,
  activityId: string,
  signal: AbortSignal,
) {
  const activity = await readActivity(access, activityId, signal);

  if (!activity) {
    return null;
  }

  const messages = isRecord(activity.fit.messages) ? activity.fit.messages : {};

  const recorded = records(messages.recordMesgs);
  const samples = recorded.length > 0 ? recorded : records(activity.details?.samples);

  const found = [...new Set(input.metrics)].flatMap((metric): SampleSeries[] => {
    const group = records(messages[metric]);

    if (group.length > 0 && isMessageSeries(metric, group)) {
      const page = group.slice(
        input.offset,
        input.offset + Math.min(input.maxPoints, MAX_MESSAGES),
      );

      const next = input.offset + page.length;

      return [
        {
          metric,
          recorded: group.length,
          messages: page,
          nextOffset: next < group.length ? next : null,
        },
      ];
    }

    const points = activityPoints(samples, metric);

    return points.length > 0 ? [series(metric, points, input)] : [];
  });

  return answer(input, found, {
    activityId,
    fitAvailability: activity.fit.availability ?? "not_received",
  });
}

export function registerSampleTools(server: McpServer, access: SampleAccess) {
  server.registerTool(
    "get_garmin_samples",
    {
      title: "Get Garmin samples",
      description:
        "Read time-series samples for one date or one activity: only the metrics and range requested. Call it directly when the question needs a time series and the date or activityId is known; no other tool has to run first. Each series gives recorded, the number of readings in the range, and points as [seconds, value] from the series start. Beyond maxPoints, evenly spaced recorded readings are returned, never averages, so narrow the range to see short spikes; peaks and averages are in the summary tools. unavailable lists metrics with no received readings, which does not mean zero. Negative stress values mean not measured. speed is m/s, elevation and distance are meters, temperature is Celsius, position is [latitude, longitude] in degrees. FIT message groups return consecutive messages; continue with nextOffset as offset. Source: Garmin Connect.",
      inputSchema: samplesInput,
      annotations: readOnly,
    },
    async (input, ctx) => {
      try {
        const signal = ctx.mcpReq.signal;

        const data =
          input.date === undefined
            ? await activitySamples(access.activity, input, input.activityId ?? "", signal)
            : await daySamples(access, input, input.date, signal);

        return toolResult({ source: "Garmin Connect", data });
      } catch (error) {
        return toolError(readFailure(error instanceof GarminError ? error.status : undefined));
      }
    },
  );

  registerAppTool(
    server,
    "get_garmin_view_data",
    {
      // Hosts keep app-only tools from the model; the interactive views call this one.
      _meta: { ui: { visibility: ["app"] } },
      title: "Load Garmin view data",
      description:
        "For this connector's interactive views only: every stored sample for a date or activity, which is too large to read in a conversation. Use get_garmin_samples instead.",
      inputSchema: viewInput,
      annotations: readOnly,
    },
    async ({ date, activityId }, ctx) => {
      try {
        const signal = ctx.mcpReq.signal;

        const data =
          date === undefined
            ? await readActivity(access.activity, activityId ?? "", signal)
            : await getGarminDay(
                access.activity.store,
                { date, limitPerType: 50 },
                await access.client.getPermissions(signal),
              );

        return {
          structuredContent: { source: "Garmin Connect", data },
          // The text would only repeat megabytes that views read from the structured copy.
          content: [{ type: "text" as const, text: "Complete data for the interactive view." }],
        };
      } catch (error) {
        return toolError(readFailure(error instanceof GarminError ? error.status : undefined));
      }
    },
  );
}
