import { z } from "zod";
import { calendarDate, DATE_RANGE_MESSAGE, isBoundedDateRange } from "./tool-input";
import type { GarminUserData, RecoveryRow } from "./push/store";

export const recoveryInput = z
  .strictObject({ startDate: calendarDate, endDate: calendarDate })
  .refine(({ startDate, endDate }) => isBoundedDateRange(startDate, endDate), {
    message: DATE_RANGE_MESSAGE,
  });

export type RecoveryDay = {
  date: string;
  sleepSeconds: number | null;
  hrvMs: number | null;
  restingHeartRate: number | null;
};

// Nobody has a zero-second night, a zero HRV or a zero resting heart rate: a zero is a
// placeholder for "not measured", so it is reported the same way as a value never received.
const measurement = z.number().positive().nullable().catch(null);

const awakeSeconds = z.number().nonnegative().catch(0);

/** Garmin's sleep period includes time awake; the time asleep is what is left. */
function timeAsleep(row: RecoveryRow): number | null {
  const period = measurement.parse(row.sleep_period);

  return period === null ? null : measurement.parse(period - awakeSeconds.parse(row.awake));
}

function calendarDates(startDate: string, endDate: string): string[] {
  const dates: string[] = [];

  // Calendar labels only: UTC arithmetic cannot skip or repeat a day at a clock change.
  for (let day = Date.parse(startDate); day <= Date.parse(endDate); day += 86_400_000) {
    dates.push(new Date(day).toISOString().slice(0, 10));
  }

  return dates;
}

/** Received sleep, overnight HRV and resting heart rate, one row for every date in the range. */
export async function getGarminRecovery(
  store: DurableObjectStub<GarminUserData>,
  { startDate, endDate }: z.infer<typeof recoveryInput>,
  permissions: string[],
) {
  const permitted = permissions.includes("HEALTH_EXPORT") && !(await store.isRevoked());
  const rows = permitted ? await store.recovery(startDate, endDate) : [];

  const days = new Map<string, RecoveryDay>(
    calendarDates(startDate, endDate).map((date) => [
      date,
      { date, sleepSeconds: null, hrvMs: null, restingHeartRate: null },
    ]),
  );

  // Rows arrive oldest receipt first, so the latest received value for a date wins.
  for (const row of rows) {
    const day = days.get(row.date);

    if (!day) {
      continue;
    }

    if (row.type === "sleeps") {
      // A date can hold a night and a nap. The longest episode is the night; never add them up.
      day.sleepSeconds = Math.max(day.sleepSeconds ?? 0, timeAsleep(row) ?? 0) || null;
    } else if (row.type === "hrv") {
      day.hrvMs = measurement.parse(row.hrv) ?? day.hrvMs;
    } else {
      day.restingHeartRate = measurement.parse(row.resting) ?? day.restingHeartRate;
    }
  }

  const received = [...days.values()];

  const available = received.some(
    (day) => day.sleepSeconds !== null || day.hrvMs !== null || day.restingHeartRate !== null,
  );

  return {
    startDate,
    endDate,
    availability: !permitted ? "permission_denied" : available ? "available" : "not_received",
    days: received,
  };
}
