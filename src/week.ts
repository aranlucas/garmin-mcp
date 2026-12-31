import { z } from "zod";
import { calendarDate, calendarDates, DAY_MS } from "./tool-input";
import type { StoredRecord } from "./tool-result";
import { summaryType, summaryPermission, type SummaryType } from "./push/schemas";
import type { GarminUserData } from "./push/store";
import { garminActivityId } from "./activity/files";

const WEEK_DAYS = 7;

/** Health and Activity sections whose received records are cited as evidence in the review. */
const evidenceTypes = ["dailies", "sleeps", "activities"] as const;

export const weekInput = z.strictObject({
  startDate: calendarDate.describe("First of the seven calendar dates to review, as YYYY-MM-DD."),
  limitPerType: z.number().int().min(1).max(100).default(50),
});

const storedSummary = z.looseObject({ summaryId: z.string().min(1).max(255) });

type Availability = "available" | "not_received" | "permission_denied";

type CoverageCell = {
  availability: Availability;
  /** Withheld categories reveal nothing about stored records, not even counts. */
  counts: Record<string, number> | null;
};

type EvidenceRecord = {
  date: string;
  summaryId: string;
  receivedAt: string;
  fields: StoredRecord;
  activityId?: string | null;
};

type EvidenceSection = {
  availability: Availability;
  records: EvidenceRecord[];
  hasMore: boolean;
  nextOffset: number | null;
};

type CoverageEntry = readonly [SummaryType, CoverageCell];

type EvidenceEntry = readonly [SummaryType, EvidenceSection];

const denied: EvidenceSection = {
  availability: "permission_denied",
  records: [],
  hasMore: false,
  nextOffset: null,
};

/** Top-level measurements only: sample arrays and nested structures stay behind their source reads. */
function scalarFields(summary: z.infer<typeof storedSummary>) {
  return Object.fromEntries(
    Object.entries(summary).filter(([, value]) => !(value instanceof Object)),
  );
}

export async function getGarminWeek(
  store: DurableObjectStub<GarminUserData>,
  input: z.infer<typeof weekInput>,
  permissions: string[],
) {
  const { startDate } = input;

  const endDate = new Date(Date.parse(startDate) + (WEEK_DAYS - 1) * DAY_MS)
    .toISOString()
    .slice(0, 10);

  const dates = calendarDates(startDate, endDate);
  const { revoked, counts } = await store.coverage(summaryType.options, startDate, endDate);

  const allowed = (type: SummaryType) => !revoked && permissions.includes(summaryPermission(type));

  const coverage = new Map(
    summaryType.options.map((type): CoverageEntry => {
      if (!allowed(type)) {
        return [type, { availability: "permission_denied", counts: null }];
      }

      const perDate: Record<string, number> = Object.fromEntries(dates.map((date) => [date, 0]));

      for (const row of counts) {
        if (row.type === type) {
          perDate[row.date] = row.count;
        }
      }

      const received = Object.values(perDate).some((count) => count > 0);

      return [type, { availability: received ? "available" : "not_received", counts: perDate }];
    }),
  );

  const evidence = await Promise.all(
    evidenceTypes.map(async (type): Promise<EvidenceEntry> => {
      if (!allowed(type)) {
        return [type, denied];
      }

      const page = await store.list(type, startDate, endDate, input.limitPerType, 0);

      const records = page.records.map(({ date, receivedAt, summaryJSON }) => {
        const summary = storedSummary.parse(JSON.parse(summaryJSON));
        const record = { date, summaryId: summary.summaryId, receivedAt };
        const fields = scalarFields(summary);

        return type === "activities"
          ? {
              ...record,
              fields,
              activityId: garminActivityId.safeParse(summary.activityId).data ?? null,
            }
          : { ...record, fields };
      });

      return [
        type,
        {
          availability: records.length ? "available" : "not_received",
          records,
          hasMore: page.hasMore,
          nextOffset: page.hasMore ? records.length : null,
        },
      ];
    }),
  );

  const dailies = coverage.get("dailies")?.counts;
  // A date without a received daily summary is unconfirmed, never a day without activity.
  const missingDates = dates.filter((date) => !dailies?.[date]);
  const unavailableCategories = summaryType.options.filter((type) => !allowed(type));

  return {
    startDate,
    endDate,
    dates,
    complete: missingDates.length === 0 && unavailableCategories.length === 0,
    missingDates,
    unavailableCategories,
    coverage: Object.fromEntries(coverage),
    evidence: Object.fromEntries(evidence),
  };
}
