import { z } from "zod";
import { overview } from "./samples";
import { storedJson, type StoredRecord } from "./tool-result";
import { calendarDate } from "./tool-input";
import { summaryType, isActivityType, summaryPermission, type SummaryType } from "./push/schemas";
import type { GarminUserData } from "./push/store";
import { garminActivityId } from "./activity/files";

export const dayInput = z.strictObject({
  date: calendarDate,
  limitPerType: z.number().int().min(1).max(100).default(50),
});

type Availability = "available" | "not_received" | "permission_denied";

type DayRecord = { summaryId: string; receivedAt: string } & (
  | { summary: StoredRecord }
  | { activityId: string | null }
);

type DaySection = {
  availability: Availability;
  records: DayRecord[];
  hasMore: boolean;
  nextOffset: number | null;
};

type SectionEntry = readonly [SummaryType, DaySection];

export async function getGarminDay(
  store: DurableObjectStub<GarminUserData>,
  input: z.infer<typeof dayInput>,
  permissions: string[],
) {
  const granted = new Set(permissions);
  const allowed = summaryType.options.filter((type) => granted.has(summaryPermission(type)));
  // Denied categories are never read; one call keeps the rest consistent with the revocation flag.
  const { sections } = await store.day(allowed, input.date, input.limitPerType);
  const pages = new Map(sections.map((section) => [section.type, section]));

  const entries = summaryType.options.map((type): SectionEntry => {
    const page = pages.get(type);

    if (!page) {
      return [
        type,
        { availability: "permission_denied", records: [], hasMore: false, nextOffset: null },
      ];
    }

    const records = page.records.map(({ summaryId, receivedAt, json }): DayRecord => {
      if (isActivityType(type)) {
        const activityId = garminActivityId.safeParse(JSON.parse(json ?? "null")).data ?? null;

        return { summaryId, receivedAt, activityId };
      }

      return { summaryId, receivedAt, summary: storedJson(json ?? "{}") };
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
  });

  return { date: input.date, sections: Object.fromEntries(entries) };
}

type Day = Awaited<ReturnType<typeof getGarminDay>>;

/** The day for the model: every measurement except sample series, which are named per summary. */
export function dayOverview({ date, sections }: Day) {
  return {
    date,
    sections: Object.fromEntries(
      Object.entries(sections).map(([type, section]) => [
        type,
        {
          ...section,
          records: section.records.map((record) =>
            "summary" in record ? { ...record, summary: overview(record.summary) } : record,
          ),
        },
      ]),
    ),
  };
}
